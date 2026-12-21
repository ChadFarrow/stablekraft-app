import { payableRecipients } from '../lightning/fee-recipients';

/** What the comparison of two copies reads (./self-hosted-first.ts, ./self-hosted-artists.ts). */
export interface CopySong {
  title: string | null;
  audioUrl: string | null;
  v4vRecipient?: string | null;
  v4vValue?: unknown;
}

export interface AlbumCopy {
  id: string;
  title: string;
  artist: string | null;
  originalUrl: string;
  createdAt: Date;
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

/** The rows of a value block that are paid and have an address; empty when nobody can be paid. */
export function valueRecipients(item: { v4vRecipient?: string | null; v4vValue?: unknown }): { address?: string; split?: unknown }[] {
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
    ? payableRecipients(rows as { address?: string; split?: unknown }[]).filter((r) => Boolean(r.address))
    : [];
  if (paid.length > 0) return paid;
  return item.v4vRecipient ? [{ address: item.v4vRecipient, split: 100 }] : [];
}
