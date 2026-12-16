import { EvidenceContext } from './evidencePack';
import { failed, fromFailure, ok, unknown } from './evidenceItem';
import { runPowerShellJson, toInt } from './probes';
import { EvidenceItem, SystemVolumeValue } from '../types/evidence';

/** Every fixed volume that could be read, or why none could. */
export interface DiskEncryptionState {
  system: EvidenceItem<SystemVolumeValue>;
  volumes: SystemVolumeValue[];
}

interface BitlockerRow {
  drive_letter?: string | null;
  conversion_status?: string | number | null;
  protection_status?: string | number | null;
  encryption_method?: string | number | null;
  percentage_encrypted?: string | number | null;
}

/** Win32_EncryptableVolume.EncryptionMethod */
const CIM_METHODS: Record<number, string> = {
  1: 'AES_128_WITH_DIFFUSER',
  2: 'AES_256_WITH_DIFFUSER',
  3: 'AES_128',
  4: 'AES_256',
  5: 'HARDWARE_ENCRYPTION',
  6: 'XTS_AES_128',
  7: 'XTS_AES_256',
};

// Both scripts avoid text that Windows translates, unlike parsing `manage-bde`.
const CIM_SCRIPT = `
  $ErrorActionPreference = 'Stop'
  $v = Get-CimInstance -Namespace root/CIMV2/Security/MicrosoftVolumeEncryption -ClassName Win32_EncryptableVolume
  [pscustomobject]@{ volumes = @($v | ForEach-Object { [pscustomobject]@{
    drive_letter = $_.DriveLetter; conversion_status = $_.ConversionStatus
    protection_status = $_.ProtectionStatus; encryption_method = $_.EncryptionMethod
  } }) } | ConvertTo-Json -Compress -Depth 3
`.trim();

const SHELL_SCRIPT = `
  $ErrorActionPreference = 'Stop'
  $shell = New-Object -ComObject Shell.Application
  $drives = [IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' } | ForEach-Object { $_.Name.Substring(0, 2) }
  [pscustomobject]@{ volumes = @($drives | ForEach-Object { [pscustomobject]@{
    drive_letter = $_; state = $shell.NameSpace($_).Self.ExtendedProperty('System.Volume.BitLockerProtection')
  } }) } | ConvertTo-Json -Compress -Depth 3
`.trim();

function fromBitlockerRow(row: BitlockerRow): SystemVolumeValue | null {
  if (!row.drive_letter) return null; // recovery and EFI partitions
  const conversion = toInt(row.conversion_status);
  const protection = toInt(row.protection_status);
  const method = typeof row.encryption_method === 'number' ? CIM_METHODS[row.encryption_method] : row.encryption_method;
  return {
    volume: row.drive_letter.toUpperCase(),
    encrypted: conversion === 1 || (toInt(row.percentage_encrypted) ?? 0) >= 100,
    method: method && !/^none$/i.test(method) ? method : null,
    protection_on: protection === 1 ? true : protection === 0 ? false : null,
  };
}

/** Explorer's BitLocker state. Readable by a normal user; states it does not settle are left out. */
function fromShellState(volume: string, state: number | null): SystemVolumeValue | null {
  const value = (encrypted: boolean, protectionOn: boolean): SystemVolumeValue => ({
    volume: volume.toUpperCase(), encrypted, method: null, protection_on: protectionOn,
  });
  switch (state) {
    case 1: // on
    case 6: // on, locked
      return value(true, true);
    case 5: // suspended
      return value(true, false);
    case 2: // off
    case 3: // encrypting
    case 4: // decrypting
      return value(false, false);
    default:
      return null;
  }
}

const present = <T>(value: T | null): value is T => value !== null;

async function readWindows(context: EvidenceContext, drive: string): Promise<DiskEncryptionState> {
  // A list without the system drive means BitLocker does not cover it
  const state = (source: string, volumes: SystemVolumeValue[]): DiskEncryptionState => ({
    system: ok(source, volumes.find((v) => v.volume === drive) ?? { volume: drive, encrypted: false, method: null, protection_on: false }),
    volumes,
  });

  // Needs administrator rights; without them it returns no rows, which is not an answer
  const query = await context.osquery.query<BitlockerRow>(
    'SELECT drive_letter, conversion_status, protection_status, encryption_method, percentage_encrypted FROM bitlocker_info',
  );
  if (query.ok) {
    const volumes = query.rows.map(fromBitlockerRow).filter(present);
    if (volumes.length > 0) return state('osquery:bitlocker_info', volumes);
  }

  if (context.elevated) {
    const cim = await runPowerShellJson<{ volumes?: BitlockerRow[] }>(context, CIM_SCRIPT);
    const volumes = cim.ok ? (cim.data.volumes ?? []).map(fromBitlockerRow).filter(present) : [];
    if (volumes.length > 0) return state('cim:Win32_EncryptableVolume', volumes);
  }

  const source = 'shell:BitLockerProtection';
  const shell = await runPowerShellJson<{ volumes?: Array<{ drive_letter: string; state: unknown }> }>(context, SHELL_SCRIPT);
  if (!shell.ok) {
    const system = shell.reason === 'parse_error' ? failed<SystemVolumeValue>(source, shell.reason, shell.error) : fromFailure<SystemVolumeValue>(source, shell, context.elevated);
    return { system, volumes: [] };
  }
  const volumes = (shell.data.volumes ?? []).map((v) => fromShellState(v.drive_letter, toInt(v.state))).filter(present);
  const system = volumes.find((v) => v.volume === drive);
  if (system) return { system: ok(source, system), volumes };
  return {
    system: unknown(source, context.elevated ? 'not_detected' : 'insufficient_privilege', `no source reported the BitLocker state of ${drive}`),
    volumes,
  };
}

async function readMac(context: EvidenceContext): Promise<EvidenceItem<SystemVolumeValue>> {
  const source = 'cli:fdesetup';
  const result = await context.runner.run('fdesetup', ['status'], { timeoutMs: 15000 });
  if (!result.ok) return fromFailure(source, result, context.elevated);
  if (!/FileVault is (On|Off)/i.test(result.stdout)) return failed(source, 'parse_error', 'unrecognised fdesetup output');
  const on = /FileVault is On/i.test(result.stdout);
  return ok(source, { volume: '/', encrypted: on, method: on ? 'FileVault' : null, protection_on: null });
}

async function readLinux(context: EvidenceContext): Promise<EvidenceItem<SystemVolumeValue>> {
  const source = 'cli:findmnt,lsblk';
  const mount = await context.runner.run('findmnt', ['-n', '-o', 'SOURCE', '/'], { timeoutMs: 10000 });
  if (!mount.ok) return fromFailure(source, mount, context.elevated);
  // Btrfs subvolumes show as "/dev/nvme0n1p3[/@]"
  const device = mount.stdout.trim().replace(/\[.*\]$/, '');
  if (!device.startsWith('/dev/')) return unknown(source, 'not_detected', `root is not a block device (${device.split('/').pop()})`);

  // -s walks from the root device down to its parents, so LUKS under LVM is found too
  const tree = await context.runner.run('lsblk', ['-s', '-n', '-r', '-o', 'NAME,TYPE', device], { timeoutMs: 10000 });
  if (!tree.ok) return fromFailure(source, tree, context.elevated);
  const encrypted = tree.stdout.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[1] === 'crypt');
  return ok(source, { volume: '/', encrypted, method: encrypted ? 'LUKS' : null, protection_on: null });
}

export function windowsSystemDrive(): string {
  return (process.env.SystemDrive || 'C:').toUpperCase();
}

/**
 * Disk encryption, trying each source in turn. Shared by the evidence pack and
 * the security posture report. Recovery material is never read.
 */
export async function readDiskEncryption(context: EvidenceContext, systemDrive = windowsSystemDrive()): Promise<DiskEncryptionState> {
  if (context.platform === 'windows') return readWindows(context, systemDrive);
  const system = context.platform === 'macos' ? await readMac(context) : await readLinux(context);
  return { system, volumes: system.status === 'ok' ? [system.value] : [] };
}

/** Encrypted with the key protected: a suspended BitLocker volume leaves its key readable. */
export function isProtected(volume: SystemVolumeValue): boolean {
  return volume.encrypted && volume.protection_on !== false;
}
