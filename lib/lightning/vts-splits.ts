/**
 * The recipients of a VTS (value time split) song boost, built once for both pay paths:
 * chapter AutoBoost (`triggerChapterAutoBoost` in contexts/AudioContext.tsx) and the manual boost
 * on Now Playing (components/NowPlayingScreen.tsx).
 *
 * Two rules, both learned from production data on 2026-12-08:
 *
 * - **A row keeps its routing key.** `customKey`/`customValue` tell a shared node (Alby 696969,
 *   Wavlake 16180339, Fountain 906608) which account to credit. Both paths rebuilt each row as
 *   `{ name, address, split, type }`, so 11,497 of the 23,531 remote rows behind 7,613 of 9,441
 *   VTS segments reached the node with no account on them.
 * - **Every split entry is its own payment, never combined.** Both paths merged rows by display
 *   name, so two different wallets with one name became one payment to whichever address won.
 *   Chad, 2026-12-09 (Telegram 617): "we need to treat every lightning payment split entry as its
 *   own payment and never combine them because that's how the features are built". A show whose
 *   host plays their own music lists the same person, address and key, in both blocks: that is two
 *   entries and two payments. So there is no merge at all, not even by address and routing key.
 *
 * Kept dependency-free (no React, no Prisma), so it tests under `node:test`.
 */
import { isFeeRecipient } from './fee-recipients';

export type SplitType = 'node' | 'lnaddress';

export interface BoostSplit {
  name: string;
  address: string;
  split: number;
  type: SplitType;
  /** Routing TLV record: which account the receiving node credits. */
  customKey?: string;
  customValue?: string;
  /** True for the show's (feed-level) rows blended into a song boost. */
  isHost?: boolean;
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** One row with the routing key only when it has one, so a row without a key has no such properties. */
function withKey(row: Omit<BoostSplit, 'customKey' | 'customValue'>, customKey?: string, customValue?: string): BoostSplit {
  const out: BoostSplit = { ...row };
  if (customKey !== undefined) out.customKey = customKey;
  if (customValue !== undefined) out.customValue = customValue;
  return out;
}

/**
 * Rows of a `/api/lightning/value-splits` answer (`data.recipients`), or of
 * `formatValueSplitsForBoost`, as boost rows. Fee rows and rows with no address are left out.
 */
export function boostSplitsFromApi(rows: unknown, fallbackName: string): BoostSplit[] {
  if (!Array.isArray(rows)) return [];
  const out: BoostSplit[] = [];
  for (const r of rows as any[]) {
    if (!r || typeof r !== 'object' || isFeeRecipient(r)) continue;
    const address = text(r.address);
    if (!address) continue;
    const type: SplitType = r.type === 'lnaddress' || (r.type !== 'node' && address.includes('@')) ? 'lnaddress' : 'node';
    out.push(withKey(
      { name: text(r.name) || fallbackName, address, split: Number(r.split) || 100, type },
      text(r.customKey),
      text(r.customValue),
    ));
  }
  return out;
}

function scale(rows: readonly BoostSplit[], percentage: number, isHost: boolean): BoostSplit[] {
  const total = rows.reduce((sum, r) => sum + (r.split || 100), 0);
  if (total <= 0) return [];
  return rows.map(r => ({ ...r, split: Math.round(((r.split || 100) / total) * percentage), isHost }));
}

/**
 * The song's rows scaled to `remotePercentage`, then — below 100 — the show's rows scaled to the
 * rest and marked `isHost`. Song rows come first. One row out for every row in: nothing is merged.
 */
export function blendVtsSplits(remote: readonly BoostSplit[], host: readonly BoostSplit[], remotePercentage: number): BoostSplit[] {
  const song = scale(remote, remotePercentage, false);
  const show = remotePercentage < 100 ? scale(host, 100 - remotePercentage, true) : [];
  return [...song, ...show];
}
