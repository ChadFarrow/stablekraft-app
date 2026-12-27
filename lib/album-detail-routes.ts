/**
 * Routes that render `app/album/[id]/AlbumDetailClient.tsx`.
 *
 * That page pins a kebab to the right edge of every track row, so the app's
 * floating button (`BackToTop`) must hide itself here — otherwise it lands on top
 * of one row's controls.
 *
 * Kept in one place because the predicate was once copy-pasted into two
 * components, and a copy-paste is exactly how `/sandbox/album` got missed.
 */
export function isAlbumDetailRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return (
    pathname === '/sandbox/album' ||
    pathname.startsWith('/sandbox/album/') ||
    pathname.startsWith('/album/') ||
    pathname.startsWith('/podcast/')
  );
}
