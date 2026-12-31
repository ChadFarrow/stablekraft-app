import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  signSession,
  verifySession,
} from './session';
import { SIGNED_OUT_COOKIE } from './signed-out';

let warnedNoSecret = false;

/**
 * Pure resolution, split out so the policy is testable without a NextRequest.
 *
 * FAIL-OPEN when `secret` is undefined, matching `lib/admin-auth.ts`. The cost
 * is explicit: the vulnerability stays live until SESSION_SECRET is set in
 * Railway. Setting it is step 1 of the deploy sequence, not a follow-up.
 */
export function resolveUserId(
  cookieValue: string | null,
  legacyHeader: string | null,
  secret: string | undefined,
  nowMs: number,
  needsProof: boolean
): { userId: string | null; reason: 'ok' | 'failopen' | 'none' | 'unproven' } {
  if (!secret) {
    return legacyHeader
      ? { userId: legacyHeader, reason: 'failopen' }
      : { userId: null, reason: 'none' };
  }

  const session = verifySession(cookieValue, secret, nowMs);
  if (!session) return { userId: null, reason: 'none' };

  if (needsProof && !session.proven) {
    return { userId: null, reason: 'unproven' };
  }

  return { userId: session.userId, reason: 'ok' };
}

/**
 * The verified user id for this request, or null.
 *
 * Pass `{ write: true }` on any route that mutates. That rejects read-only
 * NIP-05 sessions, which prove no key ownership.
 *
 * A page that shows nobody signed in names the browser (`x-session-id`) and no account.
 * Its request is for the browser, also while a session cookie is still there: the sign-out
 * request is on its way then, or it failed. The headers authorize nothing, they only refuse.
 * A browser that signed out has no session at all until the next sign-in (signed-out.ts).
 */
export function requireUser(
  request: NextRequest,
  opts: { write?: boolean } = {}
): string | null {
  if (request.headers.get('x-session-id') && !request.headers.get('x-nostr-user-id')) return null;
  if (request.cookies.has(SIGNED_OUT_COOKIE)) return null;

  const secret = process.env.SESSION_SECRET;

  if (!secret && !warnedNoSecret) {
    console.warn(
      '⚠️ SESSION_SECRET is not set — API routes are falling back to the ' +
        'unverified x-nostr-user-id header, which allows anyone to act as ' +
        'any user. Set it in Railway to enable session auth.'
    );
    warnedNoSecret = true;
  }

  const { userId } = resolveUserId(
    request.cookies.get(SESSION_COOKIE_NAME)?.value ?? null,
    request.headers.get('x-nostr-user-id'),
    secret,
    Date.now(),
    opts.write === true
  );

  return userId;
}

/**
 * A 409 when the page that sent this request shows another account than the session,
 * else null. Every favorites route asks this before it reads or writes a row.
 *
 * The cookie belongs to the browser and a page keeps the account it was opened with, so
 * after a sign-in in a second tab the first one would read, change and publish the
 * favorites of the second account. The header still authorizes nothing: it can only
 * refuse. A request without it, or without a session, is not judged here.
 */
export function otherAccountResponse(request: NextRequest): NextResponse | null {
  const page = request.headers.get('x-nostr-user-id');
  const session = page && requireUser(request);
  if (!session || session === page) return null;
  return NextResponse.json(
    { success: false, error: 'Another account is signed in in this browser. Reload this page.' },
    { status: 409 }
  );
}

/**
 * A Set-Cookie value for a fresh session, or '' when no secret is configured
 * (in which case the caller should not set the header at all).
 *
 * SameSite=Lax is sufficient: every caller is same-origin, including the
 * Capacitor WebView, which loads the live origin.
 */
export function sessionCookie(userId: string, proven: boolean): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) return '';

  const token = signSession(userId, proven, secret, Date.now());
  const attrs = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}`,
  ];
  // Secure would make the cookie unusable over http://<lan-ip>:3000, which is
  // the documented phone-testing flow in CLAUDE.md.
  if (process.env.NODE_ENV === 'production') attrs.push('Secure');
  return attrs.join('; ');
}

/** A Set-Cookie value that deletes one of this app's cookies. */
export function clearCookie(name: string): string {
  const attrs = [
    `${name}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (process.env.NODE_ENV === 'production') attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * A 403 when a page of another site sent this request, else null. For the sign-in and the
 * sign-out: they read no cookie, so SameSite does not stop them, and their answer sets cookies.
 * A browser without Sec-Fetch-Site (Safari before 16.4) is not judged.
 */
export function otherSiteResponse(request: NextRequest): NextResponse | null {
  if (request.headers.get('sec-fetch-site') !== 'cross-site') return null;
  return NextResponse.json({ success: false, error: 'Not allowed from another site' }, { status: 403 });
}

/** The 401 body the client recognises as "log in again". */
export function sessionExpiredResponse(): NextResponse {
  return NextResponse.json({ success: false, error: 'session_expired' }, { status: 401 });
}
