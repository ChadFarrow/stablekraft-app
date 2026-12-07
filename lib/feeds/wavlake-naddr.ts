import { decode } from 'nostr-tools/nip19';
import { hostMatches } from '../host-match';

/**
 * The album UUID inside a Wavlake naddr feed URL, else null.
 *
 * Wavlake moved its album feeds to `https://feeds.wavlake.com/v1/album/naddr1…` (seen
 * 2026-12-06): a NIP-19 address of a kind 34139 event whose `d` identifier is the album's
 * old UUID, the one in `wavlake.com/feed/music/<uuid>`. The old URL 302s to the new one,
 * and the feed keeps its `podcast:guid` and item guids. A podping, a remoteItem or a PI
 * answer that names the new URL carries no visible UUID, so the lookup ladder's
 * uuid-in-URL rung cannot see it; this is what lets it find the row stored under the old
 * URL instead of minting a second one.
 *
 * Only on a wavlake.com host (dot-boundary), and only an identifier shaped like a UUID:
 * the caller matches stored URLs by substring, so anything shorter could match noise.
 * `/v1/channel/<hex>` (an artist feed) is not an naddr and answers null.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function wavlakeNaddrAlbumId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!hostMatches(parsed.hostname, ['wavlake.com'])) return null;
  const segment = parsed.pathname.split('/').find((s) => s.toLowerCase().startsWith('naddr1'));
  if (!segment) return null;
  try {
    const decoded = decode(segment);
    if (decoded.type !== 'naddr') return null;
    const id = String(decoded.data.identifier || '').trim().toLowerCase();
    return UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}
