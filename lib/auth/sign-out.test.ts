/**
 * The session ends with the sign-out, also after a failed request.
 *
 * The session cookies are httpOnly, so only the server can delete them, and a sign-out request
 * can fail. The page therefore sets a cookie of its own at the sign-out (lib/auth/signed-out.ts),
 * and from then on the server takes no session of this browser. These call the real handlers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

import { ADMIN_COOKIE_NAME, signAdminSession } from '../admin-session';
import { checkAdminAuth } from '../admin-auth';
import { requireUser } from './require-user';
import { SESSION_COOKIE_NAME, signSession } from './session';

// A handler that goes on after a refusal must fail here, not reach a database.
process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
process.env.SESSION_SECRET = 'test-secret-value';
process.env.ADMIN_SECRET = 'test-admin-secret';

const SIGNED_OUT = 'sk_signed_out';
const PERSON = 'a'.repeat(64);
process.env.ADMIN_NPUBS = PERSON;

const session = `${SESSION_COOKIE_NAME}=${signSession(PERSON, true, process.env.SESSION_SECRET, Date.now())}`;
const admin = async () => `${ADMIN_COOKIE_NAME}=${await signAdminSession(PERSON, process.env.ADMIN_SECRET!, Date.now())}`;
const ask = (path: string, headers: Record<string, string>, init: { method?: string; body?: string } = {}) =>
  new NextRequest(`http://localhost${path}`, { ...init, headers });

/** The cookies that an answer deletes. */
const ended = (res: Response) =>
  res.headers.getSetCookie().filter((c) => /^[^=]+=;/.test(c) && /Max-Age=0/i.test(c) && /Path=\//i.test(c)).map((c) => c.split('=')[0]).sort();

test('a browser that signed out has no session, also while its cookie is still there', () => {
  const names = { 'x-nostr-user-id': PERSON };
  assert.equal(requireUser(ask('/', { ...names, cookie: session })), PERSON);
  assert.equal(requireUser(ask('/', { ...names, cookie: `${session}; ${SIGNED_OUT}=1` })), null);
  assert.equal(requireUser(ask('/', { ...names, cookie: `${session}; ${SIGNED_OUT}=1` }), { write: true }), null);
  assert.equal(requireUser(ask('/', { cookie: `${SIGNED_OUT}=1; ${session}` })), null);
});

test('...and no admin session', async () => {
  const cookie = await admin();
  assert.equal(await checkAdminAuth(ask('/api/admin/feeds', { cookie })), null);
  assert.equal((await checkAdminAuth(ask('/api/admin/feeds', { cookie: `${cookie}; ${SIGNED_OUT}=1` })))?.status, 401);
});

test('...and the bearer secret of the nightly jobs does not depend on it', async () => {
  const headers = { cookie: `${SIGNED_OUT}=1`, authorization: `Bearer ${process.env.ADMIN_SECRET}` };
  assert.equal(await checkAdminAuth(ask('/api/admin/feeds', headers)), null);
});

const signOut = async (headers: Record<string, string>) =>
  (await import('../../app/api/nostr/auth/logout/route')).POST(ask('/api/nostr/auth/logout', headers, { method: 'POST' }));

test('the sign-out ends the session and the admin session, and then the browser need not remember it', async () => {
  for (const headers of [{}, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }] as Record<string, string>[]) {
    const res = await signOut(headers);
    assert.equal(res.status, 200);
    assert.deepEqual(ended(res), [ADMIN_COOKIE_NAME, SESSION_COOKIE_NAME, SIGNED_OUT].sort());
  }
});

test('a page of another site can send neither a sign-out nor a sign-in', async () => {
  const out = await signOut({ 'sec-fetch-site': 'cross-site' });
  assert.equal(out.status, 403);
  assert.deepEqual(out.headers.getSetCookie(), []);

  const { POST } = await import('../../app/api/nostr/auth/login/route');
  const signIn = (site: string) => POST(ask('/api/nostr/auth/login', { 'sec-fetch-site': site }, { method: 'POST', body: '{}' }));
  assert.equal((await signIn('cross-site')).status, 403);
  assert.equal((await signIn('same-origin')).status, 400); // it goes on, to the fields that are missing here
});
