/**
 * Two tabs, two accounts. A tab keeps the account it was opened with, but the session
 * cookie belongs to the whole browser: when another tab signs in with a second account,
 * the first tab's requests are answered for the second one. The favorites of the two then
 * mix, in the database and on the list that the first tab signs.
 *
 * Every favorites route therefore refuses a request that names another account than the
 * session. These call the real handlers; none may reach the database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

import { requireUser } from './require-user';
import { SESSION_COOKIE_NAME, signSession } from './session';

// A handler that forgets to refuse must fail here, not reach a database.
process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';

const SECRET = 'test-secret-value';
const ONE = 'user-one';
const TWO = 'user-two';
const ROOT = path.join(process.cwd(), 'app/api/favorites');

const routes = readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('route.ts'))
  .flatMap((file) =>
    [...readFileSync(path.join(ROOT, file), 'utf8').matchAll(/export async function (GET|POST|PATCH|DELETE|PUT)\b/g)].map(
      (m) => ({ file, method: m[1] })
    )
  );

function request(method: string, page: string | null, session: string | null, browser: string | null = null) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (page) headers['x-nostr-user-id'] = page;
  if (browser) headers['x-session-id'] = browser;
  if (session) headers.cookie = `${SESSION_COOKIE_NAME}=${signSession(session, true, SECRET, Date.now())}`;
  return new NextRequest('http://localhost/api/favorites', {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: JSON.stringify({ trustworthy: true, trackId: 't', feedId: 'f' }) }),
  });
}

async function call(file: string, method: string, req: NextRequest): Promise<Response> {
  process.env.SESSION_SECRET = SECRET;
  const handlers = await import(path.join(ROOT, file));
  return handlers[method](req, { params: Promise.resolve({ feedId: 'f', trackId: 't' }) });
}

test('the favorites routes were found', () => assert.ok(routes.length >= 15, `${routes.length}`));

for (const { file, method } of routes) {
  test(`${method} ${path.dirname(file)} refuses a page of another account`, async () => {
    const res = await call(file, method, request(method, ONE, TWO));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).success, false);
  });
}

test('sync-items never answers a page without a session with an empty list', async () => {
  // The caller publishes what it gets. "You are signed out" read as "you have no favorites"
  // takes every entry of this device off the shared list.
  for (const page of [ONE, null]) {
    const res = await call('sync-items/route.ts', 'GET', request('GET', page, null));
    assert.equal(res.status, 401);
  }
});

test('a page that shows nobody signed in names the browser, and the request is for the browser', () => {
  // Right after a sign-out, or when the sign-out request failed, the session cookie is still there.
  process.env.SESSION_SECRET = SECRET;
  for (const opts of [{}, { write: true }]) {
    assert.equal(requireUser(request('GET', null, ONE, 'browser'), opts), null);
    assert.equal(requireUser(request('GET', ONE, ONE, 'browser'), opts), ONE, 'a page that names its account too');
    assert.equal(requireUser(request('GET', null, ONE), opts), ONE, 'a request that names neither');
  }
});

for (const [file, model] of [['albums', 'favoriteAlbum'], ['tracks', 'favoriteTrack']] as const) {
  test(`GET ${file} reads the favorites of the browser for such a page`, async () => {
    const { prisma } = await import('../prisma');
    const asked: unknown[] = [];
    (prisma[model] as any).findMany = async ({ where }: { where: unknown }) => (asked.push(where), []);
    (prisma.track as any).groupBy = async () => [];
    const res = await call(`${file}/route.ts`, 'GET', request('GET', null, ONE, 'browser'));
    assert.equal(res.status, 200);
    assert.deepEqual(asked, [{ sessionId: 'browser' }]);
  });
}
