import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getSessionIdFromRequest } from '@/lib/session-utils';
import { normalizePubkey } from '@/lib/nostr/normalize';
import { otherAccountResponse, requireUser } from '@/lib/auth/require-user';

/**
 * GET /api/favorites/unpublished-count
 * Get count of favorites that haven't been published to Nostr yet
 */
export async function GET(request: NextRequest) {
  try {
    const sessionId = getSessionIdFromRequest(request);
    const userId = requireUser(request);
    const otherAccount = otherAccountResponse(request);
    if (otherAccount) return otherAccount;

    if (!userId) {
      return NextResponse.json({
        success: false,
        error: 'User must be authenticated with Nostr'
      }, { status: 401 });
    }

    // Count all tracks
    const totalTracks = await prisma.favoriteTrack.count({
      where: { userId }
    });

    // Count tracks where nostrEventId is null
    const unpublishedTracks = await prisma.favoriteTrack.count({
      where: {
        userId,
        nostrEventId: null
      }
    });

    // Count tracks that need NIP-51 republishing (published but not in NIP-51 format)
    const needsRepublishTracks = await prisma.favoriteTrack.count({
      where: {
        userId,
        nostrEventId: { not: null },
        nip51Format: false
      }
    });

    // Count all albums
    const totalAlbums = await prisma.favoriteAlbum.count({
      where: { userId }
    });

    // Count albums where nostrEventId is null
    const unpublishedAlbums = await prisma.favoriteAlbum.count({
      where: {
        userId,
        nostrEventId: null
      }
    });

    // Count albums that need NIP-51 republishing (exclude publisher favorites)
    const needsRepublishAlbums = await prisma.favoriteAlbum.count({
      where: {
        userId,
        nostrEventId: { not: null },
        nip51Format: false,
        type: { not: 'publisher' }
      }
    });

    return NextResponse.json({
      success: true,
      unpublished: {
        tracks: unpublishedTracks,
        albums: unpublishedAlbums,
        total: unpublishedTracks + unpublishedAlbums
      },
      needsRepublish: {
        tracks: needsRepublishTracks,
        albums: needsRepublishAlbums,
        total: needsRepublishTracks + needsRepublishAlbums
      },
      total: totalTracks + totalAlbums
    });
  } catch (error) {
    console.error('Error getting unpublished favorites count:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to get unpublished count' },
      { status: 500 }
    );
  }
}
