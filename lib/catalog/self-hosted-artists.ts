import { paidSplit } from '../lightning/fee-recipients';
import { artistKey, titleKey, valueRecipients, wavlakeAlbumId, type AlbumCopy } from './copy-keys';

/**
 * The artists whose copy on another host may take the place of their Wavlake copy, where that copy
 * stands, and which Wavlake feeds are theirs. A person checks an artist before the entry is made.
 *
 * It is a list, as `PUBLISHER_HANDOVERS` is one: a name and a title do not prove who published a
 * feed. A pair that is not covered here changes nothing: both copies are shown, and the server log
 * names them (`[superseded-copies]`).
 *
 * The 13 artists of 2026-12-21 are the ones that had both copies in the catalog on the day the
 * rule was made. For each of them the song lengths and the sound of at least one song were compared
 * (the same recording on both hosts), and the address or the account on the new host pays this
 * artist only; Haleen's also pays the band Damn Your Idols. #380 has the table. Their Wavlake feeds
 * were named on 2026-12-22, each one proven as `wavlake` below says. To add an artist, check the same
 * things first (docs/catalog-data.md has the steps).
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
  /**
   * The artist's own Wavlake albums: the id in `wavlake.com/feed/music/<id>`. Only one of these may
   * stay in the place of a confirmed copy that is not ready. Name a feed when the sound of one of its
   * songs is the same as on the confirmed copy, or when Wavlake's own list of an account with such a
   * feed (`wavlake.com/feed/artist/<id>`) names it. A feed that is not here hides nothing.
   */
  wavlake: readonly string[];
}

const FOUNTAIN = 'https://feeds.fountain.fm/';
/** Fountain's own share, which it adds to every block. */
const FOUNTAIN_FEE = 'boostbot@fountain.fm';

export const SELF_HOSTED_ARTISTS: readonly SelfHostedArtist[] = [
  {
    artist: 'Angels Junk',
    from: 'https://angelsjunkmusic.com/',
    wavlake: [
      'c68f29a4-778b-46ba-92bb-279cd444b46b', // Digital Dust
    ],
  },
  {
    artist: 'Anxious Observers',
    from: 'https://hoverstone.com/PC2/',
    wavlake: [
      'e3ad930a-b482-41f3-aa78-8f04e60398c9', // Simpletons and Charlatans
      'c425fe6f-d7e3-4994-ba6a-a922ea0b3ec1', // Wake to Thunder (Instrumental)
    ],
  },
  {
    artist: 'Ben Kai',
    from: FOUNTAIN,
    pays: ['lorenzodemedici@fountain.fm', FOUNTAIN_FEE],
    wavlake: [
      '27856ca9-57ba-4fa6-8fee-a35622f8f0ae', // disco girl
      '221c6fb3-b7ee-4180-9421-238928dbe61e', // if the world stops
      '1be67e79-abd5-43bc-ae3f-98419dfdad6c', // myself
    ],
  },
  {
    artist: 'Haleen',
    from: FOUNTAIN,
    pays: ['haleen@fountain.fm', FOUNTAIN_FEE],
    wavlake: [
      '230cb9ff-6a35-457c-bbe6-8e9ca055aa52', // A Greater Call
      '05b0f26c-cef4-4715-b510-58a5ec07c73b', // A Phoenix Rising
      'bd4a2890-189a-4262-9428-af8839a0fe82', // Aad Guray
      '5986ce56-6998-4e4d-b796-43e85bbdf54d', // Build On Stone
      '1dc2de04-75fc-4325-8812-b943218ab09f', // Celebrate
      'c1ca36d9-021e-497b-b535-ce8a47f67227', // Free Your Mind
      '69f21777-8379-4838-a765-5c74c469787e', // Free Your Mind ( Dance version )
      'a68049d4-f5e1-47c7-9eb6-c88ae0c9c190', // Goodbye
      '5a988415-23c2-4fd3-8021-f4a30bf8069f', // Healing
      '97529c23-b21b-4c55-80e0-f2b603c18c02', // Om Ganesha
      'fb074b58-457d-419c-8ef3-2c8477e25514', // OM Namah Shivaya
      '5acd496d-0ea8-44a3-a039-4d6a6bab3840', // OM Vighnanashaya Namah
      '6e5b2598-7805-45de-9fd4-6d468494d802', // Pour The Water
      '02b45fbe-18cd-45c4-a0dd-533c64cd4346', // See the World in another Light
      'd08fd0e0-ec86-4d75-bc1d-39dff737fdf9', // Shanti
      'fe50ef76-7680-45d6-9ef9-84834dd51edf', // Stories of the Mind
      '670399b9-aa29-4d87-899f-14221cf1a198', // The Beauty Of Change
      '5bacb400-f2eb-4902-8d33-f6400f22355f', // The God You Are
      '1b6da782-cc94-4535-9bb1-73713791b8fb', // The Silence
      '6074470c-a943-4303-9e32-f84be87b3ebd', // Unify
      '7d747ea9-bdaa-42f2-bfe5-837c2437e19d', // Universe
      '4242f221-3564-40f0-a802-5a1f6d8049cf', // We Rise Again
      '63427d44-1bc9-4dc6-ad69-7e4264fbd071', // Whispers
      '1e88bae1-1ec7-485f-b281-96a58ad962d0', // Who You Decide To Be
      'e69026fb-9b31-49e3-8c0d-d1433b60afdb', // With Open Arms
    ],
  },
  {
    artist: 'Let Em Riot',
    from: 'https://s3.us-east-1.amazonaws.com/rss.letemriot.com/',
    wavlake: [
      '145cdef4-8b54-4f54-b981-6aa4ad2cb0ff', // Vertical EP
    ],
  },
  {
    artist: 'Longy',
    from: 'https://headstarts.uk/msp/longy/',
    wavlake: [
      '071f543d-b247-4fc0-8f3a-7b97cab929ca', // Akecheta
      '48b92046-270d-4316-a98e-828fe9cc3729', // Back From The Abyss (Single)
      '4403575a-c0b8-48df-8738-285ee6c826d7', // Bringing it all back home to you now
      '42e3308e-98d4-4525-8b03-9ac20c51813c', // Don't Get Me Started (single)
      'fd1a85a5-d484-4c12-9286-5015b69df7a8', // I'm Still Here
      'ac9d7848-0cd0-4f3e-bc51-37d76ecc79cf', // iMerica
      '2c031ef7-5017-42f6-8326-6db81f321a5b', // iMerica (Single)
      '10b82d0f-f893-49c1-b1e2-55e97fe32465', // Katherines Wheel
      'dc1f7d1b-bcfb-4e46-b457-20da823d6f37', // Live at the 606 club
      '50440fe9-1e7b-433c-91ed-764d7d89b4a2', // Love Schizophrenia (Single)
      '36639728-9454-40d9-8354-c91bc9939f1e', // No one goes cold on my watch
      '139015e5-9123-48bd-9b5b-0a085915d8ac', // Potential
      'f111327c-4c10-470a-99eb-2ae66c2c7637', // Promise to my people
      '2cf957e6-38d4-495e-aa32-12fbc19a6f2f', // Tape Up
      'fa16edd9-d3d2-4c6f-a6e1-c9d43307a0bf', // The Underclass (Single)
      'fd10d3f2-a1f3-455c-984d-0d9e3160bae0', // Trust in Life (Single)
      'e6ef7a86-b66e-490b-b564-4fa703562f24', // Who's your boss
      '5eb422be-ee7f-4a8b-8b3c-f4e0cfd4f1b3', // You've Got Yourself (Live)
    ],
  },
  {
    artist: 'Lucas Maddy',
    from: FOUNTAIN,
    pays: ['user18659677@fountain.fm', FOUNTAIN_FEE],
    wavlake: [
      '2210dfe5-29d9-4e3a-b835-1ae810b9c428', // Battlefield
      'e61e8ca0-893c-4c90-b18d-e4d6d9b90dc8', // Reasons You Know
    ],
  },
  {
    artist: 'Perceptronik',
    from: FOUNTAIN,
    pays: ['user69955399@fountain.fm', FOUNTAIN_FEE],
    wavlake: [
      '99fbcf07-0ad4-4a6b-bd4d-c4e50b71bbc3', // Pimped to the Grave
    ],
  },
  {
    artist: 'Prosperous Soul',
    from: FOUNTAIN,
    pays: ['prosperous7soul@fountain.fm', 'phantompower@strike.me', FOUNTAIN_FEE],
    wavlake: [
      '56d195c4-4e27-400c-9702-5ff74f74c34a', // Cheap Deception
      '59ca03a7-1f46-4a6b-83a1-fbe860117570', // Keep Searching
      '483e61f7-601d-4a69-be2d-4d173e3eb399', // Psychodrama
      '7d111912-d03e-4d72-b688-8f4c3f8b86ba', // Saint Petersburg Dream
      '13693cda-7558-41d3-a506-5d2735d31eb5', // Sedative
      '69c48b40-a624-41c0-90db-a9777c0ea9c0', // Self Under Siege
      '32308611-ed61-4418-95bd-68ef0c2eb806', // Underground
    ],
  },
  {
    artist: 'Rampage Boys',
    from: FOUNTAIN,
    pays: ['rampageboys@fountain.fm', FOUNTAIN_FEE],
    wavlake: [
      'a2d56eb8-4884-46b9-9a4c-5c0044dd8d8f', // Rust and Rain
      '524f328c-b425-465d-9b7a-3b5ec5a3fb3f', // Shatterproof
    ],
  },
  {
    artist: "Rock'n'Roll Breakheart",
    from: 'https://rocknrollbreakheart.com/',
    wavlake: [
      '1d47da31-37d0-4655-b8f8-09e868e69c21', // 2 Crystal Balls
      'ae607f8e-c03c-4005-a77b-d4463a4d411f', // Rock'n'Roll Breakheart
    ],
  },
  {
    artist: "Rock'n'Roll Submarines",
    from: 'https://rocknrollbreakheart.com/',
    wavlake: [
      '2d00a17d-839b-416b-8bd9-d5edd674452b', // T2D
    ],
  },
  {
    artist: 'Steered',
    from: FOUNTAIN,
    pays: ['user60552216@fountain.fm', FOUNTAIN_FEE],
    wavlake: [
      '114f0f5c-f881-4b2f-9612-f0f21540d42a', // Come Back in My Dreams
      '7224f1d8-a315-423c-bd10-79b306640868', // Inflation
      'a10da905-0739-454b-b3eb-b3720ab77e33', // Light Years (Remix)
      'dffb6652-a3f3-40da-8794-f4db222b7342', // Love the 80s
      'c6c2b9f6-ef04-4d4d-8151-436233d22dd6', // Our Woodstock
      '58d1dada-5ac2-4e5b-bc1f-e85d6f677ed0', // Pulling Me Over
      '1adde0e7-da00-40cc-bc08-d0b325c5de8a', // Spaced
      'e3267329-5a52-4a4f-9961-10fa4090c1e3', // Tranced
    ],
  },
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

/** Is this copy one that a confirmed artist publishes at the confirmed place, or one of their named Wavlake feeds? */
export function isConfirmedCopy(
  row: Pick<AlbumCopy, 'artist' | 'title' | 'originalUrl' | 'v4vRecipient' | 'v4vValue' | 'songs'>,
  artists: readonly SelfHostedArtist[] = SELF_HOSTED_ARTISTS
): boolean {
  if (!URL.canParse(row.originalUrl)) return false;
  const { href: url, pathname } = new URL(row.originalUrl); // `..` and an upper-case host are resolved here.
  if (/%(?:2f|5c)/i.test(pathname)) return false; // An encoded slash is not.
  const key = artistKey(row);
  const wavlakeId = wavlakeAlbumId(row.originalUrl);
  return artists.some(({ artist, from, pays, wavlake }) => {
    if (titleKey(artist) !== key) return false;
    if (wavlakeId) return wavlake.includes(wavlakeId);
    if (!url.startsWith(from)) return false;
    if (!pays) return true;
    // A time split pays the feed that it names, and this check does not read that feed.
    if (row.songs.some((song) => Array.isArray(song.valueTimeSplits) && song.valueTimeSplits.length > 0)) return false;
    // Every value block in the feed: a boost can pay a song's own block.
    const blocks = [row, ...row.songs].map(valueRecipients).filter((block) => block.length > 0);
    return blocks.length > 0 && blocks.every((block) => paysOnly(block, pays));
  });
}
