import type { PrismaClient } from '@prisma/client';
import { normalizeUrl } from '../url-utils';
import { isWavlakeFeedUrl } from './reparse-plan';

/**
 * An artist moved off Wavlake, and the publisher feed on the new host declares the GUID of the
 * Wavlake one. The row that owns the GUID follows the new feed.
 *
 * A list, and not a rule, because nothing we can read proves such a move. Any feed on any host can
 * declare any GUID. Podcast Index accepts a new URL for a GUID from anyone. The artist cannot edit
 * the Wavlake feed, so the old side never points to the new one, and album titles, artwork and
 * Lightning addresses can be copied. So a person checks the move, and adds the artist here. To
 * take over a row, an attacker needs a merged change to this file, or control of a file that is
 * already named in it.
 *
 * To add an artist: put the new feed in the catalog as a publisher first (admin panel), then the
 * entry here.
 */
export interface PublisherHandover {
  artist: string;
  /** The `podcast:guid` that both feeds declare. */
  guid: string;
  /** The feed on the new host. */
  feedUrl: string;
}

export const PUBLISHER_HANDOVERS: readonly PublisherHandover[] = [
  {
    artist: 'Longy',
    guid: '4d25f0dd-9270-4fb7-8aeb-ddd4a5213585',
    feedUrl: 'https://headstarts.uk/msp/publisher-feeds/longy-everything-publisher-feed.xml',
  },
];

const HANDOVER_FEEDS = new Set(PUBLISHER_HANDOVERS.map((entry) => entry.feedUrl));

/**
 * Which publisher row stands for an artist who has more than one (the artist card): the row that
 * follows a handover, then the oldest row. The host decides nothing by itself: a publisher feed on
 * another host is confirmed by the list above, and not by the artist's name in it.
 */
export function byHandoverThenAge(
  a: { originalUrl: string; createdAt: Date },
  b: { originalUrl: string; createdAt: Date }
): number {
  const handedOver = (row: { originalUrl: string }) => Number(HANDOVER_FEEDS.has(row.originalUrl));
  return handedOver(b) - handedOver(a) || a.createdAt.getTime() - b.createdAt.getTime();
}

export interface HandoverDeps {
  db: Pick<PrismaClient, 'feed' | '$transaction'>;
  /** The feed's text; throws when the host does not answer 200. */
  fetchXml: (url: string) => Promise<string>;
  /** How many albums a publisher feed lists; 0 when the text is no publisher feed. */
  countAlbums: (xml: string) => number;
}

const ROW = { id: true, type: true, originalUrl: true, cdnUrl: true, status: true, lastError: true } as const;

function declaresGuid(xml: string, guid: string): boolean {
  const declared = xml.match(/<podcast:guid>\s*([^<\s]+)\s*<\/podcast:guid>/i)?.[1];
  return declared?.toLowerCase() === guid.toLowerCase();
}

/**
 * Apply the list, before the nightly reads the publisher feeds. The two rows change URLs: the row
 * with the GUID gets the new feed, and the second row gets the Wavlake one, active. So the id and
 * the GUID that favorites and Nostr references use stay where they are, and the nightly keeps
 * reading both lists: an album that only Wavlake has stays with the artist.
 *
 * Returns the ids of the rows that changed. It never throws: a handover that fails tries again the
 * next night, and the step it runs in goes on.
 */
export async function applyPublisherHandovers(
  { db, fetchXml, countAlbums }: HandoverDeps,
  handovers: readonly PublisherHandover[] = PUBLISHER_HANDOVERS
): Promise<string[]> {
  const changed: string[] = [];
  for (const { artist, guid, feedUrl } of handovers) {
    const skip = (why: string) => console.warn(`[publisher-handover] ${artist}: not applied, ${why}`);
    try {
      const owner = await db.feed.findUnique({ where: { guid }, select: ROW });
      if (owner && normalizeUrl(owner.originalUrl) === normalizeUrl(feedUrl)) continue; // Done on an earlier night.
      const second = await db.feed.findUnique({ where: { originalUrl: feedUrl }, select: ROW });
      if (owner?.type !== 'publisher' || second?.type !== 'publisher') {
        skip('the catalog needs a publisher row for the GUID and one for the new feed');
        continue;
      }
      if (!isWavlakeFeedUrl(owner.originalUrl)) {
        skip(`${owner.id} does not read Wavlake`);
        continue;
      }
      const xml = await fetchXml(feedUrl);
      if (!declaresGuid(xml, guid) || countAlbums(xml) === 0) {
        skip('the new feed does not declare the GUID, or lists no album');
        continue;
      }

      console.warn(`[publisher-handover] ${artist}: before ${JSON.stringify({ owner, second })}`);
      await db.$transaction(async (tx) => {
        const write = async (where: { id: string; originalUrl: string; guid?: string }, data: Record<string, unknown>) => {
          const { count } = await tx.feed.updateMany({
            where: { ...where, type: 'publisher' },
            data: { ...data, updatedAt: new Date() },
          });
          if (count !== 1) throw new Error(`${where.id} changed in between`);
        };
        // `originalUrl` is unique, so the second row leaves its URL before the owner takes it.
        const between = `${owner.originalUrl}#handover-${second.id}`;
        const readAgain = { lastFetched: null, lastError: null };
        await write({ id: second.id, originalUrl: feedUrl }, { originalUrl: between });
        await write(
          { id: owner.id, originalUrl: owner.originalUrl, guid },
          { originalUrl: feedUrl, cdnUrl: feedUrl, ...readAgain }
        );
        await write(
          { id: second.id, originalUrl: between },
          { originalUrl: owner.originalUrl, cdnUrl: owner.originalUrl, status: 'active', ...readAgain }
        );
      });
      console.warn(`[publisher-handover] ${artist}: ${owner.id} now follows ${feedUrl}, ${second.id} keeps ${owner.originalUrl}`);
      changed.push(owner.id);
    } catch (error) {
      skip(error instanceof Error ? error.message : String(error));
    }
  }
  return changed;
}
