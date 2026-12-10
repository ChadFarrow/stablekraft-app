import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bech32 } from 'bech32';
import { LNURLService, type LNURLPayParams } from './lnurl';
import { setDescriptionHashReporterForTests } from './lnurl-description-hash';

/**
 * LNURLService on the server (no `window`): every URL it fetches goes through safeFetch, the same
 * guard as the three /api/lightning/lnurl proxy routes. `fetch` is stubbed; safeFetch reads the
 * global at call time and isSafePublicUrl does no DNS, so nothing leaves the process.
 *
 *   npx tsx --test lib/lightning/lnurl-server-fetch.test.ts
 */

const realFetch = globalThis.fetch;
setDescriptionHashReporterForTests(() => {});
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Seen = { urls: string[]; inits: (RequestInit | undefined)[] };

/** Answer every request with `respond(url)`, and record what was asked for. */
function stubFetch(respond: (url: string) => Response): Seen {
  const seen: Seen = { urls: [], inits: [] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seen.urls.push(url);
    seen.inits.push(init);
    return respond(url);
  }) as typeof fetch;
  return seen;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PAY_REQUEST = {
  tag: 'payRequest',
  callback: 'https://pay.example.com/lnurlp/artist/callback',
  minSendable: 1000,
  maxSendable: 100_000_000,
  metadata: '[["text/plain","Pay artist"]]',
};

const toLnurl = (url: string) => bech32.encode('lnurl', bech32.toWords(Buffer.from(url, 'utf8')), 2000);

test('the server path runs with no window, so these tests reach it', () => {
  assert.equal(typeof (globalThis as { window?: unknown }).window, 'undefined');
});

test('a Lightning Address on a private host is refused before any request', async () => {
  const seen = stubFetch(() => json(PAY_REQUEST));
  for (const address of ['pay@127.0.0.1', 'pay@10.0.0.5', 'pay@printer.local', 'pay@169.254.169.254']) {
    await assert.rejects(LNURLService.resolveLightningAddress(address), /refused/, address);
  }
  assert.deepEqual(seen.urls, []);
});

test('an LNURL that decodes to a private or non-https URL is refused before any request', async () => {
  const seen = stubFetch(() => json(PAY_REQUEST));
  for (const url of [
    'https://169.254.169.254/latest/meta-data',
    'https://192.168.1.1/.well-known/lnurlp/x',
    'http://pay.example.com/.well-known/lnurlp/x',
  ]) {
    await assert.rejects(LNURLService.resolveLNURL(toLnurl(url)), /refused/, url);
  }
  assert.deepEqual(seen.urls, []);
});

test('a payRequest callback on a private host is refused before any request', async () => {
  const seen = stubFetch(() => json({ pr: 'lnbc1' }));
  const params: LNURLPayParams = { ...PAY_REQUEST, callback: 'https://10.0.0.5:8080/callback' };
  await assert.rejects(LNURLService.requestInvoice(params, 1000), /refused/);
  assert.deepEqual(seen.urls, []);
});

test('a verify URL on a private host answers "not settled" with no request', async () => {
  const seen = stubFetch(() => json({ settled: true, preimage: 'aa' }));
  assert.deepEqual(await LNURLService.checkPaymentStatus('https://192.168.1.1/verify'), { settled: false });
  assert.deepEqual(seen.urls, []);
});

test('a redirect from a public host to a private one is not followed', async () => {
  const seen = stubFetch((url) =>
    url.startsWith('https://pay.example.com/')
      ? new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/.well-known/lnurlp/x' } })
      : json(PAY_REQUEST)
  );
  await assert.rejects(LNURLService.resolveLightningAddress('artist@pay.example.com'), /refused/);
  assert.deepEqual(seen.urls, ['https://pay.example.com/.well-known/lnurlp/artist']);
});

test('a response body over the JSON cap is refused', async () => {
  stubFetch(
    () =>
      new Response('{"tag":"payRequest"}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(5 * 1024 * 1024) },
      })
  );
  await assert.rejects(LNURLService.resolveLightningAddress('artist@pay.example.com'), /too large/);
});

test('a public Lightning Address still resolves, without following redirects for the platform', async () => {
  const seen = stubFetch(() => json(PAY_REQUEST));
  const params = await LNURLService.resolveLightningAddress('artist@pay.example.com');
  assert.equal(params.callback, PAY_REQUEST.callback);
  assert.deepEqual(seen.urls, ['https://pay.example.com/.well-known/lnurlp/artist']);
  assert.equal(seen.inits[0]?.redirect, 'manual');
});

test('no API route requests invoices or builds keysend records by itself', () => {
  // Payments are made by the client (BoostButton, value-splits, AudioContext). A server route
  // that builds them on its own skips the checks those paths have, so none may exist.
  const root = path.join(__dirname, '..', '..', 'app', 'api');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) {
        const src = fs.readFileSync(full, 'utf8');
        // An import or a call, not a mention in a comment.
        const usesService = /import[^;]*\bLNURLService\b|\bLNURLService\.\w+\(/.test(src);
        if (usesService || /customRecords|['"]7629169['"]|['"]34349334['"]/.test(src)) {
          offenders.push(path.relative(root, full));
        }
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});
