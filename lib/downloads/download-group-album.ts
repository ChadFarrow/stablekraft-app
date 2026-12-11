/**
 * The album the Downloads page hands the player (`playAlbum`): the download records, plus each
 * track's row from `/api/music-tracks/[id]` when the page could look it up.
 *
 * Why the lookup (2026-12-11). A listener's Boost sheet said "Boosting O Come, O Come by Unknown
 * Artist" and "No V4V payment info available for this track" for a song whose feed, database row
 * and API all carry the artist and a 6-row value block. The page built the album from the records
 * alone: no track id, no value block, no feed identity, and "Unknown Artist" for a record with no
 * artist (an album downloaded from its album page stored none). Now Playing had nothing to pay, and
 * with no track id `BoostButton` could not look anything up. The track-end AutoBoost skipped those
 * songs for the same reason, and said nothing.
 *
 * The value block is looked up when the page is used, by the ids the records already hold, and is
 * never copied into IndexedDB: a stored copy goes stale and would pay recipients the feed has
 * since dropped. The lookup is the same route `BoostButton` and its boost note read, so a song
 * boosted from Downloads names the artist, the people and the feed that the album page names.
 *
 * Pure apart from the `fetchJson` it is given, so `download-group-album.test.ts` runs without a
 * browser.
 */
import type { RSSAlbum } from '../rss-parser/types';
import type { DownloadRecord } from './downloads-db';

export interface DownloadGroup {
  id: string;
  kind: 'album' | 'loose';
  title: string;
  coverArt?: string;
  records: DownloadRecord[];
}

/** The fields of a `/api/music-tracks/[id]` answer that the player and the Boost sheet read. */
export interface ResolvedDownloadTrack {
  id: string;
  /** The track's artist, else its feed's (the route falls back). */
  artist?: string;
  /** The track's value block, else its feed's (the route falls back). Fee rows are kept: every
   *  reader applies the fee rule itself (lib/v4v-utils.ts). */
  v4vValue?: Record<string, unknown>;
  v4vRecipient?: string;
  feedId?: string;
  feedTitle?: string;
  feedArtist?: string;
  feedUrl?: string;
  feedGuid?: string;
  /** The track's own <podcast:person> entries. */
  persons?: unknown[];
  /** The feed's <podcast:person> entries. */
  feedPersons?: unknown[];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const list = (v: unknown): unknown[] | undefined => (Array.isArray(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * Reads one `/api/music-tracks/[id]` answer. Only an answer for `expectedId` counts, so a
 * redirect, an error page or a different row can never put another track's split on this one.
 */
export function resolvedTrackFromApi(body: unknown, expectedId: string): ResolvedDownloadTrack | null {
  const root = obj(body);
  if (!root || root.success !== true) return null;
  const data = obj(root.data);
  if (!data || data.id !== expectedId) return null;
  const feed = obj(data.Feed);
  return {
    id: expectedId,
    artist: str(data.artist),
    v4vValue: obj(data.v4vValue),
    v4vRecipient: str(data.v4vRecipient),
    feedId: str(data.feedId) ?? str(feed?.id),
    feedTitle: str(feed?.title),
    feedArtist: str(feed?.artist),
    feedUrl: str(data.feedUrl),
    feedGuid: str(data.feedGuid) ?? str(feed?.guid),
    persons: list(data.persons),
    feedPersons: list(feed?.persons),
  };
}

/**
 * Looks up each id once, `concurrency` at a time; an id that fails, times out or answers for
 * another row is left out. Once `signal` aborts, nothing more is asked and nothing is returned.
 */
export async function resolveDownloadTracks(
  ids: readonly string[],
  fetchJson: (url: string, signal: AbortSignal) => Promise<unknown>,
  opts: { concurrency?: number; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<Map<string, ResolvedDownloadTrack>> {
  const { concurrency = 4, timeoutMs = 8000, signal } = opts;
  const queue = [...new Set(ids.filter(Boolean))];
  const found = new Map<string, ResolvedDownloadTrack>();

  const worker = async () => {
    for (let id = queue.shift(); id !== undefined && !signal?.aborted; id = queue.shift()) {
      const stop = new AbortController();
      const onAbort = () => stop.abort();
      signal?.addEventListener('abort', onAbort);
      const timer = setTimeout(() => stop.abort(), timeoutMs);
      try {
        const body = await fetchJson(`/api/music-tracks/${encodeURIComponent(id)}`, stop.signal);
        const row = resolvedTrackFromApi(body, id);
        if (row) found.set(id, row);
      } catch {
        // Offline, a timeout, a 404: this track plays as the record has it.
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, worker));
  return signal?.aborted ? new Map() : found;
}

/**
 * Builds a playable album from a Downloads group, so in-group next/prev works. Each track plays its
 * cached key; `resolved` (by track id) adds what the records do not hold. With an empty map (Offline
 * mode, no network) the album is the records' own, as before, with the track ids added.
 *
 * Album-wide feed fields (feed id, URL, guid, people) are set only when every looked-up track names
 * the same feed and the group is one album. "Individual tracks" mixes feeds, and an album-wide feed
 * there would name the wrong feed on every other track's boost (docs/boost-notes.md, #259 to #264);
 * each of those tracks carries its own feed's people instead.
 */
export function downloadGroupToAlbum(
  group: DownloadGroup,
  resolved: ReadonlyMap<string, ResolvedDownloadTrack>
): RSSAlbum {
  const rows = group.records.map((r) => (r.trackId ? resolved.get(r.trackId) : undefined));
  const feedIds = new Set(rows.filter(Boolean).map((r) => r!.feedId));
  const shared =
    group.kind === 'album' && feedIds.size === 1 && !feedIds.has(undefined) ? rows.find(Boolean) : undefined;

  const tracks = group.records.map((rec, i) => {
    const row = rows[i];
    const persons = shared ? row?.persons : [...(row?.persons ?? []), ...(row?.feedPersons ?? [])];
    return {
      title: rec.title,
      url: rec.key,
      artist: row?.artist || rec.artist,
      guid: rec.trackGuid,
      id: rec.trackId,
      duration: rec.durationSecs != null ? String(rec.durationSecs) : '0',
      ...(row && {
        v4vValue: row.v4vValue,
        v4vRecipient: row.v4vRecipient,
        feedTitle: row.feedTitle,
        ...(persons && persons.length > 0 && { persons }),
      }),
    };
  });

  const firstArtist = tracks.find((t) => t.artist)?.artist;
  return {
    title: group.title,
    artist: shared?.feedArtist || firstArtist || 'Unknown Artist',
    description: '',
    coverArt: group.coverArt || null,
    releaseDate: new Date(0).toISOString(),
    tracks,
    ...(shared && {
      id: shared.feedId,
      feedId: shared.feedId,
      feedUrl: shared.feedUrl,
      feedGuid: shared.feedGuid,
      ...(shared.feedPersons && shared.feedPersons.length > 0 && { persons: shared.feedPersons }),
    }),
  } as unknown as RSSAlbum;
}
