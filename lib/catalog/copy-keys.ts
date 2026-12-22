import { payableRecipients } from '../lightning/fee-recipients';

/** What the comparison of two copies reads (./self-hosted-first.ts, ./self-hosted-artists.ts). */
export interface CopySong {
  title: string | null;
  audioUrl: string | null;
  v4vRecipient?: string | null;
  v4vValue?: unknown;
  valueTimeSplits?: unknown;
}

export interface AlbumCopy {
  id: string;
  title: string;
  artist: string | null;
  originalUrl: string;
  v4vRecipient?: string | null;
  v4vValue?: unknown;
  songs: CopySong[];
}

export function titleKey(title: string): string {
  return (title || '').toLowerCase().trim();
}

/** The grid's own key, unchanged: a row without an artist counts under its title (`feedToAlbum`). */
export function artistKey(row: { artist: string | null; title: string }): string {
  return titleKey(row.artist || row.title);
}

/** The title without punctuation and without the words "single" and "EP"; '' when nothing is left. */
export function looseTitleKey(title: string): string {
  return (title || '')
    .toLowerCase()
    .replace(/['’‘`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(?:single|ep)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The album id in a `wavlake.com/feed/<id>` or `/feed/music/<id>` address, else null. An naddr address
 * (`feeds.wavlake.com/v1/album/…`) answers null: it names a key too, and the id alone does not say whose album it is.
 */
export function wavlakeAlbumId(url: string): string | null {
  const id = /^https:\/\/(?:www\.)?wavlake\.com\/feed\/(?:music\/)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i.exec(url)?.[1];
  return id?.toLowerCase() ?? null;
}

type PaidRow = { address: string; type?: string; split?: unknown };

/** The rows of a value block that are paid and have an address. */
export function valueRecipients(item: { v4vRecipient?: string | null; v4vValue?: unknown }): PaidRow[] {
  let value = item.v4vValue as any;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  const rows = value?.recipients || value?.destinations;
  const paid = Array.isArray(rows)
    ? payableRecipients(rows as PaidRow[]).filter((r) => typeof r.address === 'string' && r.address !== '')
    : [];
  if (paid.length > 0) return paid;
  return item.v4vRecipient ? [{ address: item.v4vRecipient }] : [];
}

/** Nodes that closed all their channels: a keysend to one finds no route. Read on 2026-12-21. */
const CLOSED_NODES = new Set([
  '030a58b8653d32b99200a2334cfe913e51dc7d155aa0116c176657a4f1722677a3', // getalby.com, since 2026-06
  '036057de949c308f3f0116a3b993d4cf3de35dc312f11c961ac4f81ac78512fd7e', // WavlakeA, Wavlake's first node
]);

/** Can at least one row of the item's value block receive a payment? */
export function canBePaid(item: { v4vRecipient?: string | null; v4vValue?: unknown }): boolean {
  return valueRecipients(item).some((r) => !CLOSED_NODES.has(r.address.trim().toLowerCase()));
}
