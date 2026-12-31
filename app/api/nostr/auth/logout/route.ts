import { NextRequest, NextResponse } from 'next/server';
import { ADMIN_COOKIE_NAME } from '@/lib/admin-session';
import { clearCookie, otherSiteResponse } from '@/lib/auth/require-user';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { SIGNED_OUT_COOKIE } from '@/lib/auth/signed-out';

/**
 * POST /api/nostr/auth/logout
 * End the session of this browser, and the admin session, which the signed-in person opened with
 * the same signer (components/AdminPanel.tsx). The client separately clears localStorage.
 */
export async function POST(request: NextRequest) {
  const refused = otherSiteResponse(request);
  if (refused) return refused;

  const response = NextResponse.json({
    success: true,
    message: 'Logout successful',
  });
  for (const name of [SESSION_COOKIE_NAME, ADMIN_COOKIE_NAME, SIGNED_OUT_COOKIE]) {
    response.headers.append('Set-Cookie', clearCookie(name));
  }
  return response;
}
