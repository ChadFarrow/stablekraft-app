import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { checkAdminAuth } from '@/lib/admin-auth';
import { requiresAdminAuth } from '@/lib/admin-route-policy';
import { CSP_NONCE_HEADER, documentCsp, makeNonce, pageCspHeaderName } from '@/lib/csp-policy';

export async function middleware(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;

  if (pathname.startsWith('/api/')) {
    if (requiresAdminAuth(pathname, request.method, searchParams)) {
      const denied = await checkAdminAuth(request);
      if (denied) return denied;
    }
    return NextResponse.next();
  }

  // Every page gets an enforced Content-Security-Policy with a fresh nonce
  // (docs/content-security-policy.md). Next reads the nonce from the REQUEST's
  // Content-Security-Policy header and puts it on its own <script> tags; the root
  // layout reads x-nonce for its inline script. So both go on the request headers,
  // and the policy goes on the response. Both exits below must carry them.
  const nonce = makeNonce();
  const csp = documentCsp(nonce, { dev: process.env.NODE_ENV === 'development' });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(CSP_NONCE_HEADER, nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const url = request.nextUrl.clone();

  // Get hostname from headers (Vercel uses x-forwarded-host)
  const hostname = request.headers.get('x-forwarded-host')
    || request.headers.get('host')
    || '';

  // Check if this is the radio subdomain
  // Match: radio.stablekraft.app, radio.localhost, radio.localhost:3000
  const isRadioSubdomain = hostname.startsWith('radio.');

  if (isRadioSubdomain) {
    // Rewrite all radio subdomain requests to /radio page
    // This keeps the URL as radio.stablekraft.app but serves /radio page
    url.pathname = '/radio';
    return withCsp(NextResponse.rewrite(url, { request: { headers: requestHeaders } }), csp);
  }

  return withCsp(NextResponse.next({ request: { headers: requestHeaders } }), csp);
}

function withCsp(response: NextResponse, csp: string): NextResponse {
  // Enforced unless CSP_MODE=report-only (the emergency exit). The REQUEST header above stays
  // Content-Security-Policy either way: Next only needs it to find the nonce.
  response.headers.set(pageCspHeaderName(), csp);
  return response;
}

/**
 * Next.js requires this to be a statically analysable literal, so the API
 * entries below are a hand-copy of `ADMIN_GATED_MATCHER` in
 * `lib/admin-route-policy.ts`. `admin-route-policy.test.ts` asserts the two
 * agree — a rule added to the policy but not here would never run, because
 * middleware is not invoked for an unmatched path.
 */
export const config = {
  matcher: [
    // Every page: all paths except api routes (`api(?:/|$)`: a page such as /apixyz still
    // gets its policy), Next.js internals and the top-level files of
    // public/. Those are matched by name or ending at the TOP LEVEL only ($, no slash): a
    // page route can end in anything (/album/x.css), and a page skipped here would get no
    // nonce and no policy. The ending list is STATIC_FILE_EXTENSIONS and the .html names
    // are STATIC_HTML_PAGES (lib/csp-policy.js); a matcher must be a literal, so it repeats
    // them, and lib/csp.test.ts fails when they differ. next.config.js gives the skipped
    // paths their own policy (docs/content-security-policy.md).
    '/((?!api(?:/|$)|_next/static|_next/image|[^/]+\\.(?:png|jpe?g|gif|svg|webp|ico|js|css|json|xml|txt|mp3|map)$|(?:clear-cache|clear-all-caches|test-debug)\\.html$).*)',
    // Admin-auth-gated API surfaces (requiresAdminAuth decides per method/query)
    '/api/admin/:path*',
    '/api/feeds',
    '/api/feeds/:id/refresh',
    '/api/feeds/:id/process-remote-items',
    '/api/tracks',
    '/api/playlists',
    '/api/artwork-colors',
    '/api/artwork-colors/batch-process',
    '/api/add-playlist-to-database',
    '/api/music-tracks',
    '/api/music-tracks/database',
    '/api/music-tracks/clear-cache',
    '/api/cache',
    '/api/resolve-hgh-tracks',
    '/api/find-missing-feeds',
    '/api/resolve-missing-feeds',
    '/api/parse-feeds',
    '/api/playlist-cache',
    '/api/playlist/:path*',
    '/api/albums-fast',
  ],
};
