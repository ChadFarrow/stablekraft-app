import type { RSSAlbum } from '../rss-parser/types';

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

export const songArtist = (song: SongRow): string => song.artist || song.Feed?.artist || 'Unknown Artist';

/**
 * One song as an album of its own, for `playAlbum`: /library and /music-tracks list songs, not albums.
 *
 * Both pages gave the player only the address of the file, so the player bar, Now Playing, the lock
 * screen and the Boost sheet said "Track" by "Unknown Artist".
 *
 * Names, pictures and the link to the album only. With no track id and no value block, a boost from
 * here pays nobody, as before.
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
