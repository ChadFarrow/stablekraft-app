/**
 * Which events from a relay count as the signer, and for how long a pairing is open.
 *
 * A `nostrconnect://` link carries a secret made for that link alone, by this app unless the user pasted the link.
 * NIP-46: the signer returns it as the `result` of its connect answer, the client MUST
 * validate it, and the author of that answer is the signer from then on. So there are
 * two states and one rule for each:
 *
 *   pairing   no signer key yet. Only the answer with this link's secret counts, once.
 *   paired    the key is known: from that answer, from the `bunker://` link, or from the
 *             saved connection. Only that key counts.
 *
 * In both, only content sealed (NIP-44) for this app's key is read at all. Amber, Clave,
 * Primal, nak, Aegis and nsec.app all return the secret (their code, read 2026-12-19);
 * they answer "ack" only to a `bunker://` connect request, where the link names the key.
 */

import { nip44, type Event } from 'nostr-tools';
import { LOG_OUT_COST } from '../auth/browser-account';
import { hexToBytes } from './keys';
import type { NIP46Connection } from './nip46-storage';
import { SIGN_IN_AGAIN } from './signer-sign-in';

/** A link that nobody answered is closed after this; the dialog makes a new one long before. */
export const PAIRING_LIMIT_MS = 5 * 60 * 1000;

export interface SignerMessage {
  id?: string;
  result?: unknown;
  error?: unknown;
}

export type SignerEvent =
  /** Not for this app, not from its signer, or not an answer. */
  | { is: 'ignored' }
  /** The answer with the secret: its author is the signer. */
  | { is: 'paired'; signer: string }
  /** For this app while a pairing is open, but without the secret. Changes nothing. */
  | { is: 'unproven' }
  /** An answer of the known signer. Its `id` says to which request. */
  | { is: 'answer'; message: SignerMessage }
  /** The same, from a key that is not the signer's. Never an answer; it can only explain a failure. */
  | { is: 'other-key'; message: SignerMessage };

export interface SignerLink {
  app: { publicKey: string; privateKey: string };
  /** The signer's key. Absent while a pairing is open. */
  signer?: string;
  /** The secret of the open pairing. An empty one matches nothing. */
  secret?: string;
  pairingEndsAt?: number;
}

const IGNORED: SignerEvent = { is: 'ignored' };

function unseal(event: Event, app: SignerLink['app']): SignerMessage | null {
  try {
    const key = nip44.getConversationKey(hexToBytes(app.privateKey), event.pubkey);
    const message = JSON.parse(nip44.decrypt(event.content, key));
    return message && typeof message === 'object' && !Array.isArray(message) ? message : null;
  } catch {
    return null;
  }
}

export function readSignerEvent(event: Event, link: SignerLink, now: number = Date.now()): SignerEvent {
  if (event.kind !== 24133 || !event.tags.some((t) => t[0] === 'p' && t[1] === link.app.publicKey)) return IGNORED;
  const open = !link.signer && !!link.secret && now < (link.pairingEndsAt ?? 0);
  const message = unseal(event, link.app);
  // A signer from before NIP-44 (Amber until about 3.4.1): say so instead of waiting in silence.
  if (!message && open && event.content.includes('?iv=')) return { is: 'unproven' };
  // A request, not an answer: this app serves none.
  if (!message || (message.result === undefined && message.error === undefined)) return IGNORED;
  if (link.signer) return { is: event.pubkey === link.signer ? 'answer' : 'other-key', message };

  if (!open) return IGNORED;
  if (message.result === link.secret) return { is: 'paired', signer: event.pubkey };
  // Aegis says "auth_url" first and sends the secret after it.
  return typeof message.result === 'string' && message.result && message.result !== 'auth_url' ? { is: 'unproven' } : IGNORED;
}

/** The answer to `get_public_key`: 64 hex characters, or no account at all. */
export function accountKey(result: unknown): string {
  if (typeof result === 'string' && /^[0-9a-f]{64}$/i.test(result)) return result.toLowerCase();
  throw new Error('The signer did not return a public key. Please try connecting again.');
}

/** A signer answered, and it is not the one of this sign-in. The text is for the user. */
export class WrongSignerError extends Error {}

/** The signer of a `bunker://` link answered, but not with the key that its link names. */
export class SignerKeyError extends WrongSignerError {
  constructor() {
    super('Your signer app answered with another key than the one in its bunker:// link. Update the signer app, or make a new link there.');
  }
}

/** The signer of a saved sign-in now holds another account than the one that is signed in. */
export class SignerAccountError extends WrongSignerError {
  constructor() {
    super(`Your signer app now uses another account. Choose the account of this sign-in there, or log out and sign in again. ${LOG_OUT_COST}`);
  }
}

/** A saved sign-in without `proven` (nip46-storage.ts). Nothing signs through it. */
export class OldSignInError extends WrongSignerError {
  constructor() {
    super(SIGN_IN_AGAIN);
  }
}

/**
 * May the wallet backup be read or written through this signer?
 *
 * The backup is sealed to the signed-in account, so a remote signer must have proved
 * that it holds this account. A connection that was saved before this was recorded has no
 * `proven`, and gets it with the next sign-in.
 */
export function mayHoldWalletBackup(
  signerType: string | null,
  connection: Pick<NIP46Connection, 'proven' | 'pubkey'> | null,
  account: string,
): boolean {
  const remote = signerType === 'nip46' || signerType === 'nsecbunker';
  return !remote || (connection?.proven === true && connection.pubkey === account);
}
