/**
 * Why the shared favorites sync stopped, in terms a person can act on.
 *
 * Until 2026-12-19 every failure was one flag, and the page said "Couldn't reach
 * the relays" for all of them — while the relays answered in 7 ms and the signing
 * request was too large for the signer's relay. The reason decides what helps.
 */

import type { Event, EventTemplate } from 'nostr-tools';
import { SignerRequestError } from './nip46-relays';

export type SyncFailure =
  /** No relay answered the read, or none could be reached for the publish. */
  | 'relays'
  /** The signer is away, did not answer, said no, or answered with something else. */
  | 'signer'
  /** The session cannot decrypt, or the private half is not a favorites list. */
  | 'private-half'
  /** The signer's relay refuses a request this large. Only a new pairing helps. */
  | 'too-large-for-signer'
  /** The private half is over the size that NIP-44 readers accept. */
  | 'too-large-to-encrypt'
  /** Relays were reached and none of them kept the event. */
  | 'refused'
  /** This app's own server did not answer. */
  | 'app';

export function syncFailureFrom(error: unknown): SyncFailure {
  return error instanceof SignerRequestError && error.failure === 'too-large' ? 'too-large-for-signer' : 'signer';
}

/**
 * Is this the list that was asked for, signed by the account it belongs to?
 *
 * A publish REPLACES the event, so a wrong answer from a signer is the whole list
 * gone. A remote signer answers over a relay, and a heart tap has two signatures
 * in flight at once. A tag the signer added is allowed; one that is missing or
 * moved is not.
 */
export function signedAsAsked(signed: Event | null | undefined, asked: EventTemplate, pubkey: string): boolean {
  if (!signed || signed.kind !== asked.kind || signed.content !== asked.content || signed.pubkey !== pubkey) return false;
  let next = 0;
  for (const tag of signed.tags ?? []) {
    if (next < asked.tags.length && JSON.stringify(tag) === JSON.stringify(asked.tags[next])) next++;
  }
  return next === asked.tags.length;
}
