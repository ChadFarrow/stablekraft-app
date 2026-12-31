/**
 * npm run test:one -- lib/auth/nip05-login.test.ts
 *
 * The real sign-in handler, with a DNS table, a `fetch` that answers from another table (and follows a
 * redirect by itself unless the caller asks for `redirect: 'manual'`, as the platform does), and no relay.
 */
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { NextRequest } from 'next/server';
import { prisma } from '../prisma';
import { NostrClient } from '../nostr/client';
import { RELAY_REQUESTS_AT_ONCE } from '../nostr/server-client';
import { MAX_JSON_BYTES } from '../safe-fetch';
import { POST } from '../../app/api/nostr/auth/nip05-login/route';

const KEY = 'a'.repeat(64);
const AT = '/.well-known/nostr.json?name=ann';
const DNS: Record<string, string> = { 'names.example': '93.184.215.14', 'moved.example': '93.184.215.14', 'inside.example': '10.0.0.5' };
const names = (pad = '', relays: unknown = {}) => () => new Response(JSON.stringify({ names: { ann: KEY }, relays: { [KEY]: relays }, pad }));

let requested: string[] = [];
let routes: Record<string, () => Response> = {};
const real = { fetch: globalThis.fetch, lookup: dns.lookup };
globalThis.fetch = (async function stub(input: unknown, init?: RequestInit): Promise<Response> {
  const url = String(input);
  requested.push(url);
  if (!routes[url]) throw new Error(`no answer from ${url}`);
  const res = routes[url]();
  const to = res.headers.get('location');
  return to && init?.redirect !== 'manual' ? stub(new URL(to, url), init) : res;
}) as typeof fetch;
dns.lookup = (async (host: string) => {
  if (!DNS[host]) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  return [{ address: DNS[host], family: 4 }];
}) as unknown as typeof dns.lookup;
let known: object | null = null;
(prisma.user as any).findUnique = async () => known;
// As the database does: a list of texts, or an error.
(prisma.user as any).create = async ({ data }: any) => {
  assert.ok(Array.isArray(data.relays) && data.relays.every((r: unknown) => typeof r === 'string'), 'Prisma refuses this list');
  return data;
};
NostrClient.prototype.connect = async () => {};
NostrClient.prototype.getProfile = async () => null;
let profileRelays: string[] = [];
NostrClient.prototype.getRelayList = async () => profileRelays;
after(() => { globalThis.fetch = real.fetch; dns.lookup = real.lookup; });
beforeEach(() => { known = { id: KEY, nostrPubkey: KEY, relays: [] }; profileRelays = []; requested = []; routes = { [`https://names.example${AT}`]: names() }; });

const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });
async function signIn(identifier: string) {
  const res = await POST(new NextRequest('http://localhost/api/nostr/auth/nip05-login', { method: 'POST', body: JSON.stringify({ identifier }) }));
  return { status: res.status, body: await res.json() };
}

test('a name signs in, also when its host sends us on to another public host', async () => {
  routes[`https://moved.example${AT}`] = redirect(`https://names.example${AT}`);
  for (const host of ['names.example', 'moved.example']) {
    const { status, body } = await signIn(`ann@${host}`);
    assert.deepEqual([status, body.success, body.user?.id], [200, true, KEY], host);
  }
});

test('only a public https host is asked, on every hop', async () => {
  for (const host of ['127.0.0.1:8443', '[::1]', 'localhost', 'inside.example', 'nowhere.example']) {
    routes[`https://${host}${AT}`] = names();
    assert.deepEqual([(await signIn(`ann@${host}`)).status, requested], [400, []], host);
  }
  for (const to of ['http://127.0.0.1:8080/x', 'https://inside.example/x', 'http://names.example/x']) {
    routes = { [`https://moved.example${AT}`]: redirect(to), [to]: names() };
    requested = [];
    assert.deepEqual([(await signIn('ann@moved.example')).status, requested], [400, [`https://moved.example${AT}`]], to);
  }
});

test('the name gives the host and no other part of the address', async () => {
  for (const host of ['names.example/path?x=', 'names.example/.well-known/nostr.json?x=', 'names.example\\x', 'names.example?x', 'names.example#', 'names example']) {
    const { status, body } = await signIn(`ann@${host}`);
    assert.deepEqual([status, body.error, requested], [400, 'Invalid NIP-05 identifier', []], host);
  }
});

test('a file over the size limit is refused', async () => {
  routes[`https://names.example${AT}`] = names('x'.repeat(MAX_JSON_BYTES));
  assert.equal((await signIn('ann@names.example')).status, 400);
});

test('a file that never ends is given up after 10 s, and the visitor can sign in again', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // It takes no notice of an abort signal: Node can collect the one of fetchFeed while the body is open.
  routes[`https://names.example${AT}`] = () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([123])); } }));
  const open = Array.from({ length: RELAY_REQUESTS_AT_ONCE }, () => signIn('ann@names.example'));
  while (requested.length < open.length) await new Promise(setImmediate);
  for (let i = 0; i < 20; i++) await new Promise(setImmediate); // the headers are read, the body is waited for
  assert.equal((await signIn('ann@names.example')).status, 429, 'every place is taken');
  t.mock.timers.tick(10_000);
  assert.deepEqual((await Promise.all(open)).map((r) => r.status), open.map(() => 400));
  t.mock.timers.reset();
  routes[`https://names.example${AT}`] = names();
  assert.equal((await signIn('ann@names.example')).status, 200, 'the places are back');
});

test('a new account gets the usable relays, and an odd entry never stops the sign-in', async () => {
  known = null;
  for (const [relays, saved] of [
    [['wss://a.example', 'wss://b.example/x'], ['wss://a.example', 'wss://b.example/x']],
    [['wss://10.0.0.5', 7, null, 'ws://c.example', 'wss://postgres', 'wss://a.example'], ['wss://a.example']],
    ['wss://a.example', []],
    [undefined, []],
  ]) {
    routes[`https://names.example${AT}`] = names('', relays);
    const { status, body } = await signIn('ann@names.example');
    assert.deepEqual([status, body.user?.relays], [200, saved], JSON.stringify(relays));
  }
  profileRelays = ['ws://a.example', 'wss://b.example', 'wss://db.internal'];
  assert.deepEqual((await signIn('ann@names.example')).body.user?.relays, ['wss://b.example'], 'the relays of a profile');
});
