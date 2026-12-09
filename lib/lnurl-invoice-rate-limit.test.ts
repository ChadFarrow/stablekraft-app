import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

/**
 * /api/lightning/lnurl/invoice has a per-IP ceiling (lib/rate-limit-guard.ts), through the real
 * route handler. The limiter is module scope, so each test keys on its own address. `fetch` is
 * stubbed and counted: a refused request must not reach the LNURL server.
 *
 *   npx tsx --test lib/lnurl-invoice-rate-limit.test.ts
 */

const LIMIT = 60;

const realFetch = globalThis.fetch;
const realMode = process.env.RATE_LIMIT_MODE;
const realWarn = console.warn;
let fetches = 0;
globalThis.fetch = (async () => {
  fetches += 1;
  return new Response(JSON.stringify({ pr: 'lnbc1' }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
console.warn = () => {}; // the guard logs every request over the limit

afterEach(() => {
  if (realMode === undefined) delete process.env.RATE_LIMIT_MODE;
  else process.env.RATE_LIMIT_MODE = realMode;
  fetches = 0;
});
after(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
});

async function post(ip: string, body: unknown) {
  const { POST } = await import('../app/api/lightning/lnurl/invoice/route');
  return POST(
    new NextRequest('http://localhost:3000/api/lightning/lnurl/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify(body),
    })
  );
}

const INVOICE_REQUEST = { callback: 'https://pay.example.com/lnurlp/artist/callback', amount: 1000 };

test('enforce mode: past the limit an address gets 429 and no request goes out', async () => {
  process.env.RATE_LIMIT_MODE = 'enforce';
  const ip = '198.51.100.10';
  for (let i = 0; i < LIMIT; i++) {
    const res = await post(ip, {}); // a 400 before any fetch: the body has no callback
    assert.equal(res.status, 400, `request ${i + 1} is inside the limit`);
  }
  const refused = await post(ip, INVOICE_REQUEST);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get('retry-after')) >= 1);
  assert.equal(fetches, 0, 'a refused request never reaches the LNURL server');
});

test('enforce mode: another address keeps its own allowance', async () => {
  process.env.RATE_LIMIT_MODE = 'enforce';
  for (let i = 0; i <= LIMIT; i++) await post('198.51.100.11', {});
  const other = await post('198.51.100.12', {});
  assert.equal(other.status, 400);
});

test('log mode (the default) never refuses', async () => {
  delete process.env.RATE_LIMIT_MODE;
  for (let i = 0; i < LIMIT + 10; i++) {
    const res = await post('198.51.100.13', {});
    assert.notEqual(res.status, 429);
  }
});
