import { randomUUID } from 'crypto';
import * as dns from 'dns';
import * as fs from 'fs';
import * as path from 'path';
import { runPowerShellJson } from '../evidence/probes';
import { CommandRunner } from '../utils/commandRunner';

export const ISOLATION_DEFAULT_MINUTES = 240;
/** An isolated device that cannot reach the server for this long gets its network back. */
const UNREACHABLE_RELEASE_MS = 15 * 60 * 1000;
const TASK_NAME = 'Novaris release isolation';
const RULE_PREFIX = 'Novaris isolation';

export interface IsolationState {
  startedAt: string;
  expiresAt: string;
  addresses: string[];
}

export interface NetworkIsolationOptions {
  apiUrl: string;
  runner: CommandRunner;
  /** Resolves when the server answered, whatever the answer was. */
  checkServer: () => Promise<boolean>;
  directory?: string;
  resolve?: (host: string) => Promise<string[]>;
  now?: () => number;
}

/** Only administrators can write here, so nobody can swap the firewall settings that get restored. */
export function isolationDirectory(): string {
  return path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Novaris Agent State');
}

const resolveHost = async (host: string): Promise<string[]> =>
  (await dns.promises.lookup(host, { all: true })).map((entry) => entry.address);

const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/**
 * Cuts a Windows device off the network, except for the Novaris server, DNS and DHCP.
 *
 * The complete firewall policy is exported first and imported again on release. A scheduled
 * task that does the same at the end time is registered before anything is blocked, so the
 * device is released even when the agent no longer runs.
 */
export class NetworkIsolation {
  private readonly directory: string;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly now: () => number;
  private lastServerContact: number;

  constructor(private readonly options: NetworkIsolationOptions) {
    this.directory = options.directory ?? isolationDirectory();
    this.resolve = options.resolve ?? resolveHost;
    this.now = options.now ?? Date.now;
    this.lastServerContact = this.now();
  }

  state(): IsolationState | null {
    try {
      const state = JSON.parse(fs.readFileSync(this.file('state.json'), 'utf-8')) as IsolationState;
      // An unreadable end time counts as passed, so the device is released
      return { ...state, expiresAt: Number.isNaN(Date.parse(state.expiresAt)) ? new Date(0).toISOString() : state.expiresAt };
    } catch {
      return fs.existsSync(this.file('state.json')) ? { startedAt: '', expiresAt: new Date(0).toISOString(), addresses: [] } : null;
    }
  }

  async isolate(minutes: number): Promise<IsolationState> {
    if (this.state()) throw new Error('The device is already isolated');

    const { hostname, port } = this.server();
    const addresses = await this.resolve(hostname);
    if (!addresses.length) throw new Error('The address of the Novaris server could not be resolved');

    const backup = this.file('firewall.wfw');
    fs.mkdirSync(this.directory, { recursive: true });
    fs.rmSync(backup, { force: true });
    await this.netsh(['advfirewall', 'export', backup]);
    if (!fs.existsSync(backup)) throw new Error('The firewall settings could not be saved, so nothing was changed');

    const state: IsolationState = {
      startedAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + minutes * 60000).toISOString(),
      addresses,
    };
    await this.registerReleaseTask(state.expiresAt);
    this.saveState(state);
    this.lastServerContact = this.now();

    try {
      await this.netsh(['advfirewall', 'firewall', 'delete', 'rule', 'name=all']);
      await this.allowServer(addresses, port);
      for (const rule of [
        ['dir=out', 'protocol=UDP', 'remoteip=dns', 'remoteport=53'],
        ['dir=out', 'protocol=TCP', 'remoteip=dns', 'remoteport=53'],
        ['dir=out', 'protocol=UDP', 'localport=68', 'remoteport=67'],
        ['dir=in', 'protocol=UDP', 'localport=68', 'remoteport=67'],
      ]) {
        await this.allow(rule);
      }
      await this.netsh(['advfirewall', 'set', 'allprofiles', 'state', 'on']);
      await this.netsh(['advfirewall', 'set', 'allprofiles', 'firewallpolicy', 'blockinbound,blockoutbound']);
      await this.verify();
    } catch (error) {
      await this.release();
      throw new Error(`Isolation failed and was undone: ${(error as Error).message}`);
    }
    return state;
  }

  async release(): Promise<void> {
    if (!this.state()) throw new Error('The device is not isolated');
    // The state and the scheduled task stay in place when this fails, so it is tried again
    await this.netsh(['advfirewall', 'import', this.file('firewall.wfw')]);
    fs.rmSync(this.file('state.json'), { force: true });
    await this.powershell(`Unregister-ScheduledTask -TaskName ${quote(TASK_NAME)} -Confirm:$false -ErrorAction SilentlyContinue`);
  }

  /** Call regularly. Returns the reason when the device was released. */
  async tick(serverReachable: boolean): Promise<string | null> {
    const state = this.state();
    if (serverReachable) this.lastServerContact = this.now();
    if (!state) return null;

    if (Date.parse(state.expiresAt) <= this.now()) {
      await this.release();
      return 'the isolation period ended';
    }
    if (this.now() - this.lastServerContact >= UNREACHABLE_RELEASE_MS) {
      await this.release();
      return 'the server could not be reached for 15 minutes';
    }

    // The server may move to another address, for example behind a load balancer
    const { hostname, port } = this.server();
    const current = await this.resolve(hostname).catch(() => [] as string[]);
    const added = current.filter((address) => !state.addresses.includes(address));
    if (added.length) {
      await this.allowServer(added, port);
      this.saveState({ ...state, addresses: [...state.addresses, ...added] });
    }
    return null;
  }

  private async verify(): Promise<void> {
    // Group Policy can override the local settings
    const active = await runPowerShellJson<{ blocked: boolean }>(
      { runner: this.options.runner },
      `$p = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
       $open = @($p | Where-Object { "$($_.Enabled)" -ne 'True' -or "$($_.DefaultOutboundAction)" -ne 'Block' })
       @{ blocked = ($p.Count -gt 0 -and $open.Count -eq 0) } | ConvertTo-Json -Compress`,
      30000,
    );
    if (!active.ok || !active.data.blocked) {
      throw new Error('the firewall did not apply the block; a Group Policy may override it');
    }
    if (!(await this.options.checkServer())) throw new Error('the Novaris server could not be reached any more');
  }

  private async registerReleaseTask(expiresAt: string): Promise<void> {
    const script = this.file('release.ps1');
    fs.writeFileSync(
      script,
      [
        `& "$env:SystemRoot\\System32\\netsh.exe" advfirewall import ${quote(this.file('firewall.wfw'))}`,
        'if ($LASTEXITCODE -eq 0) {',
        `  Remove-Item -LiteralPath ${quote(this.file('state.json'))} -Force -ErrorAction SilentlyContinue`,
        `  Unregister-ScheduledTask -TaskName ${quote(TASK_NAME)} -Confirm:$false`,
        '}',
        '',
      ].join('\r\n'),
      'utf-8',
    );
    // Repeats every 5 minutes until the import succeeds, and catches up when the device was off
    await this.powershell(
      `$ErrorActionPreference = 'Stop'
       $at = [DateTime]::Parse(${quote(expiresAt)}, [Globalization.CultureInfo]::InvariantCulture)
       $trigger = New-ScheduledTaskTrigger -Once -At $at -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 30)
       $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Argument ${quote(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}"`)}
       $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
       $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
       Register-ScheduledTask -TaskName ${quote(TASK_NAME)} -Trigger $trigger -Action $action -Settings $settings -Principal $principal -Force | Out-Null
       Get-ScheduledTask -TaskName ${quote(TASK_NAME)} | Out-Null`,
    );
  }

  private allowServer(addresses: string[], port: number): Promise<void> {
    return this.allow(['dir=out', 'protocol=TCP', `remoteip=${addresses.join(',')}`, `remoteport=${port}`]);
  }

  private async allow(rule: string[]): Promise<void> {
    await this.netsh(['advfirewall', 'firewall', 'add', 'rule', `name=${RULE_PREFIX} ${randomUUID()}`, 'action=allow', ...rule]);
  }

  private server(): { hostname: string; port: number } {
    const url = new URL(this.options.apiUrl);
    return { hostname: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || (url.protocol === 'http:' ? 80 : 443) };
  }

  private file(name: string): string {
    return path.join(this.directory, name);
  }

  private saveState(state: IsolationState): void {
    fs.writeFileSync(this.file('state.json'), JSON.stringify(state), 'utf-8');
  }

  private async netsh(args: string[]): Promise<void> {
    await this.run('netsh', args);
  }

  private async powershell(script: string): Promise<void> {
    await this.run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]);
  }

  private async run(file: string, args: string[]): Promise<void> {
    const result = await this.options.runner.run(file, args, { timeoutMs: 60000 });
    // netsh prints its errors to stdout
    if (!result.ok) throw new Error((result.stderr.trim() || result.stdout.trim() || result.error).slice(0, 300));
  }
}
