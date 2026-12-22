import { isBlacklistedFeedId, isBlacklistedFeedUrl, isHenrikFlymanWavlakeMirror } from '../feed-exclusions';
import { isWavlakeFeedUrl } from '../feeds/reparse-plan';
import { artistKey, canBePaid, looseTitleKey, titleKey, type AlbumCopy, type CopySong } from './copy-keys';
import { isConfirmedCopy, SELF_HOSTED_ARTISTS, type SelfHostedArtist } from './self-hosted-artists';

export type { AlbumCopy, CopySong };

/**
 * One album, two copies: which one do the lists show?
 *
 * Chad, 2026-12-21: when an artist has the same album on Wavlake and on another host, the site
 * shows the copy on the other host. This is the ONE rule for it. `/api/albums-fast` had a rule of
 * its own since 2026-01 (more tracks first, then the host that is not Wavlake), and the artist
 * page, search and "New" had none, so nine of Longy's albums stood there twice.
 *
 * Same album = the same artist and the same title, compared as the grid always did (case and
 * outer spaces do not matter). A title that is equal only without "(Single)", "EP" and punctuation
 * counts too, but only for two copies with the same number of songs and at least half of the song
 * titles in common: the single "X" of an album "X" is a release of its own.
 *
 * A name and a title do not prove who published a feed. So the other host's copy counts only when
 * it is confirmed: the artist and the place of the feed are on the list in
 * ./self-hosted-artists.ts. A pair that is not confirmed hides nothing, in either direction, and is
 * reported.
 *
 * The confirmed copy takes the place only when it is usable: at least one song with audio, a value
 * block that can be paid (not only closed nodes), and not fewer songs than the Wavlake copy. If not, an
 * OLDER Wavlake copy stays the shown one, and the unfinished copy waits out of the lists until it is
 * ready. A Wavlake copy that came later (`Feed.createdAt`), or at the same moment, hides nothing: then
 * both copies are shown.
 *
 * Hidden means "not in a list". A direct link, a favorite, a playlist, a boost and a Nostr
 * reference to the hidden copy work as before, with that copy's own value block: nothing here
 * writes a row, and no copy ever gets the splits of the other one.
 *
 * Pure: the rows come from `getSupersededCopies` (./superseded-copies.ts), which caches the answer.
 */

/** Hidden copy's Feed.id -> the Feed.id of the copy that is shown in its place. */
export type SupersededCopies = ReadonlyMap<string, string>;

export interface CopyAnswer {
  hidden: SupersededCopies;
  /** [Wavlake copy, other copy] that look like one album, with nobody who confirmed it. Both are shown. */
  unconfirmed: Array<[string, string]>;
}

interface Copy {
  id: string;
  createdAt: Date;
  songCount: number;
  songKeys: Set<string>;
  usable: boolean;
  confirmed: boolean;
  title: string;
  looseTitle: string;
}

function toCopy(row: AlbumCopy, artists: readonly SelfHostedArtist[]): Copy {
  const songs = new Map<string, CopySong>();
  for (const song of row.songs) {
    // The catalog holds duplicate Track rows; the grid drops them by the same pair.
    if (song.audioUrl) songs.set(JSON.stringify([song.audioUrl, song.title]), song);
  }
  const list = [...songs.values()];
  const looseTitle = looseTitleKey(row.title);
  // On a live album one copy can write "Sala (Live)" and the other "Sala": the album title says it already.
  const isLive = /\blive\b/.test(looseTitle);
  const songKey = (song: CopySong) => {
    const key = looseTitleKey(song.title || '');
    return isLive ? key.replace(/\s*\blive\b/g, '').trim() : key;
  };
  return {
    id: row.id,
    createdAt: row.createdAt,
    songCount: list.length,
    songKeys: new Set(list.map(songKey).filter(Boolean)),
    usable: list.length > 0 && (canBePaid(row) || list.every(canBePaid)),
    confirmed: isConfirmedCopy(row, artists),
    title: titleKey(row.title),
    looseTitle,
  };
}

/** Most songs first; the id breaks a tie, so the answer never depends on the order of the rows. */
const mostSongsFirst = (a: Copy, b: Copy) => b.songCount - a.songCount || a.id.localeCompare(b.id);

function sameSongs(a: Copy, b: Copy): boolean {
  if (a.songCount === 0 || a.songCount !== b.songCount) return false;
  const shared = [...a.songKeys].filter((key) => b.songKeys.has(key)).length;
  return shared * 2 >= a.songKeys.size && shared > 0;
}

const sameAlbum = (a: Copy, b: Copy) =>
  a.title === b.title || (a.looseTitle !== '' && a.looseTitle === b.looseTitle && sameSongs(a, b));

/** Every hidden copy among `rows`, with the copy that is shown in its place. */
export function supersededCopies(
  rows: readonly AlbumCopy[],
  artists: readonly SelfHostedArtist[] = SELF_HOSTED_ARTISTS
): CopyAnswer {
  const hidden = new Map<string, string>();
  const unconfirmed: Array<[string, string]> = [];
  const byArtist = new Map<string, { wavlake: Copy[]; other: Copy[] }>();
  for (const row of rows) {
    const key = artistKey(row);
    if (!key || !titleKey(row.title)) continue;
    // A feed that no list shows cannot take the place of one that is shown.
    if (isBlacklistedFeedId(row.id) || isBlacklistedFeedUrl(row.originalUrl)) continue;
    // Henrik Flyman's Wavlake mirrors are out of every list already (lib/feed-exclusions.ts).
    if (isHenrikFlymanWavlakeMirror({ artist: row.artist, feedUrl: row.originalUrl })) continue;
    const group = byArtist.get(key) ?? { wavlake: [], other: [] };
    (isWavlakeFeedUrl(row.originalUrl) ? group.wavlake : group.other).push(toCopy(row, artists));
    byArtist.set(key, group);
  }

  for (const { wavlake, other } of byArtist.values()) {
    for (const w of wavlake.sort(mostSongsFirst)) {
      const copies = other.filter((s) => sameAlbum(w, s)).sort(mostSongsFirst);
      for (const s of copies) if (!s.confirmed) unconfirmed.push([w.id, s.id]);

      const confirmed = copies.filter((s) => s.confirmed);
      const shown = confirmed.find((s) => s.usable && s.songCount >= w.songCount);
      if (shown) {
        hidden.set(w.id, shown.id);
      } else if (w.songCount > 0) {
        for (const s of confirmed) {
          // Nothing confirms the Wavlake side, so only one that is older here hides a confirmed copy, usable or not.
          if (!hidden.has(s.id) && w.createdAt < s.createdAt) hidden.set(s.id, w.id);
        }
      }
    }
  }
  return { hidden, unconfirmed };
}

/**
 * The rows a list shows. A hidden copy goes only when the shown copy is in the same list, so a
 * filter that leaves the shown copy out (by type, by page) never makes the album disappear.
 */
export function visibleCopies<T extends { id: string }>(rows: readonly T[], superseded: SupersededCopies): T[] {
  const ids = new Set(rows.map((row) => row.id));
  return rows.filter((row) => {
    const shown = superseded.get(row.id);
    return shown === undefined || !ids.has(shown);
  });
}
