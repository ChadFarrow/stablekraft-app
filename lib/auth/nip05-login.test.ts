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
import { MAX_JSON_BYTES } from '../safe-fetch';
import { POST } from '../../app/api/nostr/auth/nip05-login/route';

const KEY = 'a'.repeat(64);
const AT = '/.well-known/nostr.json?name=ann';
const DNS: Record<string, string> = { 'names.example': '93.184.215.14', 'moved.example': '93.184.215.14', 'inside.example': '10.0.0.5' };
const names = (pad = '') => () => new Response(JSON.stringify({ names: { ann: KEY }, pad }));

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
(prisma.user as any).findUnique = async () => ({ id: KEY, nostrPubkey: KEY, relays: [] });
NostrClient.prototype.connect = async () => {};
NostrClient.prototype.getProfile = async () => null;
NostrClient.prototype.getRelayList = async () => [];
after(() => { globalThis.fetch = real.fetch; dns.lookup = real.lookup; });
beforeEach(() => { requested = []; routes = { [`https://names.example${AT}`]: names() }; });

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
