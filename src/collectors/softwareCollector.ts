import * as os from 'os';
import { InstalledSoftware } from '../types/device';
import { EvidenceReason } from '../types/evidence';
import { getLogger } from '../utils/logger';
import { CommandRunner, ExecFileCommandRunner } from '../utils/commandRunner';
import { bundledOsquery, OsqueryClient } from '../utils/osquery';
import { runPowerShellJson } from '../evidence/probes';

/** A failed inventory is kept apart from an empty one, so it can be reported instead of hidden. */
export type SoftwareCollection =
  | { ok: true; source: string; items: InstalledSoftware[] }
  | { ok: false; source: string; reason: EvidenceReason; error: string };

interface UninstallEntry {
  name?: string | null;
  version?: string | null;
  date?: string | null;
}

/**
 * Installed programs as Windows records them: for the machine (64 and 32-bit)
 * and for every signed-in user whose registry this account can read.
 */
const UNINSTALL_SCRIPT = `
  $ErrorActionPreference = 'Stop'
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
  $tail = 'Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
  $machine = @("Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\$tail", "Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\$tail")
  $users = @("Registry::HKEY_USERS\\*\\SOFTWARE\\$tail")
  $items = @(Get-ItemProperty -Path ($machine + $users) -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName } |
    ForEach-Object { [pscustomobject]@{ name = [string]$_.DisplayName; version = [string]$_.DisplayVersion; date = [string]$_.InstallDate } })
  [pscustomobject]@{ items = $items } | ConvertTo-Json -Compress -Depth 3
`.trim();

/** "20261215", as installers write it. */
function parseEightDigitDate(value: string | null | undefined): Date | null {
  const match = value?.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  return date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

/** One entry per name and version; the first one wins. */
function unique(items: InstalledSoftware[]): InstalledSoftware[] {
  const seen = new Map<string, InstalledSoftware>();
  for (const item of items) {
    const key = `${item.name.toLowerCase()}::${(item.version ?? '').toLowerCase()}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return Array.from(seen.values());
}

function toSoftware(entries: UninstallEntry[]): InstalledSoftware[] {
  return unique(
    entries
      .map((entry) => ({ name: entry.name?.trim() ?? '', version: entry.version?.trim() || null, installedAt: parseEightDigitDate(entry.date) }))
      .filter((item) => item.name !== ''),
  );
}

export class SoftwareCollector {
  private logger = getLogger();

  constructor(
    private readonly runner: CommandRunner = new ExecFileCommandRunner(),
    private readonly osquery: OsqueryClient = bundledOsquery,
    private readonly platform: NodeJS.Platform = os.platform(),
  ) {}

  async collect(): Promise<SoftwareCollection> {
    const result = await this.read();
    if (result.ok) {
      this.logger.debug(`Collected ${result.items.length} software items`, { source: result.source });
    } else {
      this.logger.warn('Software inventory could not be read', { source: result.source, reason: result.reason, error: result.error });
    }
    return result;
  }

  private async read(): Promise<SoftwareCollection> {
    switch (this.platform) {
      case 'win32': {
        // The registry always works but has no Microsoft Store apps; osquery adds those when it is bundled
        const registry = await this.fromRegistry();
        const programs = await this.fromOsquery('programs', 'SELECT name, version, install_date AS date FROM programs');
        if (!registry.ok) return programs.ok ? programs : registry;
        if (!programs.ok) return registry;
        return { ok: true, source: `${registry.source}+${programs.source}`, items: unique([...registry.items, ...programs.items]) };
      }
      case 'darwin':
        return this.fromOsquery('apps', "SELECT name, COALESCE(NULLIF(bundle_short_version, ''), bundle_version) AS version FROM apps");
      case 'linux': {
        const deb = await this.fromOsquery('deb_packages', 'SELECT name, version FROM deb_packages');
        return deb.ok || deb.reason === 'tool_unavailable' ? deb : this.fromOsquery('rpm_packages', 'SELECT name, version FROM rpm_packages');
      }
      default:
        return { ok: false, source: 'agent', reason: 'unsupported_platform', error: `no software source for ${this.platform}` };
    }
  }

  private async fromRegistry(): Promise<SoftwareCollection> {
    const source = 'registry:uninstall';
    const result = await runPowerShellJson<{ items?: UninstallEntry[] }>({ runner: this.runner }, UNINSTALL_SCRIPT, 60000, 16 * 1024 * 1024);
    return result.ok ? this.nonEmpty(source, result.data.items ?? []) : { ok: false, source, reason: result.reason, error: result.error };
  }

  private async fromOsquery(table: string, sql: string): Promise<SoftwareCollection> {
    const source = `osquery:${table}`;
    const result = await this.osquery.query<UninstallEntry>(sql);
    return result.ok ? this.nonEmpty(source, result.rows) : { ok: false, source, reason: result.reason, error: result.error };
  }

  /** Every supported OS has something installed, so no entries means the read did not work. */
  private nonEmpty(source: string, entries: UninstallEntry[]): SoftwareCollection {
    const items = toSoftware(entries);
    return items.length > 0 ? { ok: true, source, items } : { ok: false, source, reason: 'not_detected', error: 'no installed software was returned' };
  }
}
