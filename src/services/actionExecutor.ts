import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runPowerShellJson } from '../evidence/probes';
import { AgentConfig } from '../types/config';
import { ResponseAction, ResponseActionType } from '../types/device';
import { CommandRunner } from '../utils/commandRunner';
import { parseProcessSelector, ProcessTerminator } from '../utils/processTerminator';
import { isYaraAvailable, scanPath as runYaraScan } from '../utils/yara';
import { ISOLATION_DEFAULT_MINUTES, NetworkIsolation } from './networkIsolation';

type Details = Record<string, unknown>;

const YARA_RULES_DIR = path.join(__dirname, '../rules/yara');
const MINUTE = 60 * 1000;
export const DEFAULT_RESTART_DELAY_SECONDS = 300;
const RESTART_MESSAGE = 'Your IT team is restarting this computer. Please save your work.';

/** These can take from minutes to hours, so other actions do not wait for them. */
export const LONG_RUNNING_ACTIONS: ReadonlySet<ResponseActionType> = new Set(['defender_scan', 'scan_path', 'refresh_inventory']);

export interface ActionExecutorOptions {
  config: AgentConfig;
  runner: CommandRunner;
  isolation: NetworkIsolation;
  /** Collects and reports everything now; returns what was and was not reported. */
  refreshInventory?: () => Promise<{ refreshed: string[]; failed: string[] }>;
  platform?: NodeJS.Platform;
}

export function restartDelaySeconds(parameters?: Details | null): number {
  const value = parameters?.delay_seconds;
  if (value === undefined || value === null) return DEFAULT_RESTART_DELAY_SECONDS;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('delay_seconds must be a number');
  return Math.max(0, Math.min(300, Math.floor(value)));
}

/** Whether this process has administrator (or root) rights. */
export async function isElevated(runner: CommandRunner, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== 'win32') return process.getuid?.() === 0;
  // The process runs at high (administrator) or system integrity level; the ids do not depend on the language
  const result = await runner.run('whoami', ['/groups'], { timeoutMs: 15000 });
  return result.ok && /S-1-16-(12288|16384)\b/.test(result.stdout);
}

/** Runs the actions themselves. Every method throws when the action did not succeed. */
export class ActionExecutor {
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: ActionExecutorOptions) {
    this.platform = options.platform ?? process.platform;
  }

  supportedActions(elevated: boolean): ResponseActionType[] {
    const windowsAdmin = this.platform === 'win32' && elevated;
    const supported: Array<[ResponseActionType, boolean]> = [
      ['collect_diagnostics', true],
      ['refresh_inventory', this.options.refreshInventory !== undefined],
      ['kill_process', true],
      ['restart_device', elevated || this.platform === 'win32'],
      ['enable_firewall', elevated && (this.platform === 'win32' || this.platform === 'linux')],
      ['scan_path', isYaraAvailable()],
      ['defender_update_signatures', windowsAdmin],
      ['defender_scan', windowsAdmin],
      ['isolate_network', windowsAdmin && this.options.config.networkIsolationEnabled === true],
      ['release_isolation', windowsAdmin && this.options.isolation.state() !== null],
    ];
    return supported.filter(([, isSupported]) => isSupported).map(([type]) => type);
  }

  execute(action: ResponseAction): Promise<Details> {
    const { parameters } = action;
    switch (action.actionType) {
      case 'collect_diagnostics':
        return this.collectDiagnostics();
      case 'refresh_inventory':
        return this.refreshInventory();
      case 'kill_process':
        return this.killProcess(parameters);
      case 'enable_firewall':
        return this.enableFirewall();
      case 'restart_device':
        return this.restartDevice(parameters);
      case 'scan_path':
        return this.scanPath(parameters);
      case 'defender_update_signatures':
        return this.updateDefender();
      case 'defender_scan':
        return this.scanWithDefender(parameters);
      case 'isolate_network':
        return this.isolate(parameters);
      case 'release_isolation':
        return this.options.isolation.release().then(() => ({ released: true }));
      default:
        throw new Error(`Unsupported action type "${action.actionType}"`);
    }
  }

  private async refreshInventory(): Promise<Details> {
    if (!this.options.refreshInventory) throw new Error('refresh_inventory is not available');
    const result = await this.options.refreshInventory();
    if (result.failed.length) {
      throw new Error(`Could not report: ${result.failed.join(', ')}. Reported: ${result.refreshed.join(', ') || 'nothing'}`);
    }
    return { refreshed: result.refreshed };
  }

  private async killProcess(parameters?: Details | null): Promise<Details> {
    const selector = parseProcessSelector(parameters);
    const stopped = await new ProcessTerminator({ timeoutMs: this.commandTimeout() }).terminate(selector);
    return { platform: this.platform, stopped_count: stopped.length, stopped: stopped.slice(0, 50) };
  }

  private async scanPath(parameters?: Details | null): Promise<Details> {
    const targetPath = typeof parameters?.path === 'string' ? parameters.path : '';
    // Absolute, so it cannot be read as an option; local, so the agent never signs in to another computer
    if (!path.isAbsolute(targetPath) || /^[\\/]{2}/.test(targetPath)) {
      throw new Error('scan_path requires an absolute path on this device');
    }
    if (!fs.existsSync(targetPath)) throw new Error('The path does not exist on this device');

    const matches = await runYaraScan(targetPath, YARA_RULES_DIR);
    return { target_path: targetPath, match_count: matches.length, matches: matches.slice(0, 100) };
  }

  private async restartDevice(parameters?: Details | null): Promise<Details> {
    const delaySeconds = restartDelaySeconds(parameters);
    const args = this.platform === 'win32'
      ? ['/r', '/f', '/t', String(delaySeconds), '/c', RESTART_MESSAGE]
      : ['-r', `+${Math.max(1, Math.ceil(delaySeconds / 60))}`, RESTART_MESSAGE];
    await this.run('shutdown', args);
    return { platform: this.platform, delay_seconds: delaySeconds };
  }

  private async enableFirewall(): Promise<Details> {
    if (this.platform === 'win32') {
      await this.run('netsh', ['advfirewall', 'set', 'allprofiles', 'state', 'on']);
      const check = await runPowerShellJson<{ disabled: string[] }>(
        { runner: this.options.runner },
        `@{ disabled = @(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { "$($_.Enabled)" -ne 'True' } | ForEach-Object { $_.Name }) } | ConvertTo-Json -Compress`,
        this.commandTimeout(),
      );
      if (!check.ok) throw new Error('The firewall was turned on, but its state could not be checked');
      if (check.data.disabled.length) {
        throw new Error(`The firewall is still off for: ${check.data.disabled.join(', ')}. A Group Policy may keep it off`);
      }
      return { platform: this.platform, enabled: true };
    }
    if (this.platform === 'linux') {
      await this.run('ufw', ['--force', 'enable']);
      return { platform: this.platform, enabled: true };
    }
    throw new Error('enable_firewall is not supported on this OS');
  }

  private async updateDefender(): Promise<Details> {
    return this.defender('Update-MpSignature', 20 * MINUTE);
  }

  private async scanWithDefender(parameters?: Details | null): Promise<Details> {
    const full = parameters?.scan_type === 'full';
    const details = await this.defender(
      `Start-MpScan -ScanType ${full ? 'FullScan' : 'QuickScan'}`,
      full ? 330 * MINUTE : 60 * MINUTE,
    );
    return { scan_type: full ? 'full' : 'quick', ...details };
  }

  private async defender(command: string, timeoutMs: number): Promise<Details> {
    if (this.platform !== 'win32') throw new Error('Microsoft Defender actions are only available on Windows');
    const result = await runPowerShellJson<Details>(
      { runner: this.options.runner },
      `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
       try {
         $since = Get-Date
         ${command}
         $s = Get-MpComputerStatus
         $found = @(Get-MpThreatDetection -ErrorAction SilentlyContinue | Where-Object { $_.InitialDetectionTime -ge $since })
         @{ signature_version = "$($s.AntivirusSignatureVersion)"; signature_age_days = [int]$s.AntivirusSignatureAge; threats_found = $found.Count } | ConvertTo-Json -Compress
       } catch { @{ error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress }`,
      timeoutMs,
    );
    if (!result.ok) throw new Error(result.reason === 'timeout' ? 'Microsoft Defender did not finish in time' : result.error);
    if (typeof result.data.error === 'string') throw new Error(result.data.error);
    return result.data;
  }

  private async isolate(parameters?: Details | null): Promise<Details> {
    const requested = parameters?.duration_minutes ?? ISOLATION_DEFAULT_MINUTES;
    if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 15 || requested > 1440) {
      throw new Error('duration_minutes must be between 15 and 1440');
    }
    const state = await this.options.isolation.isolate(requested);
    return { isolated_until: state.expiresAt };
  }

  private async collectDiagnostics(): Promise<Details> {
    const details: Details = {
      platform: this.platform,
      hostname: os.hostname(),
      os_release: os.release(),
      uptime_seconds: Math.round(os.uptime()),
      load_average: os.loadavg(),
      free_memory: os.freemem(),
      total_memory: os.totalmem(),
      network: Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) =>
        (addresses ?? []).filter((address) => !address.internal).map((address) => ({ name, address: address.address }))),
      collected_at: new Date().toISOString(),
    };
    if (this.platform === 'win32') {
      const windows = await runPowerShellJson<Details>({ runner: this.options.runner }, WINDOWS_DIAGNOSTICS, 60000);
      details.windows = windows.ok ? windows.data : { error: windows.error };
    } else {
      const disks = await this.options.runner.run('df', ['-Pk'], { timeoutMs: 15000 });
      const processes = await this.options.runner.run('ps', ['-axo', 'pid=,rss=,pcpu=,comm='], { timeoutMs: 15000 });
      details.disks = disks.ok ? disks.stdout.trim().split('\n').slice(1, 30) : { error: disks.error };
      details.top_processes = processes.ok ? topProcesses(processes.stdout) : { error: processes.error };
    }
    return details;
  }

  private commandTimeout(): number {
    return this.options.config.responseActionTimeout * 1000;
  }

  private async run(file: string, args: string[]): Promise<void> {
    const result = await this.options.runner.run(file, args, { timeoutMs: this.commandTimeout() });
    if (result.ok) return;
    const output = (result.stderr.trim() || result.stdout.trim()).slice(0, 500);
    if (result.reason === 'tool_unavailable') throw new Error(`${file} is not available on this device`);
    if (result.reason === 'timeout') throw new Error(`${file} did not finish in time`);
    throw new Error(output || result.error);
  }
}

/** Names only: command lines can contain passwords. */
export function topProcesses(stdout: string): Array<{ pid: number; memory_mb: number; cpu_percent: number; name: string }> {
  return stdout
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+([\d.,]+)\s+(.+?)\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({
      pid: Number(match[1]),
      memory_mb: Math.round(Number(match[2]) / 1024),
      cpu_percent: Number(match[3].replace(',', '.')),
      name: path.basename(match[4]),
    }))
    .sort((a, b) => b.memory_mb - a.memory_mb)
    .slice(0, 10);
}

const WINDOWS_DIAGNOSTICS = `
$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'SilentlyContinue'
$disks = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and "$($_.DriveType)" -eq 'Fixed' } | ForEach-Object {
  @{ drive = $_.Name; free_gb = [math]::Round($_.AvailableFreeSpace / 1GB, 1); total_gb = [math]::Round($_.TotalSize / 1GB, 1) } })
$top = @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 10 | ForEach-Object {
  @{ pid = $_.Id; name = $_.ProcessName; memory_mb = [int]($_.WorkingSet64 / 1MB) } })
$stopped = @(Get-Service | Where-Object { "$($_.StartType)" -eq 'Automatic' -and "$($_.Status)" -eq 'Stopped' } | Select-Object -First 30 | ForEach-Object { $_.Name })
$pending = (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending') -or
  (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired')
$errors = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = 1, 2; StartTime = (Get-Date).AddDays(-1) } -MaxEvents 200 |
  Group-Object ProviderName, Id | Sort-Object Count -Descending | Select-Object -First 10 | ForEach-Object {
    @{ source = $_.Group[0].ProviderName; event_id = $_.Group[0].Id; count = $_.Count } })
@{ disks = $disks; top_processes = $top; stopped_automatic_services = $stopped; restart_pending = $pending; system_errors_24h = $errors } |
  ConvertTo-Json -Depth 4 -Compress`;
