/**
 * Which local Track rows the shared kind:10333 list names — by the PAIR.
 *
 * An item guid is unique only inside its feed. `<podcast:guid>` is a UUIDv5
 * over the feed URL and globally unique; an item's `<guid>` is whatever the
 * publisher chose, which is why Podcast Index refuses `/episodes/byguid`
 * without a feed beside it. `Track.guid` is unique in THIS database, so a
 * lookup by the item guid alone always returns at most one row — but that row
 * can belong to a different feed than the one the entry names, and the
 * reconcile would then favorite a track the user never saved.
 *
 * So an entry that names its feed (feed-first or item-first, PC20-Nostr #59)
 * matches only a row whose feed has that guid. There is no item-guid-only
 * fallback for it: a pair we cannot match is reported unresolved, and a
 * missed favorite is recoverable where an invented one is not. A feed guid is
 * a UUID and compares without letter case; an item guid compares byte for
 * byte.
 *
 * An entry that names NO feed — a two-element legacy tag with no feed entry
 * above it — has only its item guid, and keeps the item-guid match it always
 * had. That is the only path left that resolves by item guid alone.
 */

export interface IncomingTrack {
  itemGuid: string;
  feedGuid?: string;
}

export interface TrackCandidate {
  id: string;
  guid: string | null;
  /** `Track.Feed.guid` — null for a feed whose `<podcast:guid>` we never read. */
  feedGuid: string | null;
}

export interface TrackMatches {
  /** Local `Track.id` by item guid, for every incoming entry that matched. */
  trackIdByGuid: Map<string, string>;
  /** Item guids of incoming entries that matched no row. */
  unresolvedItemGuids: string[];
}

const lower = (s: string) => s.toLowerCase();

export function matchSharedTracks(
  incoming: IncomingTrack[],
  candidates: TrackCandidate[]
): TrackMatches {
  const byGuid = new Map<string, TrackCandidate>();
  for (const row of candidates) if (row.guid) byGuid.set(row.guid, row);

  const trackIdByGuid = new Map<string, string>();
  const unresolved = new Set<string>();
  for (const t of incoming) {
    // The request body is the client's: anything but a string is no guid.
    if (typeof t?.itemGuid !== 'string' || !t.itemGuid) continue;
    const feed = typeof t.feedGuid === 'string' && t.feedGuid ? t.feedGuid : undefined;
    const row = byGuid.get(t.itemGuid);
    const ok =
      row !== undefined &&
      (feed ? row.feedGuid !== null && lower(row.feedGuid) === lower(feed) : true);
    if (ok) trackIdByGuid.set(t.itemGuid, row.id);
    else unresolved.add(t.itemGuid);
  }
  // A guid matched by one entry is resolved, even if another entry named it
  // under a feed we do not hold.
  for (const guid of trackIdByGuid.keys()) unresolved.delete(guid);
  return { trackIdByGuid, unresolvedItemGuids: [...unresolved] };
}
