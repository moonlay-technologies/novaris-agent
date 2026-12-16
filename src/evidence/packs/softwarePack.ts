import { createHash } from 'crypto';
import { EvidenceContext, EvidencePack } from '../evidencePack';
import { failed, ok, unknown } from '../evidenceItem';
import { InstalledSoftware } from '../../types/device';
import { EvidenceReason, SoftwareItems } from '../../types/evidence';

/** The agent's latest software collection, as kept for /software/sync. */
export interface SoftwareSnapshot {
  enabled: boolean;
  /** null = not collected yet in this run. */
  items: InstalledSoftware[] | null;
  /** Why the latest collection did not work; null = it did. */
  failure: { source: string; reason: EvidenceReason; error: string } | null;
  lastSyncedAt: Date | null;
}

export function inventoryHash(items: InstalledSoftware[]): string {
  const lines = items.map((item) => `${item.name.trim().toLowerCase()}|${(item.version || '').trim().toLowerCase()}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/**
 * Software Inventory summary. The list itself keeps travelling through
 * /software/sync (used by software policies); this reports its size,
 * fingerprint and freshness, so an empty or stale inventory is visible.
 */
export class SoftwarePack implements EvidencePack<'software'> {
  readonly category = 'software' as const;

  constructor(private readonly snapshot: () => SoftwareSnapshot) {}

  async collect(_context: EvidenceContext): Promise<SoftwareItems> {
    const source = 'agent:software-inventory';
    const { enabled, items, failure, lastSyncedAt } = this.snapshot();
    if (!enabled) return { inventory: unknown(source, 'not_configured', 'software collection is disabled (collectSoftware=false)') };
    if (failure) {
      const couldNotCheck = failure.reason === 'tool_unavailable' || failure.reason === 'not_detected' || failure.reason === 'unsupported_platform';
      return { inventory: (couldNotCheck ? unknown : failed)(failure.source, failure.reason, failure.error) };
    }
    if (items === null) return { inventory: unknown(source, 'not_detected', 'software inventory not collected yet') };
    return {
      inventory: ok(source, {
        item_count: items.length,
        inventory_hash: inventoryHash(items),
        last_synced_at: lastSyncedAt ? lastSyncedAt.toISOString() : null,
      }),
    };
  }
}
