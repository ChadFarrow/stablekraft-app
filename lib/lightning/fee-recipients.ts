/**
 * Which recipients of a `<podcast:value>` block are paid when a row says fee="true".
 *
 * StableKraft used to drop every fee row ("Podcastindex.org fee injection"). Wavlake's naddr
 * feeds (2026-12) declare the artist at 90 and `wavlake@wavlake.com` at 10 with fee="true", so the
 * artist got 100% and Wavlake nothing. Chad, 2026-12-07: when the splits add up to 100 and a row
 * says fee, the row is inside the value block, so pay it as a normal split. Every other fee case
 * (a fee on top of 100, such as Podcast Index's own 1%) stays as before: the fee row is not paid.
 * There is no fee-off-the-top math here on purpose.
 *
 * Callers pass the split each row will be paid with. Tests: lib/lightning/fee-recipients.test.ts.
 */

interface SplitRow {
  split?: unknown;
  fee?: unknown;
}

/** fee="true" in the feed: `true`, or the attribute string `'true'`. */
export function isFeeRecipient(recipient: { fee?: unknown }): boolean {
  return recipient.fee === true || recipient.fee === 'true';
}

function splitValue(split: unknown): number {
  if (typeof split === 'number') return split;
  if (typeof split === 'string' && split.trim() !== '') return Number(split.trim());
  return NaN;
}

/**
 * True when the block has a fee row and a normal row, every split is a number above 0, and all
 * the splits together add up to exactly 100. Anything unclear keeps the old behaviour.
 */
function feeRowsAreSplits(recipients: readonly SplitRow[]): boolean {
  if (!recipients.some(isFeeRecipient)) return false;
  if (!recipients.some((r) => !isFeeRecipient(r))) return false;
  let total = 0;
  for (const r of recipients) {
    const split = splitValue(r.split);
    if (!Number.isFinite(split) || split <= 0) return false;
    total += split;
  }
  return Math.abs(total - 100) < 1e-9;
}

/**
 * The block as it is stored: when the rule applies, each fee row becomes a normal row
 * (`fee: false`), so every reader that skips fee rows pays it. Otherwise the rows are unchanged.
 * For the paths that keep fee rows in the stored block (the Podcast Index imports).
 */
export function applyFeeRule<T extends SplitRow>(recipients: readonly T[]): T[] {
  if (!feeRowsAreSplits(recipients)) return [...recipients];
  return recipients.map((r) => (isFeeRecipient(r) ? { ...r, fee: false } : r));
}

/**
 * The rows that are paid: `applyFeeRule`, then without the fee rows it did not turn into splits.
 * For the paths that never stored fee rows (the RSS value parsers).
 */
export function payableRecipients<T extends SplitRow>(recipients: readonly T[]): T[] {
  return applyFeeRule(recipients).filter((r) => !isFeeRecipient(r));
}
