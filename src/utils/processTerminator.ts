import * as os from 'os';
import * as path from 'path';
import { CommandRunner, ExecFileCommandRunner } from './commandRunner';
import { runPowerShellJson } from '../evidence/probes';

export interface RunningProcess {
  pid: number;
  name: string;
}

export interface ProcessSelector {
  pid: number | null;
  name: string | null;
}

/** Everything the terminator touches on the machine, replaceable in tests. */
export interface ProcessTerminatorDeps {
  runner: CommandRunner;
  platform: NodeJS.Platform;
  /** The agent's own process and whatever started it. */
  ownPids: number[];
  ownExecutable: string;
  signal: (pid: number) => void;
  settleMs: number;
  timeoutMs: number;
}

const NAME_PATTERN = /^[\w .()+-]{1,128}$/;
const MAX_PID = 4294967295;
/** Linux keeps only this many characters of a process name. */
const LINUX_NAME_LENGTH = 15;

/** Stopping one of these crashes the machine, ends the session or turns off its protection. */
const PROTECTED_NAMES: Record<'win32' | 'darwin' | 'linux', string[]> = {
  win32: [
    'system', 'idle', 'secure system', 'registry', 'memory compression', 'memcompression',
    'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'lsaiso', 'svchost', 'dwm', 'fontdrvhost', 'logonui',
    // Microsoft Defender and Security Center
    'msmpeng', 'mpdefendercoreservice', 'nissrv', 'mssense', 'sensendr', 'senseir', 'securityhealthservice',
    // Common third-party protection
    'csfalconservice', 'csfalconcontainer', 'sentinelagent', 'sentinelservicehost', 'ekrn', 'avp', 'bdservicehost',
    'sophosfilescanner', 'sophosntpservice', 'ccsvchst', 'cylancesvc', 'mbamservice',
  ],
  darwin: [
    'kernel_task', 'launchd', 'windowserver', 'loginwindow', 'securityd', 'opendirectoryd', 'syspolicyd', 'endpointsecurityd',
    'xprotectservice', 'xprotect', 'falcond', 'com.crowdstrike.falcon.agent', 'sentineld', 'wdavdaemon',
  ],
  linux: [
    'init', 'systemd', 'systemd-journald', 'systemd-logind', 'systemd-udevd', 'systemd-networkd', 'systemd-resolved',
    'dbus-daemon', 'dbus-broker', 'networkmanager', 'auditd', 'falcon-sensor', 'falcond', 'sentinelone-agent', 'wdavdaemon', 'mdatp', 'clamd',
  ],
};
const PROTECTED_AGENT_NAMES = ['novaris agent', 'novaris-agent', 'novaris-runtime'];

function normalize(name: string, platform: NodeJS.Platform): string {
  const lower = name.trim().toLowerCase();
  if (platform === 'win32') return lower.replace(/\.exe$/, '');
  return platform === 'linux' ? lower.slice(0, LINUX_NAME_LENGTH) : lower;
}

/** Validates untrusted parameters. Throws a message meant for the person who requested the action. */
export function parseProcessSelector(parameters?: Record<string, unknown> | null): ProcessSelector {
  const pid = parameters?.pid ?? null;
  const name = parameters?.process_name ?? null;

  if (pid === null && name === null) {
    throw new Error('kill_process requires either pid or process_name');
  }
  if (pid !== null && (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 || pid > MAX_PID)) {
    throw new Error('pid must be a positive whole number');
  }
  if (name !== null && (typeof name !== 'string' || !NAME_PATTERN.test(name) || !name.trim())) {
    throw new Error('process_name may only contain letters, numbers, spaces and _ . ( ) + - (128 characters at most)');
  }
  return { pid: pid as number | null, name: name === null ? null : (name as string).trim() };
}

// Not tasklist: it depends on WMI, which is slow or broken on exactly the machines that need this action
const LIST_SCRIPT = `
  $ErrorActionPreference = 'Stop'
  [pscustomobject]@{ processes = @(Get-Process | ForEach-Object { [pscustomobject]@{ pid = $_.Id; name = $_.ProcessName } }) } |
    ConvertTo-Json -Compress -Depth 3
`.trim();

/** `ps -axo pid=,comm=`: macOS prints the full path, Linux the name. */
export function parsePs(stdout: string, platform: NodeJS.Platform): RunningProcess[] {
  return Array.from(stdout.matchAll(/^\s*(\d+)\s+(.+?)\s*$/gm), (match) => ({
    pid: Number(match[1]),
    name: platform === 'darwin' ? path.posix.basename(match[2]) : match[2],
  }));
}

/**
 * Stops processes by PID or exact name. The requested name is only ever compared
 * with the list of running processes; commands receive nothing but PIDs from it.
 */
export class ProcessTerminator {
  private readonly deps: ProcessTerminatorDeps;

  constructor(deps: Partial<ProcessTerminatorDeps> = {}) {
    this.deps = {
      runner: new ExecFileCommandRunner(),
      platform: os.platform(),
      ownPids: [process.pid, process.ppid],
      ownExecutable: path.basename(process.execPath),
      signal: (pid) => process.kill(pid, 'SIGKILL'),
      settleMs: 500,
      timeoutMs: 30000,
      ...deps,
    };
  }

  async terminate(selector: ProcessSelector): Promise<RunningProcess[]> {
    const targets = this.select(await this.list(), selector);
    for (const target of targets) this.assertAllowed(target);

    const error = await this.kill(targets.map((target) => target.pid));

    // The exit code does not say which processes survived, and its text is translated
    await new Promise((resolve) => setTimeout(resolve, this.deps.settleMs));
    const running = await this.list();
    const survivors = targets.filter((target) => running.some((p) => p.pid === target.pid && p.name === target.name));
    if (survivors.length > 0) {
      const names = survivors.map((p) => `${p.name} (${p.pid})`).join(', ');
      throw new Error(`Still running: ${names}. ${error ?? 'The process did not stop.'}`);
    }
    return targets;
  }

  private async list(): Promise<RunningProcess[]> {
    const { runner, platform, timeoutMs } = this.deps;
    let processes: RunningProcess[];
    if (platform === 'win32') {
      const result = await runPowerShellJson<{ processes?: RunningProcess[] }>({ runner }, LIST_SCRIPT, timeoutMs);
      if (!result.ok) throw new Error(`Could not list running processes: ${result.error}`);
      processes = result.data.processes ?? [];
    } else {
      const result = await runner.run('ps', ['-axo', 'pid=,comm='], { timeoutMs });
      if (!result.ok) throw new Error(`Could not list running processes: ${result.error}`);
      processes = parsePs(result.stdout, platform);
    }
    if (processes.length === 0) throw new Error('Could not list running processes: unrecognised output');
    return processes;
  }

  private select(running: RunningProcess[], { pid, name }: ProcessSelector): RunningProcess[] {
    const { platform } = this.deps;
    const wanted = name === null ? null : normalize(name, platform);
    const sameName = (p: RunningProcess) => wanted === null || normalize(p.name, platform) === wanted;

    if (pid !== null) {
      const target = running.find((p) => p.pid === pid);
      if (!target) throw new Error(`No process with PID ${pid} is running.`);
      // PIDs are reused, so a name sent along must still match
      if (!sameName(target)) throw new Error(`PID ${pid} is now "${target.name}", not "${name}".`);
      return [target];
    }

    const targets = running.filter(sameName);
    if (targets.length === 0) throw new Error(`No process named "${name}" is running.`);
    return targets;
  }

  private assertAllowed(target: RunningProcess): void {
    const { platform, ownPids, ownExecutable } = this.deps;
    const name = normalize(target.name, platform);
    const isAgent =
      ownPids.includes(target.pid) ||
      PROTECTED_AGENT_NAMES.some((own) => normalize(own, platform) === name) ||
      // Other processes of the desktop app; plain Node is shared with other programs
      (normalize(ownExecutable, platform) === name && name !== 'node');
    if (isAgent) throw new Error(`Refused: ${target.name} (${target.pid}) belongs to the Novaris Agent.`);

    const list = PROTECTED_NAMES[platform as keyof typeof PROTECTED_NAMES] ?? [];
    const isSystem = target.pid <= (platform === 'win32' ? 4 : 1);
    if (isSystem || list.some((entry) => normalize(entry, platform) === name)) {
      throw new Error(`Refused: ${target.name} (${target.pid}) is a protected system or security process.`);
    }
  }

  /** Returns why the kill failed, if it did. */
  private async kill(pids: number[]): Promise<string | null> {
    if (this.deps.platform === 'win32') {
      const args = pids.flatMap((pid) => ['/PID', String(pid)]);
      const result = await this.deps.runner.run('taskkill', [...args, '/F'], { timeoutMs: this.deps.timeoutMs });
      return result.ok ? null : result.stderr.trim().slice(0, 500) || result.error;
    }

    let error: string | null = null;
    for (const pid of pids) {
      try {
        this.deps.signal(pid);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH') error = code === 'EPERM' ? 'Permission denied.' : String(code);
      }
    }
    return error;
  }
}
