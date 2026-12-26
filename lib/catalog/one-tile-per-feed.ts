import { isWavlakeFeedUrl } from '../feeds/reparse-plan';
import { titleKey, wavlakeAlbumId } from './copy-keys';
import type { SupersededCopies } from './self-hosted-first';

/** What the grid compares; `feedToAlbum` (./album-shape.ts) makes it. */
interface GridAlbum {
  id: string;
  title: string;
  artist: string;
  feedUrl?: string | null;
  /** The number of songs that can be played, or 0. */
  trackCount: number;
}

/** One feed under two spellings of its address has one key. The query counts: `?id=2` is another feed. */
function feedKey(album: GridAlbum): string {
  const url = album.feedUrl || '';
  const wavlakeId = wavlakeAlbumId(url);
  if (wavlakeId) return wavlakeId;
  if (!URL.canParse(url)) return album.id;
  const { host, pathname, search } = new URL(url); // A space and `%20` are the same after this.
  // One last slash, as `normalizeUrl` does it: a pattern such as `/\/+$/` is slow on an address with many slashes.
  const path = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return host.replace(/^www\./, '') + path + search;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

/** The first of the albums with the most songs. */
const longest = <T extends GridAlbum>(albums: readonly T[]): T =>
  albums.reduce((best, album) => (album.trackCount > best.trackCount ? album : best));

function tilesOf<T extends GridAlbum>(copies: readonly T[], chosen: ReadonlySet<string>): T[] {
  if (copies.length === 1) return [copies[0]];
  const chosenCopies = copies.filter((album) => chosen.has(album.id));
  if (chosenCopies.length > 0) return [longest(chosenCopies)];
  const withSongs = copies.filter((album) => album.trackCount > 0);
  if (withSongs.length === 0) return [copies[0]];
  return groupBy(withSongs, feedKey).map(longest);
}

/**
 * The home grid, for copies with the same title and artist on the same side (Wavlake, or the other
 * hosts). Across the two sides only the shared rule decides (./self-hosted-first.ts).
 *
 * 1. The copy that the shared rule chose is the only tile of its side.
 * 2. A copy without songs gives way to one that has songs.
 * 3. Two rows of one feed are one tile: the row with more songs.
 * 4. Two feeds that both have songs are two tiles. A name, a title and a number of songs do not prove
 *    that they are one album, and often they are not: on 2026-12-22 the single "Willow" was missing
 *    from the grid, because an EP "Willow" has three other songs.
 */
export function oneTilePerFeed<T extends GridAlbum>(albums: readonly T[], superseded: SupersededCopies): T[] {
  const chosen = new Set(superseded.values());
  const copies = groupBy(albums, (album) =>
    JSON.stringify([isWavlakeFeedUrl(album.feedUrl || ''), titleKey(album.title), titleKey(album.artist)]));
  const kept = new Set(copies.flatMap((group) => tilesOf(group, chosen)));
  return albums.filter((album) => kept.has(album));
}
