/**
 * npm run test:one -- lib/auth/nip05-relays.test.ts
 *
 * The real NIP-05 sign-in, with a stub for the file, the database and the relays: an odd relay entry in the file is
 * left out, and never stops the sign-in.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { prisma } from '../prisma';
import { NostrClient } from '../nostr/client';
import { POST } from '../../app/api/nostr/auth/nip05-login/route';

const KEY = 'b'.repeat(64);
let relays: unknown;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => new Response(JSON.stringify({ names: { ann: KEY }, relays: { [KEY]: relays } }))) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });
(prisma.user as any).findUnique = async () => null;
// As the database does: a list of texts, or an error.
(prisma.user as any).create = async ({ data }: any) => {
  assert.ok(Array.isArray(data.relays) && data.relays.every((r: unknown) => typeof r === 'string'), 'Prisma refuses this list');
  return data;
};
NostrClient.prototype.connect = async () => {};
NostrClient.prototype.getProfile = async () => null;
let profileRelays: string[] | null = null;
NostrClient.prototype.getRelayList = async () => profileRelays;

async function signIn() {
  const res = await POST(new NextRequest('http://localhost/api/nostr/auth/nip05-login', { method: 'POST', body: JSON.stringify({ identifier: 'ann@names.example' }) }));
  return { status: res.status, relays: (await res.json()).user?.relays };
}

test('the relays of a NIP-05 file: the usable ones are saved', async () => {
  for (const [list, saved] of [
    [['wss://a.example', 'wss://b.example/x'], ['wss://a.example', 'wss://b.example/x']],
    [['wss://10.0.0.5', 7, null, 'ws://c.example', 'wss://postgres', 'wss://a.example'], ['wss://a.example']],
    ['wss://a.example', []],
    [undefined, []],
  ] as const) {
    relays = list;
    assert.deepEqual(await signIn(), { status: 200, relays: saved }, JSON.stringify(list));
  }
});

test('the relays of a profile follow the same rule', async () => {
  relays = [];
  profileRelays = ['ws://a.example', 'wss://b.example', 'wss://db.internal'];
  assert.deepEqual(await signIn(), { status: 200, relays: ['wss://b.example'] });
});
