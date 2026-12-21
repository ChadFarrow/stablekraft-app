import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { declaredGuidFields } from '@/lib/feeds/declared-guid';
import { prisma } from '@/lib/prisma';
import { parseRSSFeedWithSegments, calculateTrackOrder, ParsedItem, detectTrackMediaType, applyParsedItemFields, staleValueResetFor } from '@/lib/rss-parser-db';
import { channelPersonsFields } from '@/lib/feeds/channel-persons';
import { channelFundingFields } from '@/lib/feeds/channel-funding';
import { podcastBlockFields } from '@/lib/feeds/podcast-block';
import { preserveImageVersion } from '@/lib/feeds/image-version-url';
import { recordRefreshFailure, isWavlakeRefusalFor } from '@/lib/feeds/refresh-failure';
import { wavlakeGateRefusesNow } from '@/lib/wavlake-gate';
import { getPodcastIndexLastUpdateByGuid } from '@/lib/podcast-index-api';
import { nightlyPiCache } from '@/lib/feeds/pi-lastupdate-cache';
import { reportMovedFeed } from '@/lib/feeds/moved-feed-url';
import {
  BUDGET_SECONDS_DEFAULT,
  WAVLAKE_LOOKBACK_DAYS_DEFAULT,
  WAVLAKE_SPACING_MS_DEFAULT,
  categorizeReparseError,
  isWavlakeFeedUrl,
  planWavlakeLane,
  planWavlakeReread,
  reparseBaseWhere,
  rereadSpacingMs,
} from '@/lib/feeds/reparse-plan';
import { runWavlakeReread, type SplitChangeSample } from '@/lib/feeds/wavlake-reread';
import { summarizeSplit, valueSplitChanged } from '@/lib/feeds/value-split-diff';

/**
 * POST /api/admin/reparse-feeds
 * Bulk reparse feeds to detect new tracks (the nightly refresh-playlists.yml Step 2).
 *
 * Query parameters:
 * - type: 'album' | 'music' | 'publisher' | 'all' (default: 'album')
 * - maxAgeHours: Only reparse feeds older than X hours (default: 12)
 * - batchSize: Concurrent non-Wavlake feeds per batch (default: 5)
 * - limit: Max non-Wavlake feeds selected per call (default: 100)
 * - budgetSeconds: Start no new feed after this (default: 240). The answer then carries
 *   `remaining` > 0 and the caller calls again — Railway cuts a request at 300 s.
 * - wavlake: 'changed' (default) | 'skip' | 'all'
 * - wavlakeSpacingMs: Pause between two Wavlake fetches (default: 1500; never under 1500 with 'all')
 * - wavlakeLookbackDays: Catch-up window for Wavlake feeds whose last attempt failed (default: 60)
 *
 * `wavlake=all` is the weekly re-read (.github/workflows/reread-wavlake-weekly.yml): every
 * Wavlake feed not read within `maxAgeHours`, longest unread first, with no Podcast Index
 * check and no other host (lane 1 is skipped). Its own parameters:
 * - wavlakeLimit: Read at most this many feeds in this call (default: 0, no cap)
 * - refusedCalls: Calls in a row that Wavlake refused before this one (the workflow passes it)
 * A 429 or 503 ends the call and writes nothing on that feed; the answer says how long to wait
 * (`wavlake.waitSeconds`) or to stop (`wavlake.stopRun`). lib/feeds/wavlake-reread.ts.
 *
 * Wavlake feeds never join the parallel batches. lib/feeds/reparse-plan.ts says why,
 * and decides which of them are due.
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    const { searchParams } = new URL(request.url);
    const type = searchParams.get('type') || 'album';
    const maxAgeHours = parseInt(searchParams.get('maxAgeHours') || '12', 10);
    const batchSize = Math.max(1, parseInt(searchParams.get('batchSize') || '5', 10) || 5);
    const limit = parseInt(searchParams.get('limit') || '100', 10);
    const budgetMs = Math.max(0, Number(searchParams.get('budgetSeconds') ?? BUDGET_SECONDS_DEFAULT) || 0) * 1000;
    const wavlakeParam = searchParams.get('wavlake');
    const wavlakeMode = wavlakeParam === 'skip' ? 'skip' : wavlakeParam === 'all' ? 'all' : 'changed';
    // The weekly re-read reads Wavlake only, one feed at a time (lib/feeds/reparse-plan.ts).
    const rereadAll = wavlakeMode === 'all';
    const rereadLimit = Math.max(0, parseInt(searchParams.get('wavlakeLimit') || '0', 10) || 0);
    const refusedCalls = Math.max(0, parseInt(searchParams.get('refusedCalls') || '0', 10) || 0);
    const wavlakeSpacingMs = rereadAll
      ? rereadSpacingMs(searchParams.get('wavlakeSpacingMs') ?? WAVLAKE_SPACING_MS_DEFAULT)
      : Math.max(0, Number(searchParams.get('wavlakeSpacingMs') ?? WAVLAKE_SPACING_MS_DEFAULT) || 0);
    const lookbackMs = Math.max(0, Number(searchParams.get('wavlakeLookbackDays') ?? WAVLAKE_LOOKBACK_DAYS_DEFAULT) || 0) * 24 * 60 * 60 * 1000;
    const budgetLeft = () => Date.now() - startTime < budgetMs;

    console.log(`🔄 Starting bulk reparse: type=${type}, maxAgeHours=${maxAgeHours}, batchSize=${batchSize}, limit=${limit}, budget=${budgetMs / 1000}s, wavlake=${wavlakeMode}`);

    // Calculate cutoff time
    const cutoffTime = new Date(Date.now() - (maxAgeHours * 60 * 60 * 1000));
    const dueByAge = { OR: [{ lastFetched: null }, { lastFetched: { lt: cutoffTime } }] };
    const onWavlake = { originalUrl: { contains: 'wavlake.com', mode: 'insensitive' as const } };

    // Which feeds this type covers; never a hidden one (lib/feeds/reparse-plan.ts).
    const baseWhere = reparseBaseWhere(type);

    // v4vValue: the stored split, so a run can count the splits it changed (lib/feeds/value-split-diff.ts).
    const feedSelect = { id: true, title: true, originalUrl: true, type: true, lastFetched: true, image: true, guid: true, v4vValue: true } as const;

    // Lane 1 — every host but Wavlake: due by age, oldest first, in parallel batches.
    // The SQL filter is a coarse substring; isWavlakeFeedUrl is the real (dot-boundary) test.
    const hostsWhere = { AND: [baseWhere, dueByAge, { NOT: onWavlake }] };
    // Counted too, so `remaining` stays honest when `limit` is smaller than the due set.
    // The weekly re-read skips this lane: it is a Wavlake run of its own.
    const hostsDueTotal = rereadAll ? 0 : await prisma.feed.count({ where: hostsWhere });
    const hostFeeds = rereadAll ? [] : (await prisma.feed.findMany({
      where: hostsWhere,
      select: feedSelect,
      take: limit,
      orderBy: { lastFetched: 'asc' }, // Oldest first
    })).filter((f) => !isWavlakeFeedUrl(f.originalUrl));

    // Lane 2 — Wavlake: due by age is only the first gate; PI decides the rest.
    const wavlakeRows = await prisma.feed.findMany({
      where: { AND: [baseWhere, dueByAge, onWavlake] },
      select: { ...feedSelect, guid: true, lastError: true },
      orderBy: { lastFetched: 'asc' },
    });
    // A URL that merely CONTAINS "wavlake.com" belongs in lane 1.
    if (!rereadAll) for (const f of wavlakeRows) if (!isWavlakeFeedUrl(f.originalUrl) && hostFeeds.length < limit) hostFeeds.push(f);
    const wavlakeCandidates = wavlakeRows.filter((f) => isWavlakeFeedUrl(f.originalUrl));

    console.log(`📋 Found ${hostFeeds.length} non-Wavlake feeds due, ${wavlakeCandidates.length} Wavlake candidates`);

    // Lane 2's plan needs PI's `lastUpdateTime` for every Wavlake guid: ~140 calls of 25
    // and ~60 s. It runs BEFORE lane 1, so its time counts against `budgetSeconds` and
    // a call cannot pass Railway's 300 s cut, and once a night: the later calls of the
    // same run reuse it (lib/feeds/pi-lastupdate-cache.ts).
    const wavlake = {
      mode: wavlakeMode,
      candidates: wavlakeCandidates.length,
      due: 0,
      processed: 0,
      failed: 0,
      remaining: 0,
      noGuid: 0,
      notInPI: 0,
      piFound: 0,
      piError: undefined as string | undefined,
      // The nightly lane stops at Wavlake's first refusal (429/503, or the gate's own 429 in a cool-off).
      stoppedForRefusal: false,
      // The weekly re-read (`wavlake=all`) only; lib/feeds/wavlake-reread.ts says what each counts.
      reread: undefined as undefined | {
        read: number;
        unchanged: number;
        changed: number;
        splitsChanged: number;
        trackSplitsChanged: number;
        newTracks: number;
        failed: number;
        rateLimited429: number;
        unavailable503: number;
        wouldMove: number;
        stoppedFor?: 'budget' | 'rate-limited';
        waitSeconds: number;
        stopRun: boolean;
        splitChanges: SplitChangeSample[];
      },
    };
    let piLastUpdate: Map<string, number> | null = null;
    if (wavlakeMode === 'changed' && wavlakeCandidates.length > 0) {
      // Half the budget at most: one slow chunk can still add its 30 s timeout, and
      // lane 1 must keep its share. Past the deadline the lookup throws -> piError.
      const piDeadlineAt = startTime + Math.floor(budgetMs / 2);
      try {
        piLastUpdate = await nightlyPiCache.get(
          wavlakeCandidates.map((f) => f.guid || '').filter(Boolean),
          (guids) => getPodcastIndexLastUpdateByGuid(guids, { deadlineAt: piDeadlineAt }),
          Date.now()
        );
        wavlake.piFound = piLastUpdate.size;
      } catch (piErr) {
        // Never fall back to fetching Wavlake blind: that is the burst it refuses.
        wavlake.piError = piErr instanceof Error ? piErr.message : String(piErr);
        console.warn(`⚠️ Wavlake lane skipped — Podcast Index lookup failed: ${wavlake.piError}`);
      }
    }

    // Process stats
    const stats = {
      feedsProcessed: 0,
      newTracksAdded: 0,
      tracksUpdated: 0,
      feedsFailed: 0,
      // Wavlake feeds that redirect to the URL their own self link names (lib/feeds/moved-feed-url.ts).
      // Reported only: storing the new URL waits for Chad.
      wouldMove: 0
    };
    const errors: Array<{ feedId: string; title: string; url: string; error: string; errorType: string }> = [];
    const errorCounts: Record<string, number> = {};
    const record = (result: Awaited<ReturnType<typeof reparseSingleFeed>>) => {
      if (result.success) {
        stats.feedsProcessed++;
        stats.newTracksAdded += result.newTracks;
        stats.tracksUpdated += result.updatedTracks;
        if (result.wouldMove) stats.wouldMove++;
      } else {
        stats.feedsFailed++;
        const errorType = categorizeReparseError(result.error);
        errorCounts[errorType] = (errorCounts[errorType] || 0) + 1;
        errors.push({ feedId: result.feedId, title: result.title, url: result.url, error: result.error, errorType });
      }
    };

    // Lane 1: batches of `batchSize`, until done or the budget is spent.
    let hostsDone = 0;
    for (let i = 0; i < hostFeeds.length; i += batchSize) {
      if (!budgetLeft()) break;
      const batch = hostFeeds.slice(i, i + batchSize);
      console.log(`🔄 Processing batch ${i / batchSize + 1}/${Math.ceil(hostFeeds.length / batchSize)}`);
      const results = await Promise.all(batch.map(feed => reparseSingleFeed(feed)));
      results.forEach(record);
      hostsDone += batch.length;
      // Delay between batches (except after last batch)
      if (i + batchSize < hostFeeds.length) await delay(500);
    }
    const hostsRemaining = Math.max(hostFeeds.length, hostsDueTotal) - hostsDone;

    // Lane 2: the due Wavlake feeds one at a time, planned from the PI answer above.
    if (piLastUpdate) {
      const plan = planWavlakeLane(wavlakeCandidates, piLastUpdate, Date.now(), cutoffTime.getTime(), lookbackMs);
      wavlake.due = plan.due.length;
      wavlake.noGuid = plan.noGuid;
      wavlake.notInPI = plan.notInPI;
      if (plan.due.length > 0 && wavlakeGateRefusesNow()) {
        // An earlier call met a refusal and the gate still cools off: send nothing.
        wavlake.stoppedForRefusal = true;
        console.warn(`⚠️ Wavlake lane skipped: the Wavlake gate is cooling off; ${plan.due.length} feeds left for the next run`);
      }
      for (let i = 0; i < plan.due.length && !wavlake.stoppedForRefusal; i++) {
        if (!budgetLeft()) break;
        const result = await reparseSingleFeed(plan.due[i]);
        if (result.refused) {
          // Nothing was written; the feed stays due. Going on would only meet the cool-off.
          // The lane's first read went out with no cool-off before it, so Wavlake refused THIS
          // feed: record it (never hidden), so a feed Wavlake always refuses moves back instead of
          // stopping the lane at the same row every night. The weekly re-read reads it again.
          if (i === 0) {
            await recordRefreshFailure(prisma, plan.due[i].id, result.error, {
              keepStatus: true,
              recordRefusal: true,
              url: plan.due[i].originalUrl,
            });
          }
          wavlake.stoppedForRefusal = true;
          console.warn(`⚠️ Wavlake lane stopped: Wavlake refused (${result.error}); ${plan.due.length - i} feeds left for the next run`);
          break;
        }
        record(result);
        wavlake.processed++;
        if (!result.success) wavlake.failed++;
        if (i < plan.due.length - 1) await delay(wavlakeSpacingMs);
      }
      wavlake.remaining = wavlake.due - wavlake.processed;
    } else if (rereadAll) {
      // The weekly re-read: every due Wavlake feed, no PI check, one at a time.
      const allDue = planWavlakeReread(wavlakeCandidates);
      const due = rereadLimit > 0 ? allDue.slice(0, rereadLimit) : allDue;
      wavlake.due = allDue.length;
      const run = await runWavlakeReread(due, {
        deadlineAt: startTime + budgetMs,
        spacingMs: wavlakeSpacingMs,
        refusedCallsBefore: refusedCalls,
      }, {
        // A 429/503 writes nothing, so the feed stays first for the next call; keepRowOnRefusal keeps
        // every other failure from hiding a row.
        read: async (feed) => {
          const result = await reparseSingleFeed(feed, { keepRowOnRefusal: true });
          if (!result.refused) record(result);
          return result;
        },
        recordRefusal: async (feed, error) => {
          await recordRefreshFailure(prisma, feed.id, error, { keepStatus: true, recordRefusal: true, url: feed.originalUrl });
          record({ success: false, feedId: feed.id, title: feed.title || 'Unknown', url: feed.originalUrl, newTracks: 0, updatedTracks: 0, error });
        },
        sleep: delay,
        now: () => Date.now(),
      });
      wavlake.processed = run.processed;
      wavlake.failed = run.failed;
      wavlake.remaining = Math.max(0, allDue.length - run.processed);
      wavlake.reread = {
        read: run.read,
        unchanged: run.unchanged,
        changed: run.changed,
        splitsChanged: run.splitsChanged,
        trackSplitsChanged: run.trackSplitsChanged,
        newTracks: run.newTracks,
        failed: run.failed,
        rateLimited429: run.rateLimited429,
        unavailable503: run.unavailable503,
        wouldMove: run.wouldMove,
        stoppedFor: run.stoppedFor,
        waitSeconds: run.waitSeconds,
        stopRun: run.stopRun,
        splitChanges: run.splitChanges,
      };
      for (const c of run.splitChanges) {
        console.warn(`[wavlake-reread] split changed ${c.id}: ${c.from} -> ${c.to} (${c.tracks} track splits)`);
      }
      if (run.stoppedFor === 'rate-limited') {
        console.warn(`[wavlake-reread] Wavlake refused (429: ${run.rateLimited429}, 503: ${run.unavailable503}); ${run.stopRun ? 'run stops' : `wait ${run.waitSeconds}s`}`);
      }
    }

    // After a refusal the Wavlake feeds wait for the next night: counting them would make the
    // workflow call again (up to 12 times) only to meet the gate's cool-off.
    const remaining = hostsRemaining + (wavlake.stoppedForRefusal ? 0 : wavlake.remaining);
    const stoppedForBudget = remaining > 0 && wavlake.reread?.stoppedFor !== 'rate-limited' && !wavlake.stoppedForRefusal;
    const duration = ((Date.now() - startTime) / 1000).toFixed(1);

    // Log error summary
    if (Object.keys(errorCounts).length > 0) {
      console.warn(`⚠️ Error breakdown:`);
      for (const [type, count] of Object.entries(errorCounts).sort((a, b) => b[1] - a[1])) {
        console.warn(`   ${type}: ${count}`);
      }
    }

    console.warn(`✅ Bulk reparse completed in ${duration}s: ${stats.feedsProcessed} feeds processed, ${stats.newTracksAdded} new tracks added, ${stats.feedsFailed} failed, ${remaining} remaining (Wavlake: ${wavlake.processed}/${wavlake.due} due of ${wavlake.candidates})`);
    const rr = wavlake.reread;
    if (rr) {
      console.warn(`[wavlake-reread] read ${rr.read}, unchanged ${rr.unchanged}, changed ${rr.changed}, splits changed ${rr.splitsChanged} (${rr.trackSplitsChanged} tracks), new tracks ${rr.newTracks}, failed ${rr.failed}, 429 ${rr.rateLimited429}, 503 ${rr.unavailable503}, would move ${rr.wouldMove}`);
    }

    return NextResponse.json({
      success: true,
      message: stats.feedsProcessed + stats.feedsFailed === 0 && remaining === 0 ? 'No feeds need reparsing' : `Reparsed ${stats.feedsProcessed} feeds`,
      stats,
      remaining,
      stoppedForBudget,
      wavlake,
      errorSummary: Object.keys(errorCounts).length > 0 ? errorCounts : undefined,
      errors: errors.length > 0 ? errors.slice(0, 50) : undefined, // Limit to first 50 errors
      duration: `${duration}s`
    });

  } catch (error) {
    console.error('Error in bulk reparse:', error);
    return NextResponse.json(
      {
        error: 'Failed to reparse feeds',
        message: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
}

/**
 * Reparse a single feed and return results
 */
async function reparseSingleFeed(feed: {
  id: string;
  title: string | null;
  originalUrl: string;
  type: string | null;
  image: string | null;
  guid: string | null;
  v4vValue?: unknown;
}, opts: {
  /** The weekly re-read: no failure hides a row (lib/feeds/refresh-failure.ts `keepStatus`). A 429/503
   *  writes nothing on any run (`recordRefreshFailure`), and comes back as `refused`. */
  keepRowOnRefusal?: boolean;
} = {}): Promise<{
  success: boolean;
  refused?: boolean;
  wouldMove?: boolean;
  feedId: string;
  title: string;
  url: string;
  newTracks: number;
  updatedTracks: number;
  feedSplitChanged?: boolean;
  trackSplitsChanged?: number;
  splitFrom?: string;
  splitTo?: string;
  error: string;
}> {
  const feedTitle = feed.title || 'Unknown';
  const feedUrl = feed.originalUrl;

  try {
    // Parse the RSS feed from the original URL
    let parsedFeed;
    try {
      parsedFeed = await parseRSSFeedWithSegments(feed.originalUrl);
    } catch (parseError) {
      const errorMessage = parseError instanceof Error ? parseError.message : 'Unknown parsing error';

      // A refused feed is left untouched (recordRefreshFailure writes nothing for a 429/503):
      // `lastFetched` is the cursor, and a written refusal would skip the feed. `refused` tells
      // the Wavlake lanes to stop: every later Wavlake request would meet the gate's cool-off.
      if (isWavlakeRefusalFor(feed.originalUrl, errorMessage)) {
        return { success: false, refused: true, feedId: feed.id, title: feedTitle, url: feedUrl, newTracks: 0, updatedTracks: 0, error: errorMessage };
      }

      // Record the error; a feed with tracks stays visible (lib/feeds/refresh-failure.ts), and
      // in the weekly re-read every feed does: it reads each Wavlake publisher, which has none.
      await recordRefreshFailure(prisma, feed.id, errorMessage, { keepStatus: opts.keepRowOnRefusal, url: feed.originalUrl });

      return {
        success: false,
        feedId: feed.id,
        title: feedTitle,
        url: feedUrl,
        newTracks: 0,
        updatedTracks: 0,
        error: errorMessage
      };
    }

    // Before the update writes the parsed guid: compare the feed's guid with the row's as stored.
    const moved = await reportMovedFeed(prisma, feed, parsedFeed);

    // Update feed metadata
    await prisma.feed.update({
      where: { id: feed.id },
      data: {
        title: parsedFeed.title,
        description: parsedFeed.description,
        artist: parsedFeed.artist,
        // Keep our version (lib/feeds/image-version.ts): this nightly path does not ask
        // the image host, and writing the plain URL would strip it every night.
        image: preserveImageVersion(parsedFeed.image, feed.image),
        language: parsedFeed.language,
        category: parsedFeed.category,
        podcastCategories: parsedFeed.podcastCategories || [],
        explicit: parsedFeed.explicit,
        ...(await declaredGuidFields(prisma, feed, parsedFeed.podcastGuid)),
        ...(parsedFeed.medium && { medium: parsedFeed.medium.toLowerCase() }),
        ...(parsedFeed.podcastImages && { podcastImages: parsedFeed.podcastImages as any }),
        ...channelPersonsFields(parsedFeed),
        ...channelFundingFields(parsedFeed),
        ...podcastBlockFields(parsedFeed),
        lastFetched: new Date(),
        status: 'active',
        lastError: null,
        updatedAt: new Date()
      }
    });

    // Get existing tracks to update their order
    const existingTracks = await prisma.track.findMany({
      where: { feedId: feed.id },
      select: { id: true, guid: true, title: true, audioUrl: true, v4vValue: true }
    });

    const existingGuids = new Set(existingTracks.map(t => t.guid).filter(Boolean));

    // Create a map of all parsed items by GUID for order lookup
    const parsedItemsByGuid = new Map<string | undefined, { item: ParsedItem; order: number }>(
      parsedFeed.items.map((item, index) => [item.guid, {
        item,
        order: item.episode ? calculateTrackOrder(item.episode, item.season) : index + 1
      }])
    );

    // Update trackOrder AND v4v data for ALL existing tracks
    const updatePromises: Promise<unknown>[] = [];
    let tracksUpdated = 0;
    // Report only: how many tracks now pay other rows (lib/feeds/value-split-diff.ts).
    let trackSplitsChanged = 0;

    for (const track of existingTracks) {
      let order: number | null = null;
      let matchedItem: typeof parsedFeed.items[0] | null = null;

      // First try to match by GUID
      if (track.guid) {
        const parsedData = parsedItemsByGuid.get(track.guid);
        if (parsedData) {
          order = parsedData.order;
          matchedItem = parsedData.item;
        }
      }

      // If no GUID match, try to match by title and audioUrl
      if (order === null && track.title && track.audioUrl) {
        const matchingIndex = parsedFeed.items.findIndex(item =>
          (item.title === track.title && item.audioUrl === track.audioUrl) ||
          item.audioUrl === track.audioUrl
        );
        if (matchingIndex >= 0) {
          matchedItem = parsedFeed.items[matchingIndex];
          order = matchedItem.episode
            ? calculateTrackOrder(matchedItem.episode, matchedItem.season)
            : matchingIndex + 1;
        }
      }

      if (order !== null) {
        const updateData: Record<string, unknown> = {
          trackOrder: order,
          podcastCategories: parsedFeed.podcastCategories || []
        };

        // Update v4v data, chapters, VTS, and media metadata from the parsed feed item
        // A Wavlake feed that moved its split from each item to the channel: the track's old
        // split must go, or every boost keeps paying it (lib/rss-parser-db.ts, shouldResetStaleValue).
        applyParsedItemFields(updateData, matchedItem, {
          resetStaleValue: staleValueResetFor(
            parsedFeed,
            feed.originalUrl,
            track.v4vValue,
            `${feed.id}/${track.guid || track.id}`
          ),
        });
        if ('v4vValue' in updateData) {
          const written = updateData.v4vValue === Prisma.DbNull ? null : updateData.v4vValue;
          if (valueSplitChanged(track.v4vValue, written)) trackSplitsChanged++;
        }
        if (matchedItem) {
          if (matchedItem.mimeType) {
            updateData.mimeType = matchedItem.mimeType;
          }
          if (matchedItem.alternateEnclosures?.length) {
            updateData.alternateEnclosures = JSON.parse(JSON.stringify(matchedItem.alternateEnclosures));
          }
          updateData.mediaType = detectTrackMediaType(matchedItem);
        }

        updatePromises.push(
          prisma.track.update({
            where: { id: track.id },
            data: updateData
          })
        );
        tracksUpdated++;
      }
    }

    if (updatePromises.length > 0) {
      await Promise.all(updatePromises);
    }

    // Update feed-level v4v data if present
    const feedValueWritten = Boolean(parsedFeed.v4vRecipient || parsedFeed.v4vValue) && parsedFeed.v4vValue !== undefined;
    const feedSplitChanged = feedValueWritten && valueSplitChanged(feed.v4vValue, parsedFeed.v4vValue);
    if (parsedFeed.v4vRecipient || parsedFeed.v4vValue) {
      await prisma.feed.update({
        where: { id: feed.id },
        data: {
          v4vRecipient: parsedFeed.v4vRecipient,
          v4vValue: parsedFeed.v4vValue
        }
      });
    }

    // Filter out tracks that already exist
    const newItems = parsedFeed.items.filter(item =>
      !item.guid || !existingGuids.has(item.guid)
    );

    // Add new tracks with proper trackOrder
    let newTracksAdded = 0;
    if (newItems.length > 0) {
      const maxOrder = Math.max(
        ...Array.from(parsedItemsByGuid.values()).map(p => p.order),
        0
      );

      const tracksData = newItems.map((item, index) => {
        let order: number;
        if (item.episode) {
          order = calculateTrackOrder(item.episode, item.season);
        } else {
          const fullIndex = parsedFeed.items.findIndex(i =>
            i.guid === item.guid ||
            (i.title === item.title && i.audioUrl === item.audioUrl)
          );
          order = fullIndex >= 0 ? fullIndex + 1 : maxOrder + index + 1;
        }

        return {
          id: `${feed.id}-${item.guid || `track-${index}-${Date.now()}`}`,
          feedId: feed.id,
          guid: item.guid,
          title: item.title,
          subtitle: item.subtitle,
          description: item.description,
          artist: item.artist,
          audioUrl: item.audioUrl,
          mediaType: detectTrackMediaType(item),
          mimeType: item.mimeType,
          alternateEnclosures: item.alternateEnclosures ? JSON.parse(JSON.stringify(item.alternateEnclosures)) : undefined,
          duration: item.duration,
          explicit: item.explicit,
          image: preserveImageVersion(item.image, feed.image),
          publishedAt: item.publishedAt,
          itunesAuthor: item.itunesAuthor,
          itunesSummary: item.itunesSummary,
          itunesImage: item.itunesImage,
          itunesDuration: item.itunesDuration,
          itunesKeywords: item.itunesKeywords || [],
          itunesCategories: item.itunesCategories || [],
          podcastCategories: parsedFeed.podcastCategories || [],
          v4vRecipient: item.v4vRecipient,
          v4vValue: item.v4vValue,
          startTime: item.startTime,
          endTime: item.endTime,
          chaptersUrl: item.chaptersUrl,
          chapters: item.chapters || undefined,
          valueTimeSplits: item.valueTimeSplits || undefined,
          trackOrder: order,
          updatedAt: new Date()
        };
      });

      await prisma.track.createMany({
        data: tracksData,
        skipDuplicates: true
      });

      newTracksAdded = newItems.length;
      console.log(`  ✅ ${feedTitle}: +${newTracksAdded} new tracks`);
    }

    return {
      success: true,
      feedId: feed.id,
      title: feedTitle,
      url: feedUrl,
      newTracks: newTracksAdded,
      updatedTracks: tracksUpdated,
      wouldMove: Boolean(moved),
      feedSplitChanged,
      trackSplitsChanged,
      splitFrom: summarizeSplit(feed.v4vValue),
      splitTo: summarizeSplit(feedValueWritten ? parsedFeed.v4vValue : feed.v4vValue),
      error: ''
    };

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error(`  ❌ ${feedTitle} (${feedUrl}): ${errorMessage}`);

    // Try to record the error; a feed with tracks stays visible
    try {
      await recordRefreshFailure(prisma, feed.id, errorMessage, { keepStatus: opts.keepRowOnRefusal, url: feed.originalUrl });
    } catch {
      // Ignore secondary errors
    }

    return {
      success: false,
      feedId: feed.id,
      title: feedTitle,
      url: feedUrl,
      newTracks: 0,
      updatedTracks: 0,
      error: errorMessage
    };
  }
}


/**
 * Helper function to delay execution
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
