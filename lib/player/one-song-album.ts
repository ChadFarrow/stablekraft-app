import type { RSSAlbum, RSSTrack } from '../rss-parser/types';

/** What this reads of a track row from the API. The feed is `Feed`, as Prisma names it. */
export interface SongRow {
  title: string;
  artist?: string | null;
  album?: string | null;
  audioUrl: string;
  image?: string | null;
  startTime?: number | null;
  endTime?: number | null;
  Feed?: { id: string; title?: string | null; artist?: string | null; image?: string | null } | null;
}

/** A row of /api/tracks, with what a boost needs. */
export interface PayableSongRow extends SongRow {
  id: string;
  guid?: string | null;
  v4vValue?: unknown;
  v4vRecipient?: string | null;
  valueTimeSplits?: unknown;
  chapters?: unknown;
  chaptersUrl?: string | null;
  persons?: unknown;
  mediaType?: string | null;
  alternateEnclosures?: unknown;
  Feed?: (NonNullable<SongRow['Feed']> & {
    guid?: string | null;
    originalUrl?: string | null;
    v4vValue?: unknown;
    v4vRecipient?: string | null;
    persons?: unknown;
  }) | null;
}

export const songArtist = (song: SongRow): string => song.artist || song.Feed?.artist || 'Unknown Artist';

/**
 * One song as an album of its own, for `playAlbum`: /library and /music-tracks list songs, not albums.
 *
 * Both pages gave the player only the address of the file, so the player bar, Now Playing, the lock
 * screen and the Boost sheet said "Track" by "Unknown Artist".
 *
 * Names, pictures and the link to the album only. With no track id and no value block, a boost of
 * this pays nobody. /music-tracks uses it as it is; /library uses `payableSongAlbum`.
 */
export function oneSongAlbum(song: SongRow): RSSAlbum {
  const artist = songArtist(song);
  const image = song.image || song.Feed?.image || undefined;
  return {
    title: song.Feed?.title || song.album || song.title,
    artist: song.Feed?.artist || artist,
    description: '',
    coverArt: song.Feed?.image || image || null,
    releaseDate: new Date(0).toISOString(),
    feedId: song.Feed?.id,
    tracks: [{
      title: song.title,
      artist,
      image,
      url: song.audioUrl,
      startTime: song.startTime ?? undefined,
      endTime: song.endTime ?? undefined,
      duration: '0', // the file tells it
    }],
  };
}

/** A value block as the album page reads it (`/api/albums/[slug]`): some rows hold it as JSON text. */
function valueBlock(stored: unknown): Record<string, unknown> | undefined {
  let value = stored;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The same song with everything that decides who is paid, so that a boost and an auto boost from
 * /library pay as they do from the song's album page.
 *
 * - The song keeps its own split and the album that of its feed, each in its own place. The player
 *   takes the song's, else the album's. It also needs the album's when the song has one: the show's
 *   share of a time split comes from there.
 * - `id` is the id of the SONG. The player tells one song from the next by the album's id and the
 *   index, and the index is always 0 here (`trackKey` in AudioContext, `albumSessionKey`). With the
 *   feed's id, or none, a change from one episode to another paid the part that was left.
 */
export function payableSongAlbum(song: PayableSongRow): RSSAlbum {
  const album = oneSongAlbum(song);
  const list = (value: unknown) => (Array.isArray(value) && value.length > 0 ? value : undefined);
  const track = {
    ...album.tracks[0],
    id: song.id,
    guid: song.guid ?? undefined,
    v4vValue: valueBlock(song.v4vValue),
    v4vRecipient: song.v4vRecipient ?? undefined,
    valueTimeSplits: list(song.valueTimeSplits),
    chapters: list(song.chapters),
    chaptersUrl: song.chaptersUrl ?? undefined,
    persons: list(song.persons),
    mediaType: song.mediaType ?? undefined,
    alternateEnclosures: list(song.alternateEnclosures),
  } as RSSTrack;
  return {
    ...album,
    id: song.id,
    feedGuid: song.Feed?.guid ?? undefined,
    feedUrl: song.Feed?.originalUrl ?? undefined,
    v4vValue: valueBlock(song.Feed?.v4vValue),
    v4vRecipient: song.Feed?.v4vRecipient ?? undefined,
    persons: list(song.Feed?.persons),
    tracks: [track],
  } as RSSAlbum;
}
