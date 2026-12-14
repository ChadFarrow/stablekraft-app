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
