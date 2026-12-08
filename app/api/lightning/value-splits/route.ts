import { NextRequest, NextResponse } from 'next/server';
import { createErrorLogger } from '@/lib/error-utils';
import { prisma } from '@/lib/prisma';
import { podcastIndexAPI } from '@/lib/podcast-index-api';
import { detectRecipientType, valueSplitRecipients } from '@/lib/lightning/value-split-recipients';

const logger = createErrorLogger('ValueSplitsAPI');

function successResponse(recipients: any[], artistName: string) {
  return NextResponse.json({
    success: true,
    data: { type: 'lightning', method: 'keysend', recipients },
    artistName
  });
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const feedGuid = searchParams.get('feedGuid');
    const itemGuid = searchParams.get('itemGuid');
    const trackId = searchParams.get('trackId');
    const chapterTitle = searchParams.get('chapterTitle');

    logger.info('Fetching value splits', { feedGuid, itemGuid, trackId });

    let matchingFeed: any = null;
    let matchingTrack: any = null;

    // First try to find by specific track if itemGuid provided
    if (itemGuid) {
      // If feedGuid provided, find track in that specific feed first
      if (feedGuid) {
        const feed = await prisma.feed.findFirst({
          where: { OR: [{ guid: feedGuid }, { id: feedGuid }] }
        });
        if (feed) {
          matchingTrack = await prisma.track.findFirst({
            where: { guid: itemGuid, feedId: feed.id },
            include: { Feed: true }
          });

          // Validate against chapter title to detect GUID collisions
          // Chapter titles are typically "Track Title by Artist"
          if (matchingTrack && chapterTitle) {
            const trackTitle = (matchingTrack.title || '').toLowerCase();
            const feedArtist = (matchingTrack.Feed?.artist || '').toLowerCase();
            const chapter = chapterTitle.toLowerCase();
            // If neither the track title nor feed artist appear in the chapter title,
            // this is likely a GUID collision — discard the match
            if (trackTitle && !chapter.includes(trackTitle.substring(0, 10)) &&
                feedArtist && !chapter.includes(feedArtist.substring(0, 6))) {
              logger.warn('GUID collision detected — DB match does not match chapter context', {
                dbTrack: matchingTrack.title,
                dbArtist: matchingTrack.Feed?.artist,
                chapterTitle
              });
              matchingTrack = null;
            }
          }
        }
      }
      // Fallback: find by itemGuid alone (only if no feedGuid was provided,
      // otherwise we'd risk matching a different track in a different feed)
      if (!matchingTrack && !feedGuid) {
        matchingTrack = await prisma.track.findFirst({
          where: { guid: itemGuid },
          include: { Feed: true }
        });
      }

      if (matchingTrack) {
        matchingFeed = matchingTrack.Feed;

        // Check if track has its own V4V data
        if (matchingTrack.v4vValue) {
          try {
            const trackV4V = typeof matchingTrack.v4vValue === 'string'
              ? JSON.parse(matchingTrack.v4vValue)
              : matchingTrack.v4vValue;
            // Only the rows the fee rule pays (no Podcast Index 1% on top); none left: next source.
            const fallbackName = matchingFeed?.artist || 'Unknown';
            const recipients = valueSplitRecipients(trackV4V.recipients, fallbackName);
            if (recipients.length > 0) {
              logger.info('Found track-specific value splits', { itemGuid, recipientsCount: recipients.length });
              return successResponse(recipients, matchingTrack?.artist || fallbackName);
            }
          } catch (parseError) {
            logger.warn('Failed to parse track V4V data', { itemGuid, error: parseError });
          }
        }
      }
    }

    // Find feed by feedGuid or trackId
    if (!matchingFeed) {
      if (feedGuid) {
        matchingFeed = await prisma.feed.findFirst({
          where: { id: feedGuid }
        });
      }

      // If no feedGuid provided, try to find by trackId pattern
      if (!matchingFeed && trackId) {
        const trackIdParts = trackId.split('-');
        if (trackIdParts.length >= 2) {
          const possibleFeedGuid = trackIdParts[1];
          matchingFeed = await prisma.feed.findFirst({
            where: { id: possibleFeedGuid }
          });
        }
      }
    }

    // Check if feed has V4V data
    if (matchingFeed?.v4vValue) {
      try {
        const feedV4V = typeof matchingFeed.v4vValue === 'string'
          ? JSON.parse(matchingFeed.v4vValue)
          : matchingFeed.v4vValue;
        const fallbackName = matchingFeed.artist || 'Unknown';
        const recipients = valueSplitRecipients(feedV4V.recipients, fallbackName);
        if (recipients.length > 0) {
          logger.info('Found feed-level value splits', { feedGuid: matchingFeed.id, recipientsCount: recipients.length });
          return successResponse(recipients, matchingTrack?.artist || fallbackName);
        }
      } catch (parseError) {
        logger.warn('Failed to parse feed V4V data', { feedGuid: matchingFeed.id, error: parseError });
      }
    }

    // Check for simple lightning address fallback
    const lightningAddress = matchingTrack?.v4vRecipient || matchingFeed?.v4vRecipient;
    if (lightningAddress) {
      const recipients = [{
        name: matchingFeed?.artist || 'Unknown Artist',
        type: detectRecipientType(lightningAddress),
        address: lightningAddress,
        split: 100,
        fee: false
      }];
      logger.info('Found lightning address fallback', { lightningAddress, feedGuid: matchingFeed?.id });
      return successResponse(recipients, matchingTrack?.artist || matchingFeed?.artist);
    }

    // Fallback: try Podcast Index API for feeds/tracks not in our DB
    if (feedGuid && itemGuid) {
      try {
        const episode = await podcastIndexAPI.getEpisodeByGuid(feedGuid, itemGuid);
        const fallbackName = episode?.feedTitle || 'Unknown';
        // A live Podcast Index lookup: its own 1% row is paid here, and only here (Chad, 2026-12-08:
        // "I only want to pay that 1% if we're actually using the API in real time").
        const recipients = valueSplitRecipients(episode?.value?.destinations, fallbackName, { podcastIndexFee: true });
        if (recipients.length > 0) {
          logger.info('Found value splits via Podcast Index API', { feedGuid, itemGuid, recipientsCount: recipients.length });
          return successResponse(recipients, episode?.feedTitle || fallbackName);
        }
      } catch (piError) {
        logger.warn('Podcast Index API fallback failed', { feedGuid, itemGuid, error: (piError as Error).message });
      }
    }

    logger.info('No value splits found', { feedGuid, itemGuid, trackId });
    return successResponse([], '');

  } catch (error) {
    logger.error('Error fetching value splits', { error: (error as Error).message });
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Internal server error'
    }, { status: 500 });
  }
}
