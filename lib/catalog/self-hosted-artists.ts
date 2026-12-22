import { paidSplit } from '../lightning/fee-recipients';
import { artistKey, titleKey, valueRecipients, type AlbumCopy } from './copy-keys';

/**
 * The artists whose copy on another host may take the place of their Wavlake copy, and where that
 * copy stands. A person checks an artist before the entry is made.
 *
 * It is a list, as `PUBLISHER_HANDOVERS` is one: a name and a title do not prove who published a
 * feed. A pair that is not covered here changes nothing: both copies are shown, and the server log
 * names them (`[superseded-copies]`).
 *
 * The 13 artists of 2026-12-21 are the ones that had both copies in the catalog on the day the
 * rule was made. For each of them the song lengths and the sound of at least one song were compared
 * (the same recording on both hosts), and the address or the account on the new host pays this
 * artist only; Haleen's also pays the band Damn Your Idols. #380 has the table. To add an artist,
 * check the same things first.
 */
export interface SelfHostedArtist {
  /** As the feed writes it; case and outer spaces do not matter. */
  artist: string;
  /** The start of the feed's URL, with the slash at the end: the artist's own host, or their folder. */
  from: string;
  /**
   * Needed on a shared host (Fountain): the location does not name the artist there, and the
   * addresses do. The artist's own address first, then any other one that the artist pays. A copy
   * that pays an address outside this list, in any share, or the artist half or less, is not
   * confirmed.
   */
  pays?: readonly string[];
}

const FOUNTAIN = 'https://feeds.fountain.fm/';
/** Fountain's own share, which it adds to every block. */
const FOUNTAIN_FEE = 'boostbot@fountain.fm';

export const SELF_HOSTED_ARTISTS: readonly SelfHostedArtist[] = [
  { artist: 'Angels Junk', from: 'https://angelsjunkmusic.com/' },
  { artist: 'Anxious Observers', from: 'https://hoverstone.com/PC2/' },
  { artist: 'Ben Kai', from: FOUNTAIN, pays: ['lorenzodemedici@fountain.fm', FOUNTAIN_FEE] },
  { artist: 'Haleen', from: FOUNTAIN, pays: ['haleen@fountain.fm', FOUNTAIN_FEE] },
  { artist: 'Let Em Riot', from: 'https://s3.us-east-1.amazonaws.com/rss.letemriot.com/' },
  { artist: 'Longy', from: 'https://headstarts.uk/msp/longy/' },
  { artist: 'Lucas Maddy', from: FOUNTAIN, pays: ['user18659677@fountain.fm', FOUNTAIN_FEE] },
  { artist: 'Perceptronik', from: FOUNTAIN, pays: ['user69955399@fountain.fm', FOUNTAIN_FEE] },
  { artist: 'Prosperous Soul', from: FOUNTAIN, pays: ['prosperous7soul@fountain.fm', 'phantompower@strike.me', FOUNTAIN_FEE] },
  { artist: 'Rampage Boys', from: FOUNTAIN, pays: ['rampageboys@fountain.fm', FOUNTAIN_FEE] },
  { artist: "Rock'n'Roll Breakheart", from: 'https://rocknrollbreakheart.com/' },
  { artist: "Rock'n'Roll Submarines", from: 'https://rocknrollbreakheart.com/' },
  { artist: 'Steered', from: FOUNTAIN, pays: ['user60552216@fountain.fm', FOUNTAIN_FEE] },
];

/** Is there an entry for this artist? Then a change to one of their feeds can change which copy the lists show. */
export function isListedArtist(row: { artist?: string | null; title: string }): boolean {
  const key = artistKey({ artist: row.artist ?? null, title: row.title });
  return SELF_HOSTED_ARTISTS.some(({ artist }) => titleKey(artist) === key);
}

/** Is every row of the block paid to a confirmed Lightning Address, and more than half to the artist? */
function paysOnly(block: ReturnType<typeof valueRecipients>, confirmed: readonly string[]): boolean {
  let total = 0;
  let toArtist = 0;
  for (const row of block) {
    const address = row.address.trim().toLowerCase();
    if (row.type !== 'lnaddress' || !confirmed.includes(address)) return false;
    const split = paidSplit(row.split);
    total += split;
    if (address === confirmed[0]) toArtist += split;
  }
  return toArtist * 2 > total;
}

/** Is this copy one that a confirmed artist publishes at the confirmed place? */
export function isConfirmedCopy(
  row: Pick<AlbumCopy, 'artist' | 'title' | 'originalUrl' | 'v4vRecipient' | 'v4vValue' | 'songs'>,
  artists: readonly SelfHostedArtist[] = SELF_HOSTED_ARTISTS
): boolean {
  if (!URL.canParse(row.originalUrl)) return false;
  const { href: url, pathname } = new URL(row.originalUrl); // `..` and an upper-case host are resolved here.
  if (/%(?:2f|5c)/i.test(pathname)) return false; // An encoded slash is not.
  const key = artistKey(row);
  return artists.some(({ artist, from, pays }) => {
    if (titleKey(artist) !== key || !url.startsWith(from)) return false;
    if (!pays) return true;
    // A time split pays the feed that it names, and this check does not read that feed.
    if (row.songs.some((song) => Array.isArray(song.valueTimeSplits) && song.valueTimeSplits.length > 0)) return false;
    // Every value block in the feed: a boost can pay a song's own block.
    const blocks = [row, ...row.songs].map(valueRecipients).filter((block) => block.length > 0);
    return blocks.length > 0 && blocks.every((block) => paysOnly(block, pays));
  });
}
