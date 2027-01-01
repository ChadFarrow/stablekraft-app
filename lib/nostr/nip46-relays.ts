/**
 * Which relays a remote signer is reached over, and what they refuse.
 *
 * A relay has a limit on the size of ONE event, and NIP-46 wraps the event to be
 * signed in another event. strfry's default limit is 65,536 bytes and it applies
 * to kind 24133 like to any kind. NIP-44 pads a plaintext above 40,960 bytes to
 * 49,152 and base64 adds a third, so a request to sign a 40 KB list is a 66 KB
 * event: the list fits every relay and the request to sign it does not.
 *
 * That stopped the favorites sync of a real account on 2026-12-19 (464 entries).
 * The pairing link named one relay, wss://nos.lol, which enforces the limit: of
 * 15,000 stored events read there none was larger, and of the same number on
 * wss://relay.primal.net 278 were, the largest 437 KB.
 */

import { nip44 } from 'nostr-tools';
import { LOG_OUT_COST } from '../auth/browser-account';

/** strfry's default `maxEventSize`. */
export const DEFAULT_RELAY_MAX_EVENT = 65536;

/** Takes events far above strfry's default, and carries live NIP-46 traffic. */
const LARGE_EVENT_RELAY = 'wss://relay.primal.net';

/**
 * The relays written into a `nostrconnect://` link.
 *
 * Two, because the signer listens and replies on these and on no others: the
 * first is the one this app always used, the second takes what the first refuses.
 * Not more: a signer may wait for every relay of the link before it answers
 * (Clave does), so each one must be up.
 */
export function pairingRelays(defaults: string[]): string[] {
  const usable = defaults.filter((r) => !r.includes('relay.damus.io') && !r.includes('relay.nsec.app'));
  if (usable.length === 0) return ['wss://nos.lol', LARGE_EVENT_RELAY];
  const second = usable.includes(LARGE_EVENT_RELAY) ? LARGE_EVENT_RELAY : usable[1];
  return [...new Set([usable[0], second].filter(Boolean))];
}

/** Broad permissions: some signers (Primal) do not support kind-specific ones. */
const PERMS = 'nip04_encrypt,nip04_decrypt,nip44_encrypt,nip44_decrypt,sign_event,get_public_key';

export function nostrConnectUri(link: { publicKey: string; relays: string[]; secret: string; name: string; url: string }): string {
  const e = encodeURIComponent;
  const relays = link.relays.map((r) => `relay=${e(r)}`).join('&');
  return `nostrconnect://${link.publicKey}?${relays}&secret=${e(link.secret)}&name=${e(link.name)}&url=${e(link.url)}&perms=${e(PERMS)}`;
}

/** Everything in a kind 24133 event but its content: id, pubkey, sig, one p tag. */
const EVENT_OVERHEAD = 409;

/** The size, as a relay measures it, of the NIP-46 event that carries this many bytes of JSON. */
export function nip46EventBytes(plaintextBytes: number): number {
  // version 1 + nonce 32 + length prefix 2 + padded plaintext + MAC 32, then base64
  const raw = 67 + nip44.v2.utils.calcPaddedLen(plaintextBytes);
  return Math.ceil(raw / 3) * 4 + EVENT_OVERHEAD;
}

/** What the signed event adds to the request that asked for it: id, pubkey, sig. */
const SIGNED_EXTRA = 273;

/**
 * Does the request fit a default relay while the signer's answer does not?
 *
 * Then the relay accepts the request, the signer signs, its reply is refused, and
 * all this app sees is silence.
 */
export function replyOutgrowsRequest(requestBytes: number): boolean {
  return (
    nip46EventBytes(requestBytes) <= DEFAULT_RELAY_MAX_EVENT &&
    nip46EventBytes(requestBytes + SIGNED_EXTRA) > DEFAULT_RELAY_MAX_EVENT
  );
}

export const isTooLargeRefusal = (reason: string): boolean => /too (large|big)/i.test(reason);

export type SignerFailure =
  /** Every relay of the signer refuses an event this large. A retry cannot help; a new pairing can. */
  | 'too-large'
  /** The request went out and nothing came back. */
  | 'no-answer'
  /** The request reached no relay that the signer listens on. */
  | 'unreachable'
  /** The saved connection ended, so there is no signer to ask. Only a new sign-in helps. */
  | 'ended';

/** Why a remote signer did not sign, for a caller that must say so. */
export class SignerRequestError extends Error {
  constructor(
    readonly failure: SignerFailure,
    message: string,
  ) {
    super(message);
    this.name = 'SignerRequestError';
  }
}

/** The error for a request that no relay accepted. `signerRelays` counts the relays the signer listens on. */
export function refusedRequestError(reasons: string[], signerRelays: number): SignerRequestError {
  const tooLarge = reasons.filter(isTooLargeRefusal);
  if (tooLarge.length > 0 && tooLarge.length >= signerRelays) {
    return new SignerRequestError(
      'too-large',
      `The request is too large for the relay your signer uses (${tooLarge[0]}). Log out and sign in again with your signer to use a relay that takes it. ${LOG_OUT_COST}`,
    );
  }
  return new SignerRequestError(
    'unreachable',
    'Failed to publish request to relay. The relay connection may be closed. Please try connecting again.',
  );
}

/** The part of `NostrClient` that `SignerRelays` needs. */
export interface RelaySockets {
  isConnected(url: string): boolean;
  /** Open a fresh socket; rejects when the relay cannot be reached. */
  reconnect(url: string): Promise<void>;
  /** Close every socket. */
  disconnect(): Promise<void>;
}

/** How long a relay that could not be reached is left alone while another one works. */
const RETRY_AFTER_MS = 30_000;

/**
 * The relays of one signer connection: a socket AND a subscription on each.
 *
 * The two go together. A relay that is up without its subscription takes the
 * request and the reply is never heard, which looks like a signer that does not
 * answer for 120 seconds. So the only way to bring a relay back is to do both.
 */
export class SignerRelays {
  private readonly closers = new Map<string, () => void>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly retryAt = new Map<string, number>();
  private closed = false;

  constructor(
    private readonly sockets: RelaySockets,
    /** The primary first. */
    readonly urls: string[],
    private readonly subscribe: (url: string) => () => void,
    private readonly now: () => number = Date.now,
  ) {}

  private isUp(url: string): boolean {
    return this.closers.has(url) && this.sockets.isConnected(url);
  }

  /** Can the signer be heard at all? One relay is enough. */
  get alive(): boolean {
    return this.urls.some((url) => this.isUp(url));
  }

  /** Bring up every relay that is down. Never rejects: ask `alive` afterwards. */
  async listen(): Promise<void> {
    const alive = this.alive;
    await Promise.all(
      this.urls.map((url) => {
        if (this.isUp(url)) return;
        if (alive && this.now() < (this.retryAt.get(url) ?? 0)) return;
        // Two requests at once must share one socket, not open two.
        const pending = this.opening.get(url) ?? this.open(url).finally(() => this.opening.delete(url));
        this.opening.set(url, pending);
        return pending;
      }),
    );
  }

  /**
   * Start all of them and wait for the FIRST one. The pairing link is on screen only
   * after this, and a slow second relay must not hold it back (it did cost 6 s once).
   * The others go on opening; `listen` before a request waits for them.
   */
  async listenOnAny(): Promise<void> {
    const all = this.listen();
    await new Promise<void>((resolve) => {
      for (const opening of this.opening.values()) opening.then(() => this.alive && resolve());
      all.then(resolve);
    });
  }

  private async open(url: string): Promise<void> {
    this.closers.delete(url);
    try {
      await this.sockets.reconnect(url);
    } catch {
      this.retryAt.set(url, this.now() + RETRY_AFTER_MS);
      return;
    }
    // Replaced while it was connecting: nothing else would ever close this socket.
    if (this.closed) return this.sockets.disconnect();
    this.closers.set(url, this.subscribe(url));
  }

  close(): void {
    this.closed = true;
    this.closers.forEach((close) => close());
    this.closers.clear();
  }
}
