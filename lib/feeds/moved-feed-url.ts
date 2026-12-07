import { hostMatches } from '../host-match';
import { normalizeUrl } from '../url-utils';
import { decodeXmlText } from './item-block';

/**
 * Did this Wavlake feed move, and to which URL?
 *
 * Wavlake moved its feeds in 2026-12: `wavlake.com/feed/music/<uuid>` now 302s to
 * `feeds.wavlake.com/v1/album/naddr1…`, `/feed/artist/<uuid>` to `/v1/channel/<hex>`. The
 * old URLs still answer, through the redirect. Chad, 2026-12-06: a URL that answers 200
 * stays; check for redirects; when a feed URL changes, StableKraft must follow.
 *
 * The answer is a URL only on the strongest evidence, all of it:
 *   - the fetch was redirected: its final URL is not the stored one;
 *   - the final URL equals the feed's own `<atom:link rel="self">` — the feed says it lives
 *     there (a www-to-apex hop whose self link names another form is churn, not a move);
 *   - the feed's `podcast:guid` equals the row's — the same feed, not a reused URL;
 *   - the stored and the final URL are both on wavlake.com (dot-boundary).
 *
 * The routes only REPORT the answer today (`[feed-moved] would move …`). Storing it waits
 * for Chad: Wavlake answers 302 (temporary), and once we store the naddr form we stop
 * following their redirect if the form changes again.
 */
export function movedFeedUrl(
  row: { originalUrl: string; guid: string | null },
  parsed: { finalUrl?: string; selfUrl?: string | null; podcastGuid?: string | null }
): string | null {
  const rowGuid = (row.guid || '').trim().toLowerCase();
  const feedGuid = (parsed.podcastGuid || '').trim().toLowerCase();
  if (!rowGuid || rowGuid !== feedGuid) return null;
  if (!parsed.finalUrl || !parsed.selfUrl) return null;

  const stored = normalizeUrl(row.originalUrl);
  const final = normalizeUrl(parsed.finalUrl);
  if (final === stored || final !== normalizeUrl(parsed.selfUrl)) return null;

  const onWavlake = (u: string) => {
    try {
      return hostMatches(new URL(u).hostname, ['wavlake.com']);
    } catch {
      return false;
    }
  };
  if (!onWavlake(stored) || !onWavlake(final)) return null;
  return final;
}

/**
 * The channel's `<atom:link rel="self" href="…">`, decoded, else null. Item blocks are cut
 * out first: an item may carry its own atom links.
 */
export function parseAtomSelfLink(xmlText: string): string | null {
  const channel = xmlText.replace(/<item[\s>][\s\S]*?<\/item>/gi, '');
  const re = /<atom:link\b([^>]*)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(channel)) !== null) {
    const attrs = m[1];
    const rel = attrs.match(/\brel\s*=\s*(["'])(.*?)\1/i)?.[2];
    if (!rel || rel.trim().toLowerCase() !== 'self') continue;
    const href = attrs.match(/\bhref\s*=\s*(["'])(.*?)\1/i)?.[2];
    if (href && href.trim()) return decodeXmlText(href.trim());
  }
  return null;
}

/** The one read `reportMovedFeed` needs; Prisma's client fits it. */
export interface FeedUrlOwnerLookup {
  feed: {
    findUnique(args: { where: { originalUrl: string }; select: { id: true } }): Promise<{ id: string } | null>;
  };
}

/**
 * Log a Wavlake feed that moved (`[feed-moved] would move …`) and say whether another row
 * already holds the new URL. It reads and logs, and writes nothing: storing the new URL
 * waits for Chad (see `movedFeedUrl`). The reparse routes count the answer as `wouldMove`.
 */
export async function reportMovedFeed(
  db: FeedUrlOwnerLookup,
  feed: { id: string; originalUrl: string; guid: string | null },
  parsed: { finalUrl?: string; selfUrl?: string | null; podcastGuid?: string | null }
): Promise<{ to: string; heldBy: string | null } | null> {
  const to = movedFeedUrl(feed, parsed);
  if (!to) return null;
  const owner = await db.feed.findUnique({ where: { originalUrl: to }, select: { id: true } });
  const heldBy = owner && owner.id !== feed.id ? owner.id : null;
  console.warn(`[feed-moved] would move ${feed.id}: ${feed.originalUrl} -> ${to}${heldBy ? ` (URL held by ${heldBy})` : ''}`);
  return { to, heldBy };
}
