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
 * - **Rows merge by destination, never by name.** A destination is the address (case ignored)
 *   plus the routing key: two artists on one Wavlake node have one address and two accounts.
 *   Both paths merged by display name, so two different wallets with one name became one payment
 *   to whichever address won.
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

/** Address (case ignored) plus routing key: what one payment goes to. */
function destinationKey(r: BoostSplit): string {
  return [r.address.trim().toLowerCase(), r.customKey ?? '', r.customValue ?? ''].join('\u0000');
}

/**
 * One row per destination; the shares of a destination listed twice are added up. The first row
 * of a destination keeps its name, type and `isHost`. The input is not changed.
 */
export function mergeSameDestination(rows: readonly BoostSplit[]): BoostSplit[] {
  const out: BoostSplit[] = [];
  const seen = new Map<string, number>();
  for (const r of rows) {
    const key = destinationKey(r);
    const at = seen.get(key);
    if (at !== undefined) {
      out[at] = { ...out[at], split: out[at].split + r.split };
    } else {
      seen.set(key, out.length);
      out.push({ ...r });
    }
  }
  return out;
}

/**
 * The song's rows scaled to `remotePercentage`, then — below 100 — the show's rows scaled to the
 * rest and marked `isHost`, merged by destination. Song rows come first.
 */
export function blendVtsSplits(remote: readonly BoostSplit[], host: readonly BoostSplit[], remotePercentage: number): BoostSplit[] {
  const song = scale(remote, remotePercentage, false);
  const show = remotePercentage < 100 ? scale(host, 100 - remotePercentage, true) : [];
  return mergeSameDestination([...song, ...show]);
}
