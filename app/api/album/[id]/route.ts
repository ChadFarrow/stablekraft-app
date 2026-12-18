import { NextRequest } from 'next/server';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: albumId } = await params;

  // Redirect to the correct plural endpoint. A relative Location, not `new URL(..., request.url)`:
  // in the production container request.url has the bind address, so it sent https://0.0.0.0:8080.
  return new Response(null, {
    status: 301,
    headers: { Location: `/api/albums/${encodeURIComponent(albumId)}` },
  });
}
