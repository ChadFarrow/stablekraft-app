/**
 * Did a reparse change who a feed or a track pays? Report only: the reparse writes the value
 * block as it always did; this compares the stored block with the one it writes, so a run can
 * count "splits changed" and name the feeds (the weekly Wavlake re-read, lib/feeds/reparse-plan.ts).
 *
 * A plain JSON compare would call nearly every block changed. The stored block comes back from
 * a jsonb column, which reorders object keys, and older imports hold `customKey` as a number
 * (16180339) where the parser writes the string "16180339". So two blocks are the same when they
 * pay the same rows: the same (type, address, split, fee, customKey, customValue) set. Names,
 * `method` and `suggested` do not decide who is paid, so they do not count.
 *
 * Pure and import-free.
 */

type Row = Record<string, unknown>;

function text(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function splitText(v: unknown): string {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? String(n) : text(v);
}

function recipientsOf(value: unknown): Row[] | null {
  if (!value || typeof value !== 'object') return null;
  const r = (value as { recipients?: unknown }).recipients;
  return Array.isArray(r) ? (r.filter((x) => x && typeof x === 'object') as Row[]) : null;
}

/** Keys sorted at every level, so a jsonb round trip compares equal. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Row).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Row)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** One string per block that pays the same rows; null for no block (or an empty one). */
export function splitKey(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const rows = recipientsOf(value);
  if (rows === null) return `raw:${canonical(value)}`;
  if (rows.length === 0) return null;
  return rows
    .map((r) =>
      [
        text(r.type).toLowerCase(),
        text(r.address).toLowerCase(),
        splitText(r.split),
        r.fee === true || r.fee === 'true' ? 'fee' : '',
        text(r.customKey),
        text(r.customValue),
      ].join('|'),
    )
    .sort()
    .join('\n');
}

/** True when `after` pays other rows than `before`. Null and an empty block are the same: no split. */
export function valueSplitChanged(before: unknown, after: unknown): boolean {
  return splitKey(before) !== splitKey(after);
}

/** A short line for a log: `emiliosbarra@coinos.io 90, wavlake@wavlake.com 10 fee`. A node key is cut to 8. */
export function summarizeSplit(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  const rows = recipientsOf(value);
  if (rows === null) return 'other';
  if (rows.length === 0) return 'none';
  return rows
    .map((r) => {
      const address = text(r.address);
      const shown = /^[0-9a-f]{66}$/i.test(address) ? `node ${address.slice(0, 8)}…` : address || '?';
      return `${shown} ${splitText(r.split) || '?'}${r.fee === true || r.fee === 'true' ? ' fee' : ''}`;
    })
    .join(', ');
}
