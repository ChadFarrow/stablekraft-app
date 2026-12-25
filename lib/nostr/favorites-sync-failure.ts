/**
 * Why the shared favorites sync stopped, in terms a person can act on.
 *
 * Until 2026-12-19 every failure was one flag, and the page said "Couldn't reach
 * the relays" for all of them — while the relays answered in 7 ms and the signing
 * request was too large for the signer's relay. The reason decides what helps.
 */

import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools';
import { SignerRequestError } from './nip46-relays';

export type SyncFailure =
  /** No relay answered the read, or none could be reached for the publish. */
  | 'relays'
  /** The signer is away, did not answer, said no, or answered with something else. */
  | 'signer'
  /** The connection to the signer ended: 7 days without use. */
  | 'signer-ended'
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
  if (!(error instanceof SignerRequestError)) return 'signer';
  return error.failure === 'too-large' ? 'too-large-for-signer' : error.failure === 'ended' ? 'signer-ended' : 'signer';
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
  // Last, because it is the slow one: a signature that belongs to another request.
  return next === asked.tags.length && verifyEvent(signed);
}

export type SyncFailureNotice = {
  text: string;
  /** `retry` runs the sync again, `reconnect` reaches for the signer first, `sign-in` makes a new pairing. */
  action: 'retry' | 'reconnect' | 'sign-in';
  label: string;
};

/** What /favorites says about a stopped sync, and the one action that can help. */
export function syncFailureNotice(failure: SyncFailure | null): SyncFailureNotice {
  const safe = 'Your favorites are safe on this device, but sync with your other apps is paused.';
  switch (failure) {
    case 'signer':
      return { text: `Your signer didn't sign the favorites list. Open your signer app, then retry. ${safe}`, action: 'reconnect', label: 'Retry' };
    case 'signer-ended':
      return { text: `Your signer is no longer connected. A connection ends after 7 days without use. Sign in with your signer again. ${safe}`, action: 'sign-in', label: 'Sign in again' };
    case 'private-half':
      return { text: `This sign-in can't open the private part of your favorites list. Sign in with a signer that can decrypt it. ${safe}`, action: 'sign-in', label: 'Sign in again' };
    case 'too-large-for-signer':
      return { text: `Your favorites list is now too large for the connection to your signer. Sign in again to set up one that can carry it. ${safe}`, action: 'sign-in', label: 'Sign in again' };
    case 'too-large-to-encrypt':
      return { text: `Your private favorites list is too large to encrypt. Remove some favorites, then retry. ${safe}`, action: 'retry', label: 'Retry' };
    case 'refused':
      return { text: `The relays answered, but none of them accepted your favorites list. ${safe}`, action: 'retry', label: 'Retry' };
    case 'app':
      return { text: `StableKraft couldn't load or save your favorites for the sync. Sync with your other apps is paused.`, action: 'retry', label: 'Retry' };
    default:
      return { text: `Couldn't reach the relays. ${safe}`, action: 'retry', label: 'Retry' };
  }
}
