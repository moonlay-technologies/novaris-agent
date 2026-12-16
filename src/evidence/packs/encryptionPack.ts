import { EvidenceContext, EvidencePack } from '../evidencePack';
import { ok } from '../evidenceItem';
import { readDiskEncryption, windowsSystemDrive } from '../diskEncryption';
import { EncryptionItems } from '../../types/evidence';

/** Encryption & Data Protection: system volume first, other fixed volumes as a count. */
export class EncryptionPack implements EvidencePack<'encryption'> {
  readonly category = 'encryption' as const;

  constructor(private readonly systemDrive: () => string = windowsSystemDrive) {}

  async collect(context: EvidenceContext): Promise<EncryptionItems> {
    const { system, volumes } = await readDiskEncryption(context, this.systemDrive());
    if (context.platform !== 'windows') return { system_volume: system };
    if (system.status !== 'ok') return { system_volume: system, other_volumes: system };

    const others = volumes.filter((volume) => volume.volume !== system.value.volume);
    return {
      system_volume: system,
      other_volumes: ok(system.source, { total: others.length, encrypted: others.filter((volume) => volume.encrypted).length }),
    };
  }
}
