/**
 * "Signed out", remembered by the browser itself.
 *
 * The session cookies are httpOnly: only the server can delete them, and the sign-out request can
 * fail. So the page sets this cookie at the sign-out, at once and without a request. It goes with
 * every request from then on, and the server takes no session from a browser that sends it
 * (requireUser, checkAdminAuth). It only refuses, it never authorizes.
 *
 * The answer to a sign-out deletes it together with the sessions, and so does the next sign-in.
 *
 * No imports: the page, the routes and the middleware all read it.
 */
export const SIGNED_OUT_COOKIE = 'sk_signed_out';

/** As long as a session can live (SESSION_MAX_AGE_MS). Safari keeps a cookie that a page sets for 7 days. */
const MAX_AGE_S = 90 * 24 * 60 * 60;

export function markSignedOut(): void {
  document.cookie = `${SIGNED_OUT_COOKIE}=1; Path=/; Max-Age=${MAX_AGE_S}; SameSite=Lax`;
}

/** True until the server has answered a sign-out, or a new sign-in. */
export function isMarkedSignedOut(): boolean {
  return document.cookie.split('; ').some((c) => c.startsWith(`${SIGNED_OUT_COOKIE}=`));
}
