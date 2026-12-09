/**
 * Which recipients of a `<podcast:value>` block are paid when a row says fee="true".
 *
 * StableKraft used to drop every fee row ("Podcastindex.org fee injection"). Wavlake's naddr
 * feeds (2026-12) declare the artist at 90 and `wavlake@wavlake.com` at 10 with fee="true", so the
 * artist got 100% and Wavlake nothing. Chad, 2026-12-07: when the splits add up to 100 and a row
 * says fee, the row is inside the value block, so pay it as a normal split. Chad, 2026-12-09
 * (Telegram 597, "Yes"): pay every split in the value block, also a fee-marked split that a feed
 * adds on top of 100 (blubrry 3 on 100): "if it's a split in the value block, it doesn't matter
 * what it's called". Such a row is paid as its share of what the block adds up to (3 of 103).
 * There is no fee-off-the-top math here on purpose.
 *
 * Chad, 2026-12-07 and 2026-12-08: pay what the feed's value block says, as always, and not the
 * Podcast Index 1% ("most of the stuff we're doing for stablekraft, we're parsing the feeds
 * ourselves"). Podcast Index's API adds its own 1% row to the blocks it serves, so Wavlake's
 * 90 + 10 comes back as 101, and 194 tracks imported through the API hold 100 + 1 (their feeds
 * have no such row). When the block does not add up to 100 with that row in it, the row is not
 * the feed's: it is set aside, stays a fee row, and no reader pays it. A feed that puts the 1%
 * inside its block of 100 is paid as it says. A block of fee rows only pays its rows ("just pay
 * what's in the block"). The one exception is a live Podcast Index answer at boost time
 * (`podcastIndexFee`, the value-splits fallback): there the API's 1% is paid too ("I only want to
 * pay that 1% if we're actually using the API in real time").
 *
 * Callers pass the split each row will be paid with. Tests: lib/lightning/fee-recipients.test.ts.
 */

interface SplitRow {
  split?: unknown;
  fee?: unknown;
  address?: unknown;
}

/**
 * The addresses of the 1% row that Podcast Index adds to every value block it serves: its Lightning Address
 * today, its node in the older form. The one stored track on 2026-12-09 with a fee on top of 100 (Protologic
 * Music, blubrry 3) holds the node form, and Podcast Index's answer for it today holds the address form.
 */
const PODCAST_INDEX_FEE_ADDRESSES = new Set([
  'podcastindex@getalby.com',
  '03ae9f91a0cb8ff43840e3c322c4c61f019d8c1c3cea15a25cfc425ac605e61a4a',
]);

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
 * The split a reader pays a row with, taken AFTER the rule saw the raw value: a positive number as written (0.5
 * stays 0.5), else the old default of 100. A parser that turned split="0", a missing split or split="0.5" into 100
 * BEFORE the rule made a fee row on top of 100 look like a split of 100, so it took half of every boost (review of
 * #339). Give the rule the raw split, and call this after it.
 */
export function paidSplit(split: unknown): number {
  const n = typeof split === 'number' ? split : typeof split === 'string' ? Number.parseFloat(split) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 100;
}

/** A row with the split it is paid with (`paidSplit`). */
export function withPaidSplit<T extends { split?: unknown }>(row: T): T & { split: number } {
  return { ...row, split: paidSplit(row.split) };
}

function isPodcastIndexFee(recipient: SplitRow): boolean {
  return (
    isFeeRecipient(recipient) &&
    typeof recipient.address === 'string' &&
    PODCAST_INDEX_FEE_ADDRESSES.has(recipient.address.trim().toLowerCase())
  );
}

/** Every split is a number above 0. */
function splitsArePositive(recipients: readonly SplitRow[]): boolean {
  return recipients.every((r) => {
    const split = splitValue(r.split);
    return Number.isFinite(split) && split > 0;
  });
}

/** Every split is a number above 0, and together they add up to exactly 100. */
function addsUpTo100(recipients: readonly SplitRow[]): boolean {
  if (recipients.length === 0 || !splitsArePositive(recipients)) return false;
  const total = recipients.reduce((sum, r) => sum + splitValue(r.split), 0);
  return Math.abs(total - 100) < 1e-9;
}

/**
 * The feed's own block: without Podcast Index's 1% row when the block with it does not add up to
 * 100 (the API added it). "99 + Podcast Index 1" adds up to 100, so there the row is the feed's.
 */
function feedBlock<T extends SplitRow>(recipients: readonly T[]): readonly T[] {
  if (!recipients.some(isPodcastIndexFee) || addsUpTo100(recipients)) return recipients;
  return recipients.filter((r) => !isPodcastIndexFee(r));
}

/**
 * True when the block's fee rows are paid as splits: the block (already without the API's 1%) has
 * a fee row, and every split in it is above 0.
 */
function feeRowsAreSplits(recipients: readonly SplitRow[]): boolean {
  // Every fee row of the feed's block is a split (Chad, 2026-12-09: "if it's a split in the value
  // block, it doesn't matter what it's called"), on top of 100 too. A block with a missing, zero
  // or unreadable split keeps its fee rows unpaid: a reader would count that split as 100.
  return recipients.some(isFeeRecipient) && splitsArePositive(recipients);
}

/**
 * The block as it is stored: when the rule applies, each fee row of the feed's block becomes a
 * normal row (`fee: false`), so every reader that skips fee rows pays it. Otherwise the rows are
 * unchanged. For the paths that keep fee rows in the stored block (the Podcast Index imports).
 */
export function applyFeeRule<T extends SplitRow>(recipients: readonly T[]): T[] {
  const block = feedBlock(recipients);
  if (!feeRowsAreSplits(block)) return [...recipients];
  return recipients.map((r) => (block.includes(r) && isFeeRecipient(r) ? { ...r, fee: false } : r));
}

export interface PayableOptions {
  /** The block is a live Podcast Index answer at boost time: pay the API's own 1% row too. */
  podcastIndexFee?: boolean;
}

/**
 * The rows that are paid: `applyFeeRule`, then without the fee rows it did not turn into splits.
 * For the paths that never stored fee rows (the RSS value parsers) and for value-splits.
 */
export function payableRecipients<T extends SplitRow>(recipients: readonly T[], options: PayableOptions = {}): T[] {
  const rows = applyFeeRule(recipients);
  const paid = rows.filter((r) => !isFeeRecipient(r));
  // The API's 1% goes beside the rows a live answer pays, never alone: an answer with only that
  // row pays nothing, so a boost never sends 100% to Podcast Index.
  if (options.podcastIndexFee !== true || paid.length === 0) return paid;
  return rows
    .filter((r) => !isFeeRecipient(r) || isPodcastIndexFee(r))
    .map((r) => (isFeeRecipient(r) ? { ...r, fee: false } : r));
}
