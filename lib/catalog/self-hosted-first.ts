import { isBlacklistedFeedId, isBlacklistedFeedUrl, isHenrikFlymanWavlakeMirror } from '../feed-exclusions';
import { isWavlakeFeedUrl } from '../feeds/reparse-plan';
import { payableRecipients } from '../lightning/fee-recipients';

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
 * The other host's copy takes the place only when it is usable: at least one song with audio, a
 * value block that can be paid, and not fewer songs than the Wavlake copy. Otherwise the Wavlake
 * copy stays the shown one, and the unfinished copy waits out of the lists until it is ready.
 *
 * Hidden means "not in a list". A direct link, a favorite, a playlist, a boost and a Nostr
 * reference to the hidden copy work as before, with that copy's own value block: nothing here
 * writes a row, and no copy ever gets the splits of the other one.
 *
 * Pure: the rows come from `getSupersededCopies` (./superseded-copies.ts), which caches the answer.
 */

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
  v4vRecipient?: string | null;
  v4vValue?: unknown;
  songs: CopySong[];
}

/** Hidden copy's Feed.id -> the Feed.id of the copy that is shown in its place. */
export type SupersededCopies = ReadonlyMap<string, string>;

/** The grid's own key, unchanged: a row without an artist counts under its title (`feedToAlbum`). */
export function artistKey(row: { artist: string | null; title: string }): string {
  return (row.artist || row.title || '').toLowerCase().trim();
}

export function titleKey(title: string): string {
  return (title || '').toLowerCase().trim();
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

function canBePaid(item: { v4vRecipient?: string | null; v4vValue?: unknown }): boolean {
  if (item.v4vRecipient) return true;
  let value = item.v4vValue as any;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  const rows = value?.recipients || value?.destinations;
  return Array.isArray(rows) && payableRecipients(rows as { address?: string }[]).some((r) => Boolean(r.address));
}

interface Copy {
  id: string;
  songCount: number;
  songKeys: Set<string>;
  usable: boolean;
  title: string;
  looseTitle: string;
}

function toCopy(row: AlbumCopy): Copy {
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
    songCount: list.length,
    songKeys: new Set(list.map(songKey).filter(Boolean)),
    usable: list.length > 0 && (canBePaid(row) || list.every(canBePaid)),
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

/** Every hidden copy among `rows`, with the copy that is shown in its place. */
export function supersededCopies(rows: readonly AlbumCopy[]): SupersededCopies {
  const hidden = new Map<string, string>();
  const byArtist = new Map<string, { wavlake: Copy[]; other: Copy[] }>();
  for (const row of rows) {
    const key = artistKey(row);
    if (!key || !titleKey(row.title)) continue;
    // A feed that no list shows cannot take the place of one that is shown.
    if (isBlacklistedFeedId(row.id) || isBlacklistedFeedUrl(row.originalUrl)) continue;
    // Henrik Flyman's Wavlake mirrors are out of every list already (lib/feed-exclusions.ts).
    if (isHenrikFlymanWavlakeMirror({ artist: row.artist, feedUrl: row.originalUrl })) continue;
    const artist = byArtist.get(key) ?? { wavlake: [], other: [] };
    (isWavlakeFeedUrl(row.originalUrl) ? artist.wavlake : artist.other).push(toCopy(row));
    byArtist.set(key, artist);
  }

  for (const { wavlake, other } of byArtist.values()) {
    if (wavlake.length === 0 || other.length === 0) continue;

    for (const title of new Set(wavlake.map((w) => w.title))) {
      const onWavlake = wavlake.filter((w) => w.title === title).sort(mostSongsFirst);
      const elsewhere = other.filter((s) => s.title === title);
      if (elsewhere.length === 0) continue;
      const longest = onWavlake[0];
      const shown = elsewhere.filter((s) => s.usable && s.songCount >= longest.songCount).sort(mostSongsFirst)[0];
      if (shown) for (const w of onWavlake) hidden.set(w.id, shown.id);
      else if (longest.songCount > 0) for (const s of elsewhere) hidden.set(s.id, longest.id);
    }

    const shownIds = new Set(hidden.values());
    for (const w of wavlake) {
      if (!w.looseTitle || hidden.has(w.id) || shownIds.has(w.id)) continue;
      const alike = other
        .filter((s) => !hidden.has(s.id) && s.looseTitle === w.looseTitle && sameSongs(w, s))
        .sort(mostSongsFirst);
      const shown = alike.find((s) => s.usable);
      if (shown) hidden.set(w.id, shown.id);
      else for (const s of alike) hidden.set(s.id, w.id);
    }
  }
  return hidden;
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
