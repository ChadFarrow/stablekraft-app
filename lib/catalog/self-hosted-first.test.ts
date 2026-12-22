// Run: npm run test:one -- lib/catalog/self-hosted-first.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { naddrEncode } from 'nostr-tools/nip19';
import { supersededCopies, visibleCopies, type AlbumCopy, type CopySong } from './self-hosted-first';
import { isConfirmedCopy, isListedArtist, SELF_HOSTED_ARTISTS } from './self-hosted-artists';
import { isWavlakeFeedUrl } from '../feeds/reparse-plan';

const WAVLAKE_BLOCK = { recipients: [{ address: 'artist@wavlake.com', type: 'lnaddress', split: 100 }] };
const OWN_BLOCK = { recipients: [{ address: 'artist@example.com', type: 'lnaddress', split: 100 }] };

const songs = (...titles: string[]): CopySong[] =>
  titles.map((title) => ({ title, audioUrl: `https://audio.example.com/${encodeURIComponent(title)}.mp3` }));

function copy(id: string, title: string, over: Partial<AlbumCopy> = {}): AlbumCopy {
  return {
    id,
    title,
    artist: 'Longy',
    originalUrl: `https://headstarts.uk/msp/longy/${id}.xml`,
    v4vValue: OWN_BLOCK,
    songs: songs('One', 'Two'),
    ...over,
  };
}
/** The first Wavlake feed that the list names for this artist. */
const namedFeed = (artist: string) => SELF_HOSTED_ARTISTS.find((a) => a.artist === artist)?.wavlake[0];
const wavlake = (id: string, title: string, over: Partial<AlbumCopy> = {}): AlbumCopy =>
  copy(id, title, {
    originalUrl: `https://wavlake.com/feed/music/${namedFeed(over.artist ?? 'Longy') ?? id}`, v4vValue: WAVLAKE_BLOCK, ...over,
  });
/** A Wavlake feed that no entry of the list names. */
const UNNAMED = 'https://wavlake.com/feed/music/00000000-0000-4000-8000-000000000000';

// Longy at headstarts.uk is on the confirmed list (./self-hosted-artists.ts), so these pairs count.
const pairs = (rows: AlbumCopy[]) => Object.fromEntries(supersededCopies(rows).hidden);

test('both copies: the copy on the other host is shown, in either order', () => {
  const w = wavlake('w', 'Tape Up');
  const s = copy('s', 'Tape Up');
  assert.deepEqual(pairs([w, s]), { w: 's' });
  assert.deepEqual(pairs([s, w]), { w: 's' });
});

test('every Wavlake host form is a Wavlake copy, and a look-alike host is not', () => {
  for (const url of ['https://www.wavlake.com/feed/w', 'https://feeds.wavlake.com/v1/album/naddr1x']) {
    assert.deepEqual(pairs([wavlake('w', 'Tape Up', { originalUrl: url }), copy('s', 'Tape Up')]), { w: 's' });
  }
  assert.deepEqual(
    pairs([copy('a', 'Tape Up', { originalUrl: 'https://wavlake.com.example.net/a.xml' }), copy('b', 'Tape Up')]),
    {}
  );
});

test('only one copy: nothing is hidden', () => {
  assert.deepEqual(pairs([wavlake('w', 'Potential')]), {});
  assert.deepEqual(pairs([copy('s', 'Healing Hands')]), {});
  assert.deepEqual(pairs([wavlake('w', 'Potential'), copy('s', 'Healing Hands')]), {});
});

test('two copies on one host are not this rule', () => {
  assert.deepEqual(pairs([wavlake('w1', 'Tape Up'), wavlake('w2', 'Tape Up')]), {});
  assert.deepEqual(pairs([copy('s1', 'Tape Up'), copy('s2', 'Tape Up')]), {});
});

test('fewer songs on the new copy: the Wavlake copy stays the shown one', () => {
  const rows = [wavlake('w', 'Tape Up', { songs: songs('One', 'Two', 'Three') }), copy('s', 'Tape Up')];
  assert.deepEqual(pairs(rows), { s: 'w' });
});

test('a song without audio, and a second row of the same song, do not count', () => {
  const noAudio = [...songs('One'), { title: 'Two', audioUrl: '' }];
  assert.deepEqual(pairs([wavlake('w', 'Tape Up'), copy('s', 'Tape Up', { songs: noAudio })]), { s: 'w' });
  const twice = [...songs('One'), ...songs('One')];
  assert.deepEqual(pairs([wavlake('w', 'Tape Up'), copy('s', 'Tape Up', { songs: twice })]), { s: 'w' });
});

test('no songs on the new copy: Wavlake is shown, also when the Wavlake copy is empty', () => {
  assert.deepEqual(pairs([wavlake('w', 'Tape Up'), copy('s', 'Tape Up', { songs: [] })]), { s: 'w' });
  assert.deepEqual(pairs([wavlake('w', 'Tape Up', { songs: [] }), copy('s', 'Tape Up', { songs: [] })]), {});
});

test('an empty Wavlake copy gives way to a usable new copy', () => {
  assert.deepEqual(pairs([wavlake('w', 'Katherines Wheel', { songs: [] }), copy('s', 'Katherines Wheel')]), { w: 's' });
});

test('no value block that can be paid: the Wavlake copy stays the shown one', () => {
  const none = [null, {}, { recipients: [] }, { recipients: [{ name: 'x', split: 100 }] }];
  for (const v4vValue of none) {
    assert.deepEqual(pairs([wavlake('w', 'Tape Up'), copy('s', 'Tape Up', { v4vValue })]), { s: 'w' }, JSON.stringify(v4vValue));
  }
});

test('a value block on every song counts, and one song without it does not', () => {
  const paid = songs('One', 'Two').map((s) => ({ ...s, v4vValue: OWN_BLOCK }));
  assert.deepEqual(pairs([wavlake('w', 'Tape Up'), copy('s', 'Tape Up', { v4vValue: null, songs: paid })]), { w: 's' });
  const half = [{ ...paid[0] }, { ...paid[1], v4vValue: null }];
  assert.deepEqual(pairs([wavlake('w', 'Tape Up'), copy('s', 'Tape Up', { v4vValue: null, songs: half })]), { s: 'w' });
});

test('a value block stored as a JSON string, and a plain recipient, can be paid', () => {
  const w = wavlake('w', 'Tape Up');
  assert.deepEqual(pairs([w, copy('s', 'Tape Up', { v4vValue: JSON.stringify(OWN_BLOCK) })]), { w: 's' });
  assert.deepEqual(pairs([w, copy('s', 'Tape Up', { v4vValue: null, v4vRecipient: 'artist@example.com' })]), { w: 's' });
});

test('title and artist compare as the grid always did: case and outer spaces do not matter', () => {
  assert.deepEqual(pairs([wavlake('w', ' tape UP ', { artist: 'LONGY ' }), copy('s', 'Tape Up')]), { w: 's' });
});

test('another artist with the same title is another album', () => {
  assert.deepEqual(pairs([wavlake('w', 'Singles', { artist: 'Horseheads' }), copy('s', 'Singles', { artist: 'Frankie Peroni' })]), {});
});

test('a row without an artist name uses its title, as the grid does', () => {
  assert.deepEqual(pairs([wavlake('w', 'Tape Up', { artist: null }), copy('s', 'Tape Up')]), {});
});

test("Longy's spellings: (Single), punctuation and EP do not make another album", () => {
  const same: Array<[string, string]> = [
    ['Trust in Life (Single)', 'Trust in Life'],
    ["Who's your boss", 'Who’s Your Boss?'],
    ["You've Got Yourself (Live)", "You've Got Yourself EP Live"],
  ];
  for (const [w, s] of same) assert.deepEqual(pairs([wavlake('w', w), copy('s', s)]), { w: 's' }, w);
});

test('a loose title needs the same number of songs, and most of the same songs', () => {
  const single = wavlake('w', 'iMerica (Single)', { songs: songs('iMerica') });
  const album = copy('s', 'iMerica', { songs: songs('iMerica', 'Two', 'Three') });
  assert.deepEqual(pairs([single, album]), {}, 'the single of an album is a release of its own');
  assert.deepEqual(
    pairs([wavlake('w', 'Live (Single)', { songs: songs('A', 'B') }), copy('s', 'Live', { songs: songs('C', 'D') })]),
    {},
    'other songs: another release'
  );
  assert.deepEqual(
    pairs([
      wavlake('w', "Who's your boss", { songs: songs("Who's your boss", 'She got fever (Camden)') }),
      copy('s', "Who's Your Boss?", { songs: songs("Who's Your Boss?", "She's Got Fever") }),
    ]),
    { w: 's' }
  );
});

test('"(Live)" on the songs matters, except on an album whose own title says live', () => {
  const pair = (title: string, other: string) =>
    pairs([wavlake('w', title, { songs: songs('Sala', 'Black Hills') }), copy('s', other, { songs: songs('Sala (Live)', 'Black Hills (Live)') })]);
  assert.deepEqual(pair("You've Got Yourself (Live)", "You've Got Yourself EP Live"), { w: 's' });
  assert.deepEqual(pair("You've Got Yourself (Single)", "You've Got Yourself"), {}, 'the studio and the live recording are two releases');
});

test('a title that is only punctuation or "EP" has no loose form', () => {
  assert.deepEqual(pairs([wavlake('w', '???'), copy('s', '!!!')]), {});
  assert.deepEqual(pairs([wavlake('w', 'EP'), copy('s', 'Single')]), {});
});

test('two albums with one GUID in the new list stay two albums', () => {
  // Longy, 2026-12-21: "if your love holds a place for me" carries the GUID of "Substitute".
  const guid = '0c9a8e6d-8e8d-4790-b391-be58132feb68';
  const rows = [
    { ...copy('substitute', 'Substitute'), guid },
    { ...copy('if-your-love', 'if your love holds a place for me'), guid },
    wavlake('w', 'Substitute'),
  ];
  assert.deepEqual(pairs(rows), { w: 'substitute' });
  assert.deepEqual(visibleCopies(rows, supersededCopies(rows).hidden).map((r) => r.id), ['substitute', 'if-your-love']);
});

test("Longy's real catalog of 2026-12-21: nine copies hidden, no title twice, nothing else lost", () => {
  // The public catalog rows of that day: ids, titles, feed URLs and song titles (npm run e2e:two-copies uses them too).
  const fixture: Array<{ id: string; title: string; artist: string; url: string; songs: string[] }> =
    JSON.parse(readFileSync(join(process.cwd(), 'scripts/fixtures/longy-catalog.json'), 'utf8'));
  const rows = fixture.map(({ id, title, artist, url, songs: titles }) =>
    copy(id, title, { artist, originalUrl: url, songs: songs(...titles) }));
  const { hidden, unconfirmed } = supersededCopies(rows);
  assert.deepEqual(unconfirmed, []);
  const url = (id: string) => new URL(fixture.find((f) => f.id === id)!.url).hostname;
  assert.equal(hidden.size, 9);
  for (const [gone, shown] of hidden) {
    assert.match(url(gone), /(^|\.)wavlake\.com$/);
    assert.equal(url(shown), 'headstarts.uk');
  }
  const shown = visibleCopies(rows, hidden);
  assert.equal(shown.length, 26);
  assert.deepEqual(
    shown.filter((r) => r.originalUrl.includes('wavlake.com')).map((r) => r.title),
    [
      'Akecheta', 'Back From The Abyss (Single)', "Don't Get Me Started (single)", 'iMerica', 'iMerica (Single)',
      "I'm Still Here", 'No one goes cold on my watch', 'Potential', 'Promise to my people',
    ]
  );
});

test('more than one Wavlake copy: each is compared on its own, and one copy is shown', () => {
  const w1 = wavlake('w1', 'Tape Up', { songs: songs('One') });
  const w2 = wavlake('w2', 'Tape Up', { songs: songs('One', 'Two', 'Three') });
  const shorter = [w1, w2, copy('s', 'Tape Up')];
  assert.deepEqual(visibleCopies(shorter, supersededCopies(shorter).hidden).map((r) => r.id), ['w2']);
  assert.deepEqual(pairs([w1, w2, copy('s', 'Tape Up', { songs: songs('1', '2', '3') })]), { w1: 's', w2: 's' });
});

test('more than one new copy: the usable one with the most songs is the shown one', () => {
  const rows = [
    wavlake('w', 'Tape Up'),
    copy('unpaid', 'Tape Up', { v4vValue: null, songs: songs('1', '2', '3', '4') }),
    copy('short', 'Tape Up'),
    copy('long', 'Tape Up', { songs: songs('1', '2', '3') }),
  ];
  assert.deepEqual(pairs(rows), { w: 'long' });
});

test("Henrik Flyman stays as he is: a Wavlake mirror never replaces, hides or counts", () => {
  const mirror = wavlake('w', 'Unbreakable', { artist: 'Henrik Flyman', songs: songs('One', 'Two', 'Three') });
  const own = copy('s', 'Unbreakable', { artist: 'Henrik Flyman', originalUrl: 'https://henrikflyman.com/u.xml' });
  assert.deepEqual(pairs([mirror, own]), {});
});

test('a blacklisted feed never takes the place of a Wavlake copy', () => {
  assert.deepEqual(pairs([wavlake('w', 'Tape Up'), copy('podtards-test', 'Tape Up')]), {});
  assert.deepEqual(supersededCopies([wavlake('w', 'Tape Up'), copy('podtards-test', 'Tape Up')]).unconfirmed, []);
});

// --- who may take the place of a Wavlake copy ------------------------------------

test('a pair that nobody confirmed hides nothing, in either direction, and is reported', () => {
  const w = wavlake('w', 'Tape Up');
  const elsewhere = 'https://feeds.example.net/tape-up.xml';
  for (const over of [
    { originalUrl: elsewhere },
    { originalUrl: elsewhere, songs: w.songs },
    { originalUrl: elsewhere, songs: songs('1', '2', '3', '4') },
    { originalUrl: elsewhere, songs: songs('One') },
    { originalUrl: elsewhere, v4vValue: null },
    { originalUrl: 'https://headstarts.uk.example.net/msp/longy/tape-up.xml' },
    { originalUrl: 'https://headstarts.uk/msp/longy/../someone-else/tape-up.xml' },
    { originalUrl: 'https://headstarts.uk/msp/someone-else/tape-up.xml' },
    { originalUrl: 'https://headstarts.uk/msp/longy/..%2Fsomeone-else/tape-up.xml' },
  ]) {
    const { hidden, unconfirmed } = supersededCopies([w, copy('x', 'Tape Up', over)]);
    assert.deepEqual([...hidden], [], JSON.stringify(over));
    assert.deepEqual(unconfirmed, [['w', 'x']], JSON.stringify(over));
  }
});

test('a confirmed copy beside an unconfirmed one is the shown one', () => {
  const rows = [
    wavlake('w', 'Tape Up'),
    copy('s', 'Tape Up'),
    copy('x', 'Tape Up', { originalUrl: 'https://feeds.example.net/x.xml', songs: songs('1', '2', '3', '4') }),
  ];
  assert.deepEqual(pairs(rows), { w: 's' });
});

test('on a shared host, the copy must also pay the confirmed addresses and nobody else', () => {
  const block = (...rows: Array<[string, number]>) =>
    ({ recipients: rows.map(([address, split]) => ({ address, split, type: 'lnaddress' })) });
  const haleen = (v4vValue: unknown, over: Partial<AlbumCopy> = {}) =>
    copy('s', 'Healing', { artist: 'Haleen', originalUrl: 'https://feeds.fountain.fm/LMMk', v4vValue, ...over });
  const w = wavlake('w', 'Healing', { artist: 'Haleen' });
  const real = block(['haleen@fountain.fm', 90], ['boostbot@fountain.fm', 10]);
  assert.deepEqual(pairs([w, haleen(real)]), { w: 's' });
  assert.deepEqual(pairs([w, haleen(JSON.stringify(real))]), { w: 's' });
  assert.deepEqual(pairs([w, haleen(block(['someone@fountain.fm', 90], ['haleen@fountain.fm', 10]))]), {});
  assert.deepEqual(pairs([w, haleen(block(['haleen@fountain.fm', 90], ['someone@fountain.fm', 10]))]), {}, 'any share of someone else');
  assert.deepEqual(pairs([w, haleen(block(['haleen@fountain.fm', 100], ['someone@fountain.fm', 0]))]), {}, 'a split of 0 is paid as 100');
  assert.deepEqual(pairs([w, haleen(block(['haleen@fountain.fm', 10], ['boostbot@fountain.fm', 90]))]), {}, 'the artist has the main share');
  assert.deepEqual(pairs([w, haleen(block(['haleen@fountain.fm', 50], ['boostbot@fountain.fm', 0]))]), {}, 'counted with the split that is paid');
  assert.deepEqual(pairs([w, haleen(block(['boostbot@fountain.fm', 100]))]), {}, 'the artist is not paid');
  assert.deepEqual(pairs([w, haleen(null, { v4vRecipient: 'someone@fountain.fm' })]), {});
  const songPaysAnother = [{ ...songs('One')[0], v4vValue: block(['someone@fountain.fm', 100]) }, songs('Two')[0]];
  assert.deepEqual(pairs([w, haleen(real, { songs: songPaysAnother })]), {}, 'a song that pays someone else');
  const split = [{ startTime: 0, duration: 60, remotePercentage: 100, remoteItem: { feedGuid: 'x', itemGuid: 'y' } }];
  const withSplits = (valueTimeSplits: unknown) => [{ ...songs('One')[0], valueTimeSplits }, songs('Two')[0]];
  assert.deepEqual(pairs([w, haleen(real, { songs: withSplits(split) })]), {}, 'a time split pays another feed');
  assert.deepEqual(pairs([w, haleen(real, { songs: withSplits([]) })]), { w: 's' });
  const node = { recipients: [{ name: 'someone@fountain.fm', address: 'haleen@fountain.fm', split: 100, type: 'node' }] };
  assert.deepEqual(pairs([w, haleen(node)]), {}, 'only a Lightning Address is compared as one');
});

test('a copy that pays only closed nodes is not usable, so the Wavlake copy is the shown one', () => {
  const ALBY = '030a58b8653d32b99200a2334cfe913e51dc7d155aa0116c176657a4f1722677a3';
  const OPEN = '03394631bc4732c86241e8f5748f2c9bf901f1a287384212d65c73ebd5c0820e2a';
  const block = (...rows: Array<[string, number]>) =>
    ({ recipients: rows.map(([address, split]) => ({ address, split, type: 'node' })) });
  const w = wavlake('w', 'Simpletons and Charlatans', { artist: 'Anxious Observers', songs: songs('Impossible') });
  const own = (v4vValue: unknown) =>
    copy('s', 'Simpletons and Charlatans', {
      artist: 'Anxious Observers', originalUrl: 'https://hoverstone.com/PC2/simpletons%20and%20charlatans.xml', v4vValue,
      songs: [{ ...songs('Impossible')[0], v4vValue }],
    });
  assert.deepEqual(pairs([w, own(block([ALBY, 5], [ALBY, 95]))]), { s: 'w' });
  assert.deepEqual(pairs([w, own(block([ALBY, 5], [OPEN, 95]))]), { w: 's' }, 'one open node is enough');
  assert.deepEqual(pairs([w, own({ recipients: [{ address: 12345, split: 100, type: 'node' }] })]), { s: 'w' }, 'an address that is not text');
});

test('a Wavlake feed that is not named hides no usable copy, however many songs it has', () => {
  const unnamed = wavlake('w', 'Tape Up', { originalUrl: UNNAMED, songs: songs('1', '2', '3') });
  assert.deepEqual(pairs([unnamed, copy('s', 'Tape Up')]), {});
  const real = wavlake('real', 'Tape Up');
  assert.deepEqual(pairs([unnamed, real, copy('s', 'Tape Up')]), { real: 's' }, 'and it keeps no other copy in the list');
  assert.deepEqual(pairs([{ ...unnamed, songs: songs('One') }, copy('s', 'Tape Up')]), { w: 's' }, 'a usable copy still takes its place');
});

/** Every way in which a confirmed copy is unfinished. */
const CLOSED_NODE = '030a58b8653d32b99200a2334cfe913e51dc7d155aa0116c176657a4f1722677a3';
const UNFINISHED: Array<[string, Partial<AlbumCopy>]> = [
  ['no songs', { songs: [] }],
  ['no audio', { songs: [{ title: 'One', audioUrl: '' }, { title: 'Two', audioUrl: null }] }],
  ['no value block', { v4vValue: null }],
  ['only a closed node', { v4vValue: { recipients: [{ address: CLOSED_NODE, split: 100, type: 'node' }] } }],
];

test('an unfinished copy gives its place only to a named Wavlake feed', () => {
  for (const [why, over] of UNFINISHED) {
    const own = copy('s', 'Tape Up', over);
    const id = namedFeed('Longy');
    for (const url of [`https://wavlake.com/feed/music/${id}`, `https://www.wavlake.com/feed/${id}`, `https://wavlake.com/feed/${id}/`]) {
      assert.deepEqual(pairs([wavlake('w', 'Tape Up', { originalUrl: url }), own]), { s: 'w' }, `${why}: ${url}`);
    }
    for (const rows of [
      [wavlake('w', 'Tape Up', { originalUrl: UNNAMED }), own],
      [own, wavlake('w', 'Tape Up', { originalUrl: UNNAMED, songs: songs('One') })],
    ]) {
      const { hidden } = supersededCopies(rows);
      assert.deepEqual([...hidden], [], `${why}: a feed that nobody proved hides nothing`);
      assert.equal(visibleCopies(rows, hidden).length, 2, why);
    }
  }
});

test('a named feed is one exact address of the same artist', () => {
  const id = namedFeed('Longy');
  const naddr = naddrEncode({ identifier: id!, pubkey: '1'.repeat(64), kind: 34139 });
  for (const originalUrl of [
    `https://feeds.wavlake.com/v1/album/${naddr}`,
    `https://feeds.wavlake.com/feed/music/${id}`,
    `https://wavlake.com/feed/artist/${id}`,
    `https://wavlake.com/feed/music/${id}/other`,
    `${UNNAMED}?feed=${id}`,
    `${UNNAMED}#/feed/music/${id}`,
    `https://wavlake.com/feed/music/${namedFeed('Haleen')}`,
  ]) {
    assert.deepEqual(pairs([wavlake('w', 'Tape Up', { originalUrl }), copy('s', 'Tape Up', { v4vValue: null })]), {}, originalUrl);
  }
});

test('an unfinished copy and a Wavlake copy with a loose title: the same rule', () => {
  const own = copy('s', 'Tape Up', { v4vValue: null });
  assert.deepEqual(pairs([wavlake('w', 'Tape Up (Single)', { originalUrl: UNNAMED }), own]), {});
  assert.deepEqual(pairs([wavlake('w', 'Tape Up (Single)'), own]), { s: 'w' });
});

test('an unfinished copy and more than one Wavlake copy: the named one takes the place, not the longer one', () => {
  const unnamed = wavlake('unnamed', 'Tape Up', { originalUrl: UNNAMED, songs: songs('1', '2', '3') });
  const named = wavlake('named', 'Tape Up', { songs: songs('One') });
  const own = copy('s', 'Tape Up', { v4vValue: null });
  assert.deepEqual(pairs([unnamed, named, own]), { s: 'named' });
  assert.deepEqual(pairs([unnamed, { ...named, songs: [] }, own]), {}, 'an empty named copy takes no place, and lends none');
});

test('the named Wavlake feeds: at least one for each artist, album ids only, each one once', () => {
  const all = SELF_HOSTED_ARTISTS.flatMap(({ artist, wavlake: feeds }) => {
    assert.ok(feeds.length > 0, artist);
    return feeds;
  });
  for (const id of all) assert.match(id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(new Set(all).size, all.length);
});

test('the confirmed list: https, a folder or a host that ends in a slash, never Wavlake; a shared host names the payee', () => {
  const shared = new Set(['feeds.fountain.fm']);
  for (const { artist, from, pays } of SELF_HOSTED_ARTISTS) {
    const url = new URL(from);
    assert.equal(url.protocol, 'https:', artist);
    assert.equal(url.href, from, artist);
    assert.ok(from.endsWith('/'), artist);
    assert.equal(isWavlakeFeedUrl(from), false, artist);
    if (shared.has(url.hostname)) assert.ok(pays, `${artist}: anyone can publish on ${url.hostname}, so name who is paid`);
    if (url.hostname.endsWith('amazonaws.com')) assert.ok(url.pathname.length > 1, `${artist}: name the bucket`);
  }
  assert.equal(isConfirmedCopy({ artist: 'Longy', title: 'x', originalUrl: 'not a url', songs: [] }), false);
});

test('a list drops a hidden copy only when the shown copy is in that same list', () => {
  const superseded = new Map([['w', 's']]);
  assert.deepEqual(visibleCopies([{ id: 'w' }, { id: 's' }, { id: 'x' }], superseded), [{ id: 's' }, { id: 'x' }]);
  assert.deepEqual(visibleCopies([{ id: 'w' }, { id: 'x' }], superseded), [{ id: 'w' }, { id: 'x' }]);
});

// --- one rule, every list ------------------------------------------------------

test('the database read asks for every field that the rule reads', () => {
  const source = read('lib/catalog/superseded-copies.ts');
  assert.match(source, /select: \{ title: true, audioUrl: true, v4vRecipient: true, v4vValue: true, valueTimeSplits: true \}/);
});

const read = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');

test('every list of albums asks the shared rule', () => {
  const lists = [
    'app/api/albums-fast/route.ts',
    'app/api/albums/route.ts',
    'app/api/feeds/recent/route.ts',
    'app/api/search/route.ts',
    'app/api/publishers/route.ts',
    'app/api/publishers/[id]/route.ts',
    'app/api/publishers-by-id/route.ts',
    'app/api/parsed-feeds/route.ts',
    'app/publisher/[id]/page.tsx',
    'lib/fuzzy-search.ts',
  ];
  for (const file of lists) assert.ok(/getSupersededCopies\(\)/.test(read(file)), file);
  assert.equal(read('app/api/tracks/search/route.ts').split('await hiddenCopyIds()').length - 1, 2, 'both track searches');
});

test('the grid keeps no rule of its own for two copies', () => {
  const grid = read('app/api/albums-fast/route.ts');
  assert.ok(!grid.includes("includes('wavlake.com')"));
  assert.match(grid, /const deduplicatedAlbums = oneTilePerFeed\(visibleCopies\(showableAlbums, superseded\), superseded\);/);
});

test('an artist on the list is found as the rule finds them: case, outer spaces, and the title when there is no artist', () => {
  assert.equal(isListedArtist({ artist: ' haleen ', title: 'Healing' }), true);
  assert.equal(isListedArtist({ artist: null, title: 'Haleen' }), true);
  assert.equal(isListedArtist({ title: 'Haleen' }), true);
  assert.equal(isListedArtist({ artist: 'Haleen Two', title: 'Haleen' }), false);
  assert.equal(isListedArtist({ artist: 'Stay Putters', title: 'First Light' }), false);
});

test('a refresh of a listed artist asks the rule again at once, after its last write to the feed and its songs', () => {
  const route = read('app/api/feeds/refresh-by-url/route.ts');
  // The name before the refresh counts too: the stored answer still holds the feed under it.
  const at = route.indexOf('if (isListedArtist(feed) || isListedArtist(parsedFeed)) {');
  assert.notEqual(at, -1);
  const body = route.slice(at, route.indexOf('}', at));
  assert.match(body, /supersededCopiesCache\.invalidate\(\);/);
  assert.match(body, /invalidateSearchCache\(\);/);
  const refresh = route.indexOf('// Update feed metadata');
  for (const write of ['v4vValue: parsedFeed.v4vValue', 'await Promise.all(updatePromises)', 'prisma.track.createMany(']) {
    const last = route.lastIndexOf(write);
    assert.ok(last > refresh && last < at, write);
  }
});

test('a direct link, a favorite, a playlist and a boost never ask the rule', () => {
  const direct = [
    'app/api/albums/[slug]/route.ts',
    'app/api/feeds/[id]/route.ts',
    'app/api/favorites/albums/route.ts',
    'app/api/favorites/tracks/route.ts',
    'lib/favorites/resolve-favorite-rows.ts',
    'lib/playlist/resolver.ts',
    'app/api/nostr/global-favorites/route.ts',
  ];
  for (const file of direct) assert.ok(!/supersededCopies|hiddenCopyIds|visibleCopies|self-hosted-first/i.test(read(file)), file);
});
