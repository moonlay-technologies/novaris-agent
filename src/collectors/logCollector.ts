import * as os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { DeviceLogItem, DeviceLogSeverity } from '../types/device';
import { getLogger } from '../utils/logger';
import { CommandRunner, ExecFileCommandRunner } from '../utils/commandRunner';
import { parseDate, runPowerShellJson } from '../evidence/probes';

const execAsync = promisify(exec);

const MAX_RAW_CHARS = 4000;
const MAX_MESSAGE_CHARS = 8000;
const DEFAULT_LOOKBACK_MS = 10 * 60 * 1000;
/** Events can reach the log slightly late, so each run re-reads this much (duplicates are dropped by the caller). */
const OVERLAP_MS = 5000;

function truncate(text: string, max = MAX_RAW_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n... (truncated)`;
}

function severityRank(sev: DeviceLogSeverity): number {
  switch (sev) {
    case 'critical':
      return 4;
    case 'error':
      return 3;
    case 'warning':
      return 2;
    case 'info':
    default:
      return 1;
  }
}

/** Numeric event level; the level name is translated on non-English Windows. */
function mapWindowsLevel(level: unknown): DeviceLogSeverity {
  switch (Number(level)) {
    case 1:
      return 'critical';
    case 2:
      return 'error';
    case 3:
      return 'warning';
    default:
      return 'info'; // 0 LogAlways, 4 Information, 5 Verbose
  }
}

/** Event levels at or above a severity; null = no filter. */
function windowsLevelsFor(minSeverity: DeviceLogSeverity): number[] | null {
  switch (minSeverity) {
    case 'critical':
      return [1];
    case 'error':
      return [1, 2];
    case 'warning':
      return [1, 2, 3];
    default:
      return null;
  }
}

const JOURNALD_PRIORITY: Record<DeviceLogSeverity, string | null> = {
  critical: 'crit',
  error: 'err',
  warning: 'warning',
  info: null,
};

interface WindowsEvent {
  TimeCreated?: string | null;
  Level?: number | null;
  ProviderName?: string | null;
  LogName?: string | null;
  Id?: number | null;
  Message?: string | null;
}

/**
 * Reads each log oldest first and filters by level inside the query, so the
 * batch limit only counts events that will be sent and a backlog is continued
 * on the next run. Times are written as UTC ISO text because PowerShell 5.1
 * serializes dates in a form JavaScript cannot parse.
 */
export function windowsEventScript(start: Date, max: number, minSeverity: DeviceLogSeverity): string {
  const levels = windowsLevelsFor(minSeverity);
  return `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
    $start = [datetime]::Parse('${start.toISOString()}', [Globalization.CultureInfo]::InvariantCulture)
    $found = @()
    $errors = @()
    foreach ($log in @('System','Application')) {
      try {
        $filter = @{ LogName = $log; StartTime = $start${levels ? `; Level = @(${levels.join(',')})` : ''} }
        $found += @(Get-WinEvent -FilterHashtable $filter -Oldest -MaxEvents ${max})
      } catch {
        if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { $errors += ($log + ': ' + $_.Exception.Message) }
      }
    }
    $events = @($found | Sort-Object TimeCreated | Select-Object -First ${max} | ForEach-Object {
      $text = [string]$_.Message
      if ($text.Length -gt ${MAX_MESSAGE_CHARS}) { $text = $text.Substring(0, ${MAX_MESSAGE_CHARS}) }
      [pscustomobject]@{
        TimeCreated = $_.TimeCreated.ToUniversalTime().ToString('o')
        Level = [int]$_.Level
        ProviderName = $_.ProviderName
        LogName = $_.LogName
        Id = $_.Id
        Message = $text
      }
    })
    [pscustomobject]@{ events = $events; errors = $errors } | ConvertTo-Json -Compress -Depth 3
  `.trim();
}

function mapJournaldPriority(priority: string | undefined): DeviceLogSeverity {
  const p = Number(priority);
  // 0 emerg,1 alert,2 crit,3 err,4 warning,5 notice,6 info,7 debug
  if ([0, 1, 2].includes(p)) return 'critical';
  if (p === 3) return 'error';
  if (p === 4) return 'warning';
  return 'info';
}

function redactSecrets(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-\._~\+\/]+=*/g, 'Bearer [REDACTED]')
    .replace(/(api[_-]?key\s*[:=]\s*)([^\s]+)/gi, '$1[REDACTED]')
    .replace(/(password\s*[:=]\s*)([^\s]+)/gi, '$1[REDACTED]');
}

/** Drops repeats within a batch and against the previous batch's keys. */
export function dedupeLogs(logs: DeviceLogItem[], previous: ReadonlySet<string>): { fresh: DeviceLogItem[]; keys: Set<string> } {
  const keys = new Set<string>();
  const fresh: DeviceLogItem[] = [];
  for (const log of logs) {
    const key = `${log.source}|${log.severity}|${log.collectedAt.getTime()}|${log.message}`;
    if (!keys.has(key) && !previous.has(key)) fresh.push(log);
    keys.add(key);
  }
  return { fresh, keys };
}

export class LogCollector {
  private logger = getLogger();

  constructor(private readonly runner: CommandRunner = new ExecFileCommandRunner()) {}

  /** `cursor` is where the next run should continue from. */
  async collect(params: {
    since?: Date;
    maxItems: number;
    minSeverity: DeviceLogSeverity;
    includeRaw: boolean;
  }): Promise<{ logs: DeviceLogItem[]; cursor: Date }> {
    const platform = os.platform();
    const since = params.since;

    if (platform === 'win32') {
      return this.collectWindows({
        since,
        maxItems: params.maxItems,
        minSeverity: params.minSeverity,
        includeRaw: params.includeRaw,
      });
    }

    if (platform === 'linux') {
      return this.collectLinux({
        since,
        maxItems: params.maxItems,
        minSeverity: params.minSeverity,
        includeRaw: params.includeRaw,
      });
    }

    return { logs: [], cursor: new Date() };
  }

  private async collectWindows(params: {
    since?: Date;
    maxItems: number;
    minSeverity: DeviceLogSeverity;
    includeRaw: boolean;
  }): Promise<{ logs: DeviceLogItem[]; cursor: Date }> {
    const startedAt = new Date();
    const start = params.since ?? new Date(startedAt.getTime() - DEFAULT_LOOKBACK_MS);
    const max = Math.min(Math.max(params.maxItems, 1), 500);

    const result = await runPowerShellJson<{ events?: WindowsEvent[]; errors?: string[] }>(
      { runner: this.runner },
      windowsEventScript(start, max, params.minSeverity),
      60000,
      32 * 1024 * 1024,
    );
    if (!result.ok) {
      this.logger.warn('Windows log collection failed', { reason: result.reason, error: result.error });
      return { logs: [], cursor: start }; // read the same period again next time
    }

    const events = result.data.events ?? [];
    const errors = result.data.errors ?? [];
    if (errors.length > 0) {
      this.logger.warn('Some Windows event logs could not be read', { errors });
      if (events.length === 0) return { logs: [], cursor: start };
    }

    const logs: DeviceLogItem[] = [];
    let newest = start;
    for (const event of events) {
      const occurredAt = parseDate(event.TimeCreated);
      if (!occurredAt) continue;
      if (occurredAt > newest) newest = occurredAt;

      const message = redactSecrets(String(event.Message || '')).trim();
      if (!message) continue;
      logs.push({
        severity: mapWindowsLevel(event.Level),
        source: `windows:eventlog:${event.LogName || 'eventlog'}:${event.ProviderName || 'unknown'}`.substring(0, 100),
        message,
        raw: params.includeRaw ? truncate(redactSecrets(JSON.stringify(event))) : null,
        collectedAt: occurredAt,
      });
    }

    // A full batch may have left newer events behind: continue from the last one read,
    // always moving forward even if the whole batch shares one timestamp
    const cursor = events.length >= max
      ? new Date(Math.max(newest.getTime(), start.getTime() + 1))
      : new Date(Math.max(startedAt.getTime() - OVERLAP_MS, start.getTime()));
    return { logs, cursor };
  }

  private async collectLinux(params: {
    since?: Date;
    maxItems: number;
    minSeverity: DeviceLogSeverity;
    includeRaw: boolean;
  }): Promise<{ logs: DeviceLogItem[]; cursor: Date }> {
    const has = async (bin: string) => {
      try {
        await execAsync(`command -v ${bin}`, { timeout: 10000 });
        return true;
      } catch {
        return false;
      }
    };

    if (await has('journalctl')) {
      return this.collectJournald(params);
    }

    // Fallback to syslog tail
    return this.collectSyslog(params);
  }

  private async collectJournald(params: {
    since?: Date;
    maxItems: number;
    minSeverity: DeviceLogSeverity;
    includeRaw: boolean;
  }): Promise<{ logs: DeviceLogItem[]; cursor: Date }> {
    const max = Math.min(Math.max(params.maxItems, 1), 500);
    const startedAt = new Date();
    const start = params.since ?? new Date(startedAt.getTime() - DEFAULT_LOOKBACK_MS);
    const minRank = severityRank(params.minSeverity);
    const priority = JOURNALD_PRIORITY[params.minSeverity];

    // Output one JSON object per line. The priority filter keeps the limit for entries that will be sent.
    const command = `journalctl --since "${start.toISOString()}"${priority ? ` -p ${priority}` : ''} -o json --no-pager -n ${max}`;

    try {
      const { stdout } = await execAsync(command, { timeout: 60000, maxBuffer: 5 * 1024 * 1024 });
      const lines = (stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
      const logs: DeviceLogItem[] = [];

      for (const line of lines) {
        try {
          const e: any = JSON.parse(line);
          const sev = mapJournaldPriority(e?.PRIORITY);
          if (severityRank(sev) < minRank) continue;

          const msg = String(e?.MESSAGE || '').trim();
          if (!msg) continue;

          const unit = e?._SYSTEMD_UNIT || e?.SYSLOG_IDENTIFIER || e?._COMM || 'journald';
          const source = `linux:journald:${unit}`.substring(0, 100);

          // __REALTIME_TIMESTAMP is microseconds since epoch (string)
          const tsMicros = Number(e?.__REALTIME_TIMESTAMP);
          const collectedAt = Number.isFinite(tsMicros) ? new Date(tsMicros / 1000) : new Date();
          // Ensure the date is valid
          const validDate = !isNaN(collectedAt.getTime()) ? collectedAt : new Date();

          logs.push({
            severity: sev,
            source,
            message: redactSecrets(msg),
            raw: params.includeRaw ? truncate(redactSecrets(line)) : null,
            collectedAt: validDate,
          });
        } catch {
          // ignore line parse errors
        }
      }

      return { logs, cursor: new Date(Math.max(startedAt.getTime() - OVERLAP_MS, start.getTime())) };
    } catch (error: any) {
      this.logger.warn('journald log collection failed', { error: error?.message || error });
      return { logs: [], cursor: start };
    }
  }

  private async collectSyslog(params: {
    since?: Date;
    maxItems: number;
    minSeverity: DeviceLogSeverity;
    includeRaw: boolean;
  }): Promise<{ logs: DeviceLogItem[]; cursor: Date }> {
    const max = Math.min(Math.max(params.maxItems, 1), 500);
    const minRank = severityRank(params.minSeverity);

    // Choose common syslog file path
    const paths = ['/var/log/syslog', '/var/log/messages'];

    // Use shell to pick existing file + tail it
    const command = `for f in ${paths.join(' ')}; do if [ -f "$f" ]; then echo "$f"; break; fi; done`;

    try {
      const { stdout: which } = await execAsync(command, { timeout: 10000 });
      const file = (which || '').trim();
      if (!file) return { logs: [], cursor: new Date() };

      const { stdout } = await execAsync(`tail -n ${max} "${file}"`, { timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
      const lines = (stdout || '').split('\n').filter(Boolean);

      const logs: DeviceLogItem[] = lines
        .map((l) => {
          // Very best-effort parsing: no reliable year in classic syslog format
          const msg = redactSecrets(l).trim();
          const sev: DeviceLogSeverity = msg.toLowerCase().includes('error')
            ? 'error'
            : msg.toLowerCase().includes('warn')
              ? 'warning'
              : 'info';

          return {
            severity: sev,
            source: `linux:syslog:${file}`.substring(0, 100),
            message: msg,
            raw: params.includeRaw ? truncate(msg) : null,
            collectedAt: new Date(),
          };
        })
        .filter((l) => severityRank(l.severity) >= minRank);

      return { logs, cursor: new Date() };
    } catch (error: any) {
      this.logger.warn('syslog log collection failed', { error: error?.message || error });
      return { logs: [], cursor: new Date() };
    }
  }
}

