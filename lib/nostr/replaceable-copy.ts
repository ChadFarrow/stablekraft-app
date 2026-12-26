/**
 * Two rules every reader and writer of a replaceable event owes, as pure
 * functions: which copy IS the list, and the `created_at` to sign the next one
 * with. PC20-Nostr `pc20-favorites.md`, "Which copy is the list" and
 * "`created_at`"; conformance vector 33.
 *
 * Kept apart from `relay-read.ts` so the conformance adapter and the unit
 * tests can reach them without a relay pool.
 */

interface Copy {
  id?: string;
  created_at: number;
}

/**
 * Is `candidate` the newer copy of the two?
 *
 * NIP-01: the highest `created_at` wins, and on a tie the LOWEST `id` in
 * lexical order. Without the tie rule, the copy that happened to arrive first
 * wins, so two devices reading the same relays can disagree about which list
 * they are merging into.
 */
export function isNewerCopy(candidate: Copy, best: Copy | null): boolean {
  if (!best) return true;
  if (candidate.created_at !== best.created_at) return candidate.created_at > best.created_at;
  const a = candidate.id ?? '';
  const b = best.id ?? '';
  return a < b;
}

/** The copy that is the list, out of every copy the relays returned, or null. */
export function newestCopy<T extends Copy>(events: Array<T | null | undefined>): T | null {
  let best: T | null = null;
  for (const e of events ?? []) {
    if (e && isNewerCopy(e, best)) best = e;
  }
  return best;
}

/**
 * The `created_at` to sign a new version with: `max(now, read + 1)`.
 *
 * Later than the copy this writer read, always. A device whose clock runs
 * behind otherwise signs an event OLDER than the one on the relay; by NIP-01
 * the relay keeps the newer one, may still answer OK, and the device then
 * records a published record for a list that never landed — so the entry it
 * added is "already asserted" and never sent again. `now` is in seconds.
 * `readCreatedAt` is null when nothing was read.
 */
export function nextCreatedAt(readCreatedAt: number | null | undefined, now: number): number {
  return typeof readCreatedAt === 'number' ? Math.max(now, readCreatedAt + 1) : now;
}

/** One relay's answer to a read: the newest copy THAT relay returned. */
export interface RelayCopy<T extends Copy> {
  relay: string;
  event: T;
  /**
   * The app's own safety check compared this copy with the newest one ON THIS
   * READ and has no doubt. Absent is a no: the send destroys the copy, and it can
   * be the last good one of a list wiped by mistake. See `repairPlan`.
   */
  cleared?: boolean;
}

/**
 * Which relays to send the list back to, and what to send them. PC20-Nostr
 * `pc20-favorites.md`, "Which copy is the list" (the old-copy rule); vector 35.
 *
 * `copies` is one row per relay the read reached that returned a copy. The
 * event to send is the newest of them EXACTLY AS READ — the same object, so the
 * same `id`, `created_at`, `sig`, tags and `content`: nothing is signed again,
 * and no signer is asked. It goes to every relay whose copy is not that event,
 * which is the same test as `newestCopy`: an older `created_at`, or the same
 * one with a higher `id`.
 *
 * ONLY OVER A `cleared` COPY. The send cannot lose an entry of the newest list,
 * but it destroys the older copy, and a row that says nothing is not sent to:
 * forget the check and you lose a repair, not a list.
 *
 * A relay that answered with no copy, or did not answer, is not a row, and this
 * says nothing about it: the rule covers an OLDER copy, not a missing one.
 */
export function resendPlan<T extends Copy>(
  copies: Array<RelayCopy<T> | null | undefined>
): { event: T | null; relays: string[] } {
  const rows = (copies ?? []).filter((c): c is RelayCopy<T> => !!c && !!c.event);
  const event = newestCopy(rows.map((c) => c.event));
  if (!event) return { event: null, relays: [] };
  const relays = rows.filter((c) => c.cleared === true && c.event.id !== event.id).map((c) => c.relay);
  return { event, relays: [...new Set(relays)] };
}

/**
 * The relays a device actually sends to, out of a `resendPlan`.
 *
 * Nothing unless this device WRITES the list (`writes`: the account is still the
 * one signed in, and its stored mode is still the one the sync ran with), nothing
 * for an event another key signed, and never a (relay, event) pair already in
 * `sent`. Pure, so the gate is pinned by a test rather than stated in a comment.
 */
export function resendTargets(opts: {
  plan: { event: { id: string; pubkey: string }; relays: string[] } | null | undefined;
  pubkey: string;
  writes: boolean;
  sent: ReadonlySet<string>;
}): string[] {
  const { plan, pubkey, writes, sent } = opts;
  if (!writes || !plan || plan.event.pubkey !== pubkey) return [];
  return plan.relays.filter((r) => !sent.has(resentKey(r, plan.event.id)));
}

/** The key `resendTargets` checks in `sent`. */
export const resentKey = (relay: string, id: string): string => `${relay} ${id}`;
