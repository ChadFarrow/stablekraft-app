// Run: npx tsx --test lib/feeds/refusal-response.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { refusalResponse } from './refusal-response';

const WAVLAKE = 'https://wavlake.com/feed/music/2e9c1f1a-0000-4000-8000-000000000001';
const FEEDS_WAVLAKE = 'https://feeds.wavlake.com/v1/album/naddr1qqqq';

test('a Wavlake refusal answers 429 with Retry-After; any other failure is not a refusal', async () => {
  for (const msg of ['HTTP 429 Too Many Requests', 'Failed to parse RSS feed: HTTP 503 Service Unavailable']) {
    const r = refusalResponse(msg, WAVLAKE)!;
    assert.equal(r.status, 429, msg);
    assert.ok(Number(r.headers.get('retry-after')) >= 60, 'at least a minute');
    const body = await r.json();
    assert.equal(body.message, msg);
  }
  for (const msg of ['HTTP 404 Not Found', 'Failed to parse RSS feed: Unable to parse XML.', 'Feed fetch timeout after 30000 ms']) {
    assert.equal(refusalResponse(msg, WAVLAKE), null, msg);
  }
  assert.equal(refusalResponse('HTTP 429 Too Many Requests', FEEDS_WAVLAKE)?.status, 429, 'the naddr host is Wavlake too');
});

test("another host's 429/503 keeps the route's old answer, and no URL is never a refusal", () => {
  for (const url of ['https://example.com/feed.xml', 'https://notwavlake.com/feed', 'https://wavlake.com.evil.example/feed', null, undefined, 'not a url']) {
    assert.equal(refusalResponse('HTTP 503 Service Unavailable', url), null, String(url));
    assert.equal(refusalResponse('HTTP 429 Too Many Requests', url), null, String(url));
  }
});

test('the open feed routes answer a refusal with refusalResponse, and POST /api/feeds makes no row for it', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
  const byUrl = read('app/api/feeds/refresh-by-url/route.ts');
  assert.equal((byUrl.match(/refusalResponse\(errorMessage, resolvedUrl\)/g) || []).length, 2);
  const feeds = read('app/api/feeds/route.ts');
  const i = feeds.indexOf('const refused = refusalResponse(errorMessage, resolvedUrl);');
  assert.ok(i > 0);
  assert.ok(i < feeds.indexOf("id: `feed-error-"), 'the check comes before the feed-error row is made');
});
