/**
 * One Podcast Index lookup a night for the Wavlake lane of `POST /api/admin/reparse-feeds`.
 *
 * The nightly workflow calls that route up to 12 times, and each call plans its Wavlake
 * lane from PI's `lastUpdateTime` for every Wavlake guid. At PI's real batch size of 25
 * (`PI_BATCH_BYGUID_MAX`) that is ~140 requests and ~60 s, so the first call asks and
 * the later ones reuse the answer. In memory, per process — one Railway instance.
 *
 * A guid PI does not know is remembered as asked, so it is not asked again inside the
 * TTL. A failed lookup caches nothing: the route skips its Wavlake lane for that call
 * (never fetching Wavlake blind) and the next call asks again.
 */

export type LastUpdateLookup = (guids: string[]) => Promise<Map<string, number>>;

export interface LastUpdateCache {
  get(guids: string[], lookup: LastUpdateLookup, nowMs: number): Promise<Map<string, number>>;
}

const key = (guid: string) => guid.trim().toLowerCase();

export function createLastUpdateCache(ttlMs: number): LastUpdateCache {
  let filledAt = Number.NEGATIVE_INFINITY;
  let asked = new Set<string>();
  let known = new Map<string, number>();

  return {
    async get(guids, lookup, nowMs) {
      if (nowMs - filledAt > ttlMs) {
        asked = new Set();
        known = new Map();
        filledAt = nowMs;
      }
      const wanted = [...new Set(guids.map(key).filter(Boolean))];
      const missing = wanted.filter((g) => !asked.has(g));
      if (missing.length > 0) {
        const answer = await lookup(missing);
        for (const g of missing) asked.add(g);
        for (const [g, t] of answer) known.set(key(g), t);
      }
      const out = new Map<string, number>();
      for (const g of wanted) {
        const t = known.get(g);
        if (t !== undefined) out.set(g, t);
      }
      return out;
    },
  };
}

/** The route's cache: three hours covers one night's run of up to 12 calls. */
export const nightlyPiCache = createLastUpdateCache(3 * 60 * 60 * 1000);
