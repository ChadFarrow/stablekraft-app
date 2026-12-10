import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { MusicTrackParser } from '@/lib/music-track-parser';
import { createErrorLogger } from '@/lib/error-utils';
import { Prisma } from '@prisma/client';
import { buildDatabaseStats, createTtlMemo, recentSince, STATS_TTL_MS } from '@/lib/music-tracks/database-stats';
import { parsePagination } from '@/lib/music-tracks/pagination';
import { pickTrackUpdates } from '@/lib/music-tracks/track-updates';
import { createRouteLimiter, enforceRateLimit } from '@/lib/rate-limit-guard';

const logger = createErrorLogger('MusicTracksDatabaseAPI');

/** The "V4V Only" filter. The "V4V Segments" count reads the same clause. */
const HAS_V4V_WHERE = { v4vValue: { not: Prisma.JsonNull } };

/**
 * The `statistics` block the /music-tracks page renders (V4VMusicTrackList).
 * Counted at most once a minute per server; POST asks for a fresh count.
 */
const readDatabaseStats = createTtlMemo(async () => {
  const [totalTracks, totalFeeds, tracksWithV4V, recentTracks] = await Promise.all([
    prisma.track.count(),
    prisma.feed.count(),
    prisma.track.count({ where: HAS_V4V_WHERE }),
    prisma.track.count({ where: { createdAt: { gte: recentSince(Date.now()) } } }),
  ]);
  return buildDatabaseStats({ totalTracks, totalFeeds, tracksWithV4V, recentTracks });
}, STATS_TTL_MS);

/**
 * GET is open and each call runs a search, a count and (once a minute) four table
 * counts. The page loads it once per filter or page change. Log mode unless
 * RATE_LIMIT_MODE=enforce (docs/backend-guards.md).
 */
const limiter = createRouteLimiter(60);

export async function GET(request: NextRequest) {
  const limited = enforceRateLimit(limiter, request.headers, 'music-tracks-database');
  if (limited) return limited;

  try {
    const { searchParams } = new URL(request.url);
    
    // Get query parameters
    const artist = searchParams.get('artist');
    const title = searchParams.get('title');
    const feedId = searchParams.get('feedId');
    const episodeId = searchParams.get('episodeId');
    const source = searchParams.get('source') as any;
    const hasV4VData = searchParams.get('hasV4VData');
    const mediaType = searchParams.get('mediaType');
    // Clamped: pageSize at most MAX_PAGE_SIZE (100), page at least 1 (lib/music-tracks/pagination.ts).
    const { page, pageSize, skip } = parsePagination(searchParams);

    // A read only. The admin gate lets GET through on this path
    // (lib/admin-route-policy.ts), so extraction — which fetches a caller's feed
    // and creates Feed and Track rows — lives on POST `extractAndStore` alone.

    // Build Prisma where clause
    const where: any = {};
    
    if (artist) {
      where.artist = { contains: artist, mode: 'insensitive' };
    }
    
    if (title) {
      where.title = { contains: title, mode: 'insensitive' };
    }
    
    if (feedId) {
      where.feedId = feedId;
    }
    
    // Note: episodeId might map to guid field, but since it's not guaranteed,
    // we'll filter by guid if episodeId is provided
    if (episodeId) {
      where.guid = episodeId;
    }
    
    // Note: source is not in Track schema, skip this filter
    // Source information can be derived from Feed.type if needed
    
    if (hasV4VData !== null && hasV4VData === 'true') {
      Object.assign(where, HAS_V4V_WHERE);
    }

    if (mediaType && mediaType !== 'all') {
      where.mediaType = mediaType;
    }

    logger.info('Searching tracks with filters', { where, page, pageSize });

    // Search tracks with Prisma
    let tracks, total;
    try {
      [tracks, total] = await Promise.all([
        prisma.track.findMany({
          where,
          skip,
          take: pageSize,
          orderBy: { publishedAt: 'desc' },
          include: {
            Feed: {
              select: {
                id: true,
                title: true,
                artist: true,
                type: true,
                image: true
              }
            }
          }
        }),
        prisma.track.count({ where })
      ]);
      
      logger.info('Search completed successfully', { 
        total, 
        page,
        pageSize 
      });
    } catch (searchError) {
      logger.error('Search failed', { error: (searchError as Error).message });
      throw searchError;
    }
    
    let stats;
    try {
      stats = await readDatabaseStats();
      logger.info('Statistics retrieved successfully', { stats });
    } catch (statsError) {
      logger.error('Statistics failed', { error: (statsError as Error).message });
      throw statsError;
    }

    return NextResponse.json({
      success: true,
      data: {
        tracks,
        pagination: {
          total,
          page,
          pageSize,
          totalPages: Math.ceil(total / pageSize)
        },
        filters: where,
        statistics: stats
      }
    });

  } catch (error) {
    // Enhanced error handling
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    const errorStack = error instanceof Error ? error.stack : undefined;
    
    logger.error('Music tracks database API failed', { 
      error: errorMessage,
      stack: errorStack,
      url: request.url
    });
    
    return NextResponse.json(
      {
        error: 'Failed to fetch music tracks',
        timestamp: new Date().toISOString()
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { action, data } = body;

    switch (action) {
      case 'extractAndStore':
        const { feedUrls } = data;
        if (!feedUrls || !Array.isArray(feedUrls)) {
          return NextResponse.json(
            { error: 'feedUrls array is required' },
            { status: 400 }
          );
        }

        const results = [];
        const errors = [];

        for (const feedUrl of feedUrls) {
          try {
            logger.info('Extracting tracks from feed', { feedUrl });
            
            const result = await MusicTrackParser.extractMusicTracks(feedUrl);
            
            // Find or create feed in Prisma
            let feed = await prisma.feed.findFirst({
              where: { originalUrl: feedUrl }
            });
            
            if (!feed) {
              feed = await prisma.feed.create({
                data: {
                  id: `feed-${Date.now()}`,
                  title: 'Extracted Feed',
                  originalUrl: feedUrl,
                  type: 'album',
                  status: 'active',
                  updatedAt: new Date()
                }
              });
            }
            
            // Store tracks in Prisma database
            const storedTracks = [];
            for (const track of result.tracks) {
              try {
                const trackData: any = {
                  id: track.id || `track-${Date.now()}-${Math.random()}`,
                  feedId: feed.id,
                  title: track.title,
                  artist: track.artist || null,
                  album: null,
                  audioUrl: track.audioUrl || '',
                  startTime: track.startTime || null,
                  endTime: track.endTime || null,
                  duration: Math.round(track.duration) || null,
                  image: track.image || null,
                  description: track.description || null,
                  guid: track.episodeId || null,
                  publishedAt: track.episodeDate || null,
                  v4vValue: track.valueForValue ? {
                    lightningAddress: track.valueForValue.lightningAddress,
                    suggestedAmount: track.valueForValue.suggestedAmount,
                    customKey: track.valueForValue.customKey,
                    customValue: track.valueForValue.customValue,
                    remotePercentage: track.valueForValue.remotePercentage,
                    feedGuid: track.valueForValue.feedGuid,
                    itemGuid: track.valueForValue.itemGuid
                  } : null
                };
                
                const storedTrack = await prisma.track.create({
                  data: trackData
                });
                storedTracks.push(storedTrack);
              } catch (error) {
                logger.warn('Failed to store track', { trackId: track.id, error: (error as Error).message });
              }
            }

            // Note: Extraction results are not stored in Prisma schema

            results.push({
              feedUrl,
              success: true,
              tracksStored: storedTracks.length,
              totalTracks: result.tracks.length,
              relatedFeeds: result.relatedFeeds.length
            });

          } catch (error) {
            errors.push({
              feedUrl,
              error: error instanceof Error ? error.message : 'Unknown error'
            });
          }
        }

        return NextResponse.json({
          success: true,
          summary: {
            totalFeeds: feedUrls.length,
            successfulFeeds: results.length,
            failedFeeds: errors.length,
            totalTracksStored: results.reduce((sum, r) => sum + r.tracksStored, 0)
          },
          results,
          errors,
          statistics: await readDatabaseStats({ fresh: true })
        });

      case 'updateTrack':
        const { trackId, updates } = data;
        if (typeof trackId !== 'string' || !trackId || !updates) {
          return NextResponse.json(
            { error: 'trackId and updates are required' },
            { status: 400 }
          );
        }

        // Only the display fields, each type-checked; never the request's object as it
        // came (lib/music-tracks/track-updates.ts).
        const picked = pickTrackUpdates(updates);
        if (!picked.ok) {
          return NextResponse.json({ error: picked.error }, { status: 400 });
        }

        try {
          const updatedTrack = await prisma.track.update({
            where: { id: trackId },
            data: { ...picked.data, updatedAt: new Date() },
            include: {
              Feed: {
                select: {
                  id: true,
                  title: true,
                  artist: true,
                  type: true
                }
              }
            }
          });

          return NextResponse.json({
            success: true,
            data: updatedTrack
          });
        } catch (error) {
          if ((error as any).code === 'P2025') {
            return NextResponse.json(
              { error: 'Track not found' },
              { status: 404 }
            );
          }
          throw error;
        }

      default:
        return NextResponse.json(
          { error: 'Invalid action' },
          { status: 400 }
        );
    }

  } catch (error) {
    logger.error('Music tracks database POST failed', { error: (error as Error).message });

    return NextResponse.json(
      {
        error: 'Failed to process request'
      },
      { status: 500 }
    );
  }
}