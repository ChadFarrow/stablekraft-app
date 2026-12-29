/**
 * What a show's feed says about itself, for the playlist that is built from it: the default
 * template of /api/generate-playlist-rss. Until #309 that template called every show
 * "Into The Doerfel Verse". A field the feed does not have stays undefined; nothing is made up.
 */
import { decodeHtmlEntities } from '@/lib/decode-entities';

export interface SourceShow {
  title?: string;
  author?: string;
  ownerName?: string;
  ownerEmail?: string;
  link?: string;
  imageUrl?: string;
}

const first = (v: any) => (Array.isArray(v) ? v[0] : v);

function text(v: any): string | undefined {
  const node = first(v);
  const raw = node && typeof node === 'object' ? node._ ?? node['#text'] : node;
  return raw == null ? undefined : decodeHtmlEntities(String(raw)).trim() || undefined;
}

/** Only http(s): a feed's `javascript:` or `data:` address is not copied into ours. */
function httpUrl(v: any): string | undefined {
  const url = typeof v === 'string' ? v.trim() : '';
  return /^https?:\/\//i.test(url) ? url : undefined;
}

/** `channel` as xml2js (`$`, `_`) or as fast-xml-parser with no attribute prefix gives it. */
export function readSourceShow(channel: any): SourceShow {
  const owner = first(channel?.['itunes:owner']);
  const itunesImage = first(channel?.['itunes:image']);
  const link = first(channel?.link);
  return {
    title: text(channel?.title),
    author: text(channel?.['itunes:author']),
    ownerName: text(owner?.['itunes:name']),
    ownerEmail: text(owner?.['itunes:email']),
    link: httpUrl(link?._ ?? link?.['#text'] ?? link),
    imageUrl: httpUrl(itunesImage?.$?.href ?? itunesImage?.href) ?? httpUrl(first(first(channel?.image)?.url)),
  };
}
