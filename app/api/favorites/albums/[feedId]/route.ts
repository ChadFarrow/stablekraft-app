import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getSessionIdFromRequest } from '@/lib/session-utils';
import { normalizePubkey } from '@/lib/nostr/normalize';
import { otherAccountResponse, requireUser } from '@/lib/auth/require-user';

/**
 * DELETE /api/favorites/albums/[feedId]
 * Remove an album from favorites
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ feedId: string }> }
) {
  try {
    let { feedId } = await params;
    // Decode URL-encoded feedId (in case it contains special characters)
    feedId = decodeURIComponent(feedId);
    
    const sessionId = getSessionIdFromRequest(request);
    const userId = requireUser(request, { write: true });
    const otherAccount = otherAccountResponse(request);
    if (otherAccount) return otherAccount;

    if (!sessionId && !userId) {
      return NextResponse.json(
        {
          success: false,
          error: 'Session ID or user ID required'
        },
        { status: 400 }
      );
    }

    // Build where clause - support both session and user
    const where: any = { feedId };
    if (userId) {
      where.userId = userId;
    } else if (sessionId) {
      where.sessionId = sessionId;
    }

    // Get the favorite first to retrieve nostrEventId before deleting
    const favorite = await prisma.favoriteAlbum.findFirst({
      where
    });

    if (!favorite) {
      return NextResponse.json(
        {
          success: false,
          error: 'Favorite not found'
        },
        { status: 404 }
      );
    }

    // Remove from favorites
    await prisma.favoriteAlbum.deleteMany({
      where
    });

    return NextResponse.json({
      success: true,
      message: 'Album removed from favorites',
      nostrEventId: favorite.nostrEventId || null
    });
  } catch (error) {
    console.error('Error removing album from favorites:', error);
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to remove album from favorites'
      },
      { status: 500 }
    );
  }
}

