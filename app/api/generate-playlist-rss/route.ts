import { NextRequest, NextResponse } from 'next/server';
import { safeFetch, readCappedText, MAX_FEED_BYTES } from '@/lib/safe-fetch';
import { MusicTrackParser } from '@/lib/music-track-parser';
import { XMLParser } from 'fast-xml-parser';
import { PODCAST_NS, buildMinimalPlaylistXml, escapeXml } from '@/lib/playlist/musicl-feed';
import { checkMinimalPlaylistIds, podcastGuidFromUrl, type CheckedPlaylistIds } from '@/lib/playlist/musicl-guid';
import { USER_AGENT } from '@/lib/user-agent';
import { createRouteLimiter, enforceRateLimit } from '@/lib/rate-limit-guard';

/**
 * GET and POST are open, and one call fetches the caller's feed and the chapters file of
 * each of its items. The export page calls GET twice per load. Log mode unless
 * RATE_LIMIT_MODE=enforce (docs/backend-guards.md). One limiter for both, so a caller
 * cannot step around the GET's limit with a POST. A POST with `fast: true` (the playlist
 * maker page) reads the feed once and fetches nothing else, so it is not counted.
 */
const limiter = createRouteLimiter(30);

export async function GET(request: NextRequest) {
  const limited = enforceRateLimit(limiter, request.headers, 'generate-playlist-rss');
  if (limited) return limited;

  try {
    const searchParams = request.nextUrl.searchParams;
    const feedUrl = searchParams.get('feedUrl') || 'https://www.doerfelverse.com/feeds/intothedoerfelverse.xml';
    const format = searchParams.get('format') || 'rss'; // 'rss' or 'json'
    const template = (searchParams.get('template') || 'default').toLowerCase(); // 'default' | 'minimal'
    // Optional overrides for minimal template
    const overrideTitle = searchParams.get('title');
    const overrideDescription = searchParams.get('description');
    const overrideLink = searchParams.get('link');
    const overrideImageUrl = searchParams.get('imageUrl');
    const overrideAuthor = searchParams.get('author');
    const overrideGuid = searchParams.get('guid');
    const overridePlaylistFeedUrl = searchParams.get('playlistFeedUrl');

    // The guid check needs nothing from the source feed, so it runs before the
    // parse (which takes ~23 s for a large show): a refusal is immediate.
    let ids: CheckedPlaylistIds | null = null;
    if (template === 'minimal') {
      const checked = checkMinimalPlaylistIds({ guid: overrideGuid, playlistFeedUrl: overridePlaylistFeedUrl });
      if (!checked.ok) return NextResponse.json({ error: checked.error, field: checked.field }, { status: 400 });
      ids = checked;
    }

    // Extract music tracks from the feed
    const result = await MusicTrackParser.extractMusicTracks(feedUrl);
    
    // Filter for V4V tracks with remoteItem references
    const v4vTracks = result.tracks.filter(track => 
      track.source === 'value-split' && 
      track.valueForValue?.feedGuid && 
      track.valueForValue?.itemGuid
    );
    
    // Group tracks by episode for better organization
    const tracksByEpisode = v4vTracks.reduce((acc, track) => {
      if (!acc[track.episodeTitle]) {
        acc[track.episodeTitle] = [];
      }
      acc[track.episodeTitle].push(track);
      return acc;
    }, {} as Record<string, typeof v4vTracks>);
    
    // Generate RSS XML
    let rssXml: string;
    if (ids) {
      rssXml = generateMinimalPlaylistRSS(v4vTracks, {
        title: overrideTitle,
        description: overrideDescription,
        link: overrideLink,
        imageUrl: overrideImageUrl,
        author: overrideAuthor,
        guid: ids.guid,
      });
    } else {
      rssXml = generatePlaylistRSS(tracksByEpisode, feedUrl);
    }
    
    if (format === 'json') {
      return NextResponse.json({
        success: true,
        totalTracks: v4vTracks.length,
        episodeCount: Object.keys(tracksByEpisode).length,
        tracks: v4vTracks
      });
    }
    
    // Return RSS XML with proper content type
    return new NextResponse(rssXml, {
      headers: {
        'Content-Type': 'application/rss+xml; charset=utf-8',
        'Content-Disposition': 'attachment; filename="itdv-music-playlist.xml"'
      }
    });
    
  } catch (error) {
    console.error('Error generating playlist RSS:', error);
    return NextResponse.json(
      {
        error: 'Failed to generate playlist RSS'
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const feedUrl: string = body.feedUrl || 'https://www.doerfelverse.com/feeds/intothedoerfelverse.xml';
    const template: string = (body.template || 'minimal').toLowerCase();
    const overrides = body.overrides || {};
    const fast: boolean = !!body.fast;
    if (!fast) {
      const limited = enforceRateLimit(limiter, request.headers, 'generate-playlist-rss');
      if (limited) return limited;
    }

    // Before any fetch: a bad guid or publisher guid is the caller's mistake,
    // a 400 naming the field, and needs nothing from the source feed.
    let ids: CheckedPlaylistIds | null = null;
    if (template === 'minimal') {
      const checked = checkMinimalPlaylistIds(overrides);
      if (!checked.ok) return NextResponse.json({ error: checked.error, field: checked.field }, { status: 400 });
      ids = checked;
    }

    let v4vTracks: any[];
    if (fast) {
      v4vTracks = await quickExtractRemoteItems(feedUrl);
    } else {
      const result = await MusicTrackParser.extractMusicTracks(feedUrl);
      v4vTracks = result.tracks.filter((track: any) =>
        track.source === 'value-split' &&
        track.valueForValue?.feedGuid &&
        track.valueForValue?.itemGuid
      );
    }

    const xml = ids
      ? generateMinimalPlaylistRSS(v4vTracks, {
          title: overrides.title ?? null,
          description: overrides.description ?? null,
          descriptionHtml: overrides.descriptionHtml ?? null,
          link: overrides.link ?? null,
          imageUrl: overrides.imageUrl ?? null,
          author: overrides.author ?? null,
          guid: ids.guid,
          medium: overrides.medium ?? 'musicL',
          publisher: ids.publisher,
        })
      : (() => {
          const tracksByEpisode = v4vTracks.reduce((acc: Record<string, any[]>, track: any) => {
            if (!acc[track.episodeTitle]) acc[track.episodeTitle] = [];
            acc[track.episodeTitle].push(track);
            return acc;
          }, {});
          return generatePlaylistRSS(tracksByEpisode, feedUrl);
        })();

    return new NextResponse(xml, {
      headers: {
        'Content-Type': 'application/rss+xml; charset=utf-8',
        'Content-Disposition': 'attachment; filename="playlist.xml"'
      }
    });
  } catch (error) {
    console.error('Error generating playlist RSS (POST):', error);
    return NextResponse.json(
      {
        error: 'Failed to generate playlist RSS'
      },
      { status: 500 }
    );
  }
}

// Fast extractor: only finds podcast:remoteItem GUID references with a short timeout
async function quickExtractRemoteItems(feedUrl: string): Promise<any[]> {
  try {
    // safeFetch, not fetch: `feedUrl` is caller-supplied (the playlist maker
    // posts it), so a raw fetch here read any URL the server could reach.
    const fetched = await safeFetch(feedUrl, {
      allowHttp: true,
      timeoutMs: 10000,
      headers: { 'user-agent': USER_AGENT },
    });
    if (!fetched.ok) {
      console.warn(`⚠️ Playlist preview refused ${feedUrl}: ${fetched.error}`);
      return [];
    }
    const res = fetched.response;
    if (!res.ok) return [];
    const read = await readCappedText(res, MAX_FEED_BYTES);
    if (!read.ok) return [];
    const xml = read.value;
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', trimValues: true });
    const json = parser.parse(xml);
    const channel = json?.rss?.channel;
    if (!channel) return [];

    const tracks: any[] = [];

    // 1) channel-level podcast:remoteItem
    const channelRemote = channel['podcast:remoteItem'];
    const channelRemoteArr = Array.isArray(channelRemote) ? channelRemote : channelRemote ? [channelRemote] : [];
    for (const item of channelRemoteArr) {
      const feedGuid = item?.feedGuid || item?.$?.feedGuid;
      const itemGuid = item?.itemGuid || item?.$?.itemGuid;
      if (feedGuid && itemGuid) {
        tracks.push({ source: 'value-split', valueForValue: { feedGuid, itemGuid } });
      }
    }

    // 2) valueTimeSplit-level remoteItem inside items
    const items = Array.isArray(channel.item) ? channel.item : channel.item ? [channel.item] : [];
    for (const it of items) {
      const value = it?.['podcast:value'] || it?.value;
      if (!value) continue;
      const splits = value['podcast:valueTimeSplit'] || value.valueTimeSplit;
      const splitsArr = Array.isArray(splits) ? splits : splits ? [splits] : [];
      for (const split of splitsArr) {
        const rem = split?.['podcast:remoteItem'] || split?.remoteItem;
        const remArr = Array.isArray(rem) ? rem : rem ? [rem] : [];
        for (const r of remArr) {
          const feedGuid = r?.feedGuid || r?.$?.feedGuid;
          const itemGuid = r?.itemGuid || r?.$?.itemGuid;
          if (feedGuid && itemGuid) {
            tracks.push({ source: 'value-split', valueForValue: { feedGuid, itemGuid } });
          }
        }
      }
    }

    return tracks;
  } catch (_) {
    // safeFetch owns the timeout now, so there is no timer to clear here.
    return [];
  }
}

function generatePlaylistRSS(tracksByEpisode: Record<string, any[]>, sourceFeedUrl: string): string {
  const now = new Date().toUTCString();
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000';
  const selfUrl = `${baseUrl}/api/generate-playlist-rss?feedUrl=${encodeURIComponent(sourceFeedUrl)}`;

  // Calculate total tracks
  const totalTracks = Object.values(tracksByEpisode).reduce((sum, tracks) => sum + tracks.length, 0);
  
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" 
  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
  xmlns:podcast="${PODCAST_NS}"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Into The Doerfel Verse - Music Playlist</title>
    <description>A curated playlist of ${totalTracks} music tracks featured on Into The Doerfel Verse podcast. Each track is extracted using V4V (Value for Value) metadata and represents original music played during episodes.</description>
    <link>https://www.doerfelverse.com</link>
    <language>en-us</language>
    <copyright>Music rights belong to respective artists</copyright>
    <lastBuildDate>${now}</lastBuildDate>
    <pubDate>${now}</pubDate>
    <generator>StableKraft Music Extractor</generator>
    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>
    
    <itunes:author>The Doerfels</itunes:author>
    <itunes:summary>Music playlist from Into The Doerfel Verse podcast</itunes:summary>
    <itunes:owner>
      <itunes:name>The Doerfels</itunes:name>
      <itunes:email>thedoerfels@example.com</itunes:email>
    </itunes:owner>
    <itunes:explicit>false</itunes:explicit>
    <itunes:category text="Music"/>
    <itunes:image href="https://www.doerfelverse.com/images/podcast-cover.jpg"/>
    
    <podcast:medium>musicL</podcast:medium>
    <podcast:guid>${podcastGuidFromUrl(selfUrl)}</podcast:guid>
    
    ${generateTrackItems(tracksByEpisode, baseUrl)}
  </channel>
</rss>`;

  return xml;
}

function generateMinimalPlaylistRSS(v4vTracks: any[], overrides: {
  title?: string | null;
  description?: string | null;
  descriptionHtml?: string | null;
  link?: string | null;
  imageUrl?: string | null;
  author?: string | null;
  guid: string;
  medium?: string | undefined;
  publisher?: { feedGuid?: string | null; feedUrl?: string | null } | null;
}): string {
  // One writer for the maker's feed (lib/playlist/musicl-feed.ts): the
  // namespace, the escaping, the CDATA description and the guid rule live
  // there, with tests (#309).
  return buildMinimalPlaylistXml({
    guid: overrides.guid,
    title: overrides.title || 'Music playlist',
    author: overrides.author || 'Playlist',
    description: overrides.description || 'Every music reference from the source podcast',
    descriptionHtml: overrides.descriptionHtml || null,
    link: overrides.link || 'https://example.com',
    imageUrl: overrides.imageUrl || '',
    medium: overrides.medium || 'musicL',
    publisher: overrides.publisher ?? null,
    tracks: v4vTracks
      .filter(t => t?.valueForValue?.feedGuid && t?.valueForValue?.itemGuid)
      .map(t => ({ feedGuid: t.valueForValue.feedGuid, itemGuid: t.valueForValue.itemGuid })),
  });
}

function generateTrackItems(tracksByEpisode: Record<string, any[]>, baseUrl: string): string {
  const remoteItems: string[] = [];

  // Sort episodes by episode number for stable ordering
  const sortedEpisodes = Object.entries(tracksByEpisode).sort((a, b) => {
    const aNum = extractEpisodeNumber(a[0]);
    const bNum = extractEpisodeNumber(b[0]);
    return aNum - bNum;
  });

  for (const [, tracks] of sortedEpisodes) {
    for (const track of tracks) {
      const feedGuid = track?.valueForValue?.feedGuid;
      const itemGuid = track?.valueForValue?.itemGuid;
      if (!feedGuid || !itemGuid) continue;

      remoteItems.push(`    <podcast:remoteItem feedGuid="${escapeXml(feedGuid)}" itemGuid="${escapeXml(itemGuid)}"/>`);
    }
  }

  return remoteItems.join('\n');
}

function extractEpisodeNumber(episodeTitle: string): number {
  const match = episodeTitle.match(/Episode (\d+)/i);
  return match ? parseInt(match[1], 10) : 999;
}

function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${minutes}:${secs.toString().padStart(2, '0')}`;
}

function formatTime(seconds: number): string {
  return formatDuration(seconds);
}
