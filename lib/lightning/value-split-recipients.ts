/**
 * The recipients that /api/lightning/value-splits answers with: the rows of the one fee rule
 * (`payableRecipients`), in the response shape. VTS segments and remote items are paid from here.
 *
 * The route used to set `fee: false` on every row it read, so a VTS boost paid the 1% Podcast
 * Index fee on top of 100 that album and track boosts drop. Chad, 2026-12-07: the Podcast Index
 * 1% is not paid; go with what the feed says. Chad, 2026-12-08: the one exception is the live
 * Podcast Index lookup at boost time, which passes `podcastIndexFee`.
 * Tests: lib/lightning/value-split-recipients.test.ts.
 *
 * No prisma import here, so the test runs without a database.
 */
import { payableRecipients, type PayableOptions, paidSplit } from './fee-recipients';

export interface ValueSplitRecipient {
  name: string;
  type: 'node' | 'lnaddress';
  address: string;
  split: number;
  fee: false;
  customKey?: string;
  customValue?: string;
}

/** Detect recipient type from address format rather than trusting stored metadata */
export function detectRecipientType(address: string): 'node' | 'lnaddress' {
  if (address.includes('@')) return 'lnaddress';
  return 'node';
}

/** Map raw V4V rows to the response format. An empty list means: try the next source. */
export function valueSplitRecipients(
  recipients: unknown,
  fallbackName: string,
  options: PayableOptions = {},
): ValueSplitRecipient[] {
  if (!Array.isArray(recipients)) return [];
  return payableRecipients(recipients, options).map((r: any) => ({
    name: r.name || fallbackName,
    type: detectRecipientType(r.address || ''),
    address: r.address || '',
    split: paidSplit(r.split),
    fee: false,
    // Routing TLV — the receiving node needs this to know which account to credit, and it is
    // what identifies a Fountain recipient published as a plain node entry.
    customKey: r.customKey ?? undefined,
    customValue: r.customValue ?? undefined,
  }));
}
