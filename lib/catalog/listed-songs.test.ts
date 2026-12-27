import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BLACKLISTED_FEED_URLS, getBlacklistedFeedIds } from '../feed-exclusions';
import { listedSongWhere, MAX_SONGS_PER_PAGE, songsPerPage } from './listed-songs';

const read = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');

test('a list of songs asks for the albums that the lists of albums show, and for songs that play', () => {
  const where = listedSongWhere(['hidden-copy']);
  assert.deepEqual(where, {
    audioUrl: { not: '' },
    status: 'active',
    Feed: { status: 'active', markedDead: false, blocked: false, originalUrl: { notIn: BLACKLISTED_FEED_URLS } },
    feedId: { notIn: [...getBlacklistedFeedIds(), 'hidden-copy'] },
  });
});

test('every list of songs in /api/tracks asks it; one feed by its id does not', () => {
  const list = read('app/api/tracks/route.ts').split('export async function POST')[0];
  assert.match(list, /if \(feedId\) \{\s*where\.feedId = feedId;\s*\} else \{\s*Object\.assign\(where, listedSongWhere\(await hiddenCopyIds\(\)\)\);/);
  assert.equal(read('app/api/tracks/search/route.ts').split('listedSongWhere(await hiddenCopyIds())').length - 1, 2);
});

test('the page of GET /api/tracks has an upper limit, and a negative number does not go around it', () => {
  assert.equal(songsPerPage(null), 50);
  assert.equal(songsPerPage(''), 50);
  assert.equal(songsPerPage('many'), 50);
  assert.equal(songsPerPage('0'), 0);
  assert.equal(songsPerPage('500'), 500);
  assert.equal(songsPerPage('501'), 500);
  assert.equal(songsPerPage('1e9'), 1);
  assert.equal(songsPerPage('99999999999999999999'), 500);
  assert.equal(songsPerPage('-100000'), 0);
  assert.match(read('app/api/tracks/route.ts'), /const limit = songsPerPage\(searchParams\.get\('limit'\)\);/);
});

test('no caller in the app asks GET /api/tracks for more songs than it gives', () => {
  for (const file of ['contexts/DownloadsContext.tsx', 'app/favorites/page.tsx', 'components/DatabaseMusicPlayer.tsx']) {
    const source = read(file);
    const at = source.indexOf('/api/tracks?${params}');
    assert.notEqual(at, -1, file);
    const asked = source.slice(0, at).match(/limit: '(\d+)'/g)?.pop()?.match(/\d+/)?.[0];
    assert.ok(Number(asked) <= MAX_SONGS_PER_PAGE, `${file}: ${asked}`);
  }
});
