import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';

/**
 * An address that comes from a request is fetched with `safeFetch` or `fetchFeed`, never with a bare `fetch`
 * (docs/outbound-fetch.md). These routes outside /api/admin call `fetch` itself, and why that is right: the
 * request does not choose the host. A route that is not here must use the shared fetch, or say why not.
 */
const FIXED_HOST: Record<string, string> = {
  'albums-fast': 'our own server',
  'albums/[slug]': 'the playlist files on GitHub',
  'artwork-colors': 'our own server, for a cover of ours; another address goes through safeFetch',
  'artwork-colors/batch-process': 'our own server',
  'feeds/[id]/process-remote-items': 'admin only: the address of a feed row',
  'feeds/[id]/refresh': 'admin only: the address of a feed row',
  'hgh-songs-list': 'the playlist file on GitHub',
  'lightning/boostbox': 'BoostBox',
  'playlist/check-updates': 'the playlist files on GitHub',
  'playlist/itdv-rss': 'the playlist file on GitHub',
  'playlist/parse-feeds': 'admin only: the address of a feed row',
  'playlist/parse-feeds-stream': 'admin only: Podcast Index, and the address of a feed row',
  'playlist/resolve-mmm-tracks': 'the playlist file on GitHub',
  podcastindex: 'Podcast Index, and our own server',
  'proxy-video': 'one Cloudflare Stream host',
  'resolve-hgh-tracks': 'Podcast Index',
  'resolve-itdv-audio': 'our own server',
  'resolve-missing-feeds': 'Podcast Index, and our own server',
  'resolve-music-track': 'two known feeds, and our own server',
};

test('only these open routes use a bare fetch', () => {
  const found = globSync('app/api/**/route.ts')
    .map((file) => ({ name: file.slice('app/api/'.length, -'/route.ts'.length), code: readFileSync(file, 'utf8').replace(/^\s*\/\*[\s\S]*?\*\/|^\s*\/\/.*$|\s\/\/ .*$/gm, '') }))
    .filter(({ name, code }) => !name.startsWith('admin/') && /(?<![\w.])fetch\(|globalThis\.fetch\(/.test(code))
    .map(({ name }) => name);
  assert.deepEqual(found.sort(), Object.keys(FIXED_HOST).sort());
});
