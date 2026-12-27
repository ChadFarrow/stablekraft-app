/**
 * A stand-in for Amber: a NIP-46 remote signer that pairs from a
 * `nostrconnect://` link, for `E2E_ONLY=large npm run e2e:signers`.
 *
 * `nak bunker` covers the `bunker://` direction, where the SIGNER names the
 * relays. In this direction the APP names them, and the one thing that matters
 * here is what Amber does with them: it listens and replies on the relays of the
 * link and on no others (`AmberUtils`/`BunkerRequestUtils` in
 * greenart7c3/Amber). So a relay the link does not name does not exist for it.
 *
 * Throwaway keys only. It connects to loopback relays and refuses any other.
 */

import WebSocket from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure';
import { nip44 } from 'nostr-tools';

export type SignerMood =
  /** Signs what it is asked to. */
  | 'answer'
  /** Hears every request and says nothing — a closed or sleeping signer app. */
  | 'silent'
  /** The user tapped Reject. */
  | 'reject'
  /** Signs, but does not open anything encrypted. */
  | 'no-decrypt'
  /** Signs a list with half of its entries gone, as a reply cut short would be. */
  | 'half-the-list';

export class StandInSigner {
  mood: SignerMood = 'answer';
  relays: string[] = [];
  /** Method names in the order they were heard, one per request. */
  readonly heard: string[] = [];
  /** Relay refusals of OUR replies, as `url: reason`. */
  readonly refusedReplies: string[] = [];
  private readonly signerSk = generateSecretKey();
  /** Amber answers from a key of its own per connection, not the user's. */
  readonly signerPubkey = getPublicKey(this.signerSk);
  /** Answer with this key instead of the one that the link names. */
  answerSk?: Uint8Array;
  /** Wait this long before each answer, as a signer app on a phone that has to wake up. */
  answerAfterMs = 0;
  /** How it waits. A test that moves the page's clock gives `clock.hold`, so the answer still comes in its place. */
  wait: (ms: number) => Promise<unknown> = (ms) => new Promise((go) => setTimeout(go, ms));
  private sockets = new Map<string, WebSocket>();
  private seenRequests = new Set<string>();

  /** `userSk` is the account that the signer holds; a test can change it, as a user can in the app. */
  constructor(public userSk: Uint8Array) {}

  /**
   * Approve a pairing link: listen on its relays, then send the connect answer there.
   * `answer` replaces the secret in that answer, and `relays` picks some of the link's relays.
   */
  async pair(uri: string, { answer, relays }: { answer?: string; relays?: string[] } = {}): Promise<string[]> {
    const url = new URL(uri.replace('nostrconnect://', 'http://'));
    const client = url.hostname;
    const secret = url.searchParams.get('secret') || '';
    await this.listenOn(relays ?? url.searchParams.getAll('relay'));
    this.send(client, { id: Math.random().toString(36).slice(2), result: answer ?? secret });
    return this.relays;
  }

  /** Amber keeps the relays with the connection; this is what it would hold. */
  async listenOn(relays: string[]): Promise<void> {
    this.close();
    for (const r of relays) {
      if (!/^wss?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(r)) throw new Error(`the stand-in signer refuses ${r}: loopback only`);
    }
    this.relays = relays;
    await Promise.all(relays.map((r) => this.open(r)));
  }

  private open(relay: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(relay, { rejectUnauthorized: false });
      this.sockets.set(relay, ws);
      ws.on('error', reject);
      ws.on('open', () => ws.send(JSON.stringify(['REQ', 'signer', { kinds: [24133], '#p': [this.signerPubkey] }])));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg[0] === 'EOSE') resolve();
        if (msg[0] === 'OK' && msg[2] === false) this.refusedReplies.push(`${relay}: ${msg[3]}`);
        if (msg[0] === 'EVENT') this.handle(msg[2]);
      });
    });
  }

  private handle(event: Event) {
    const key = nip44.getConversationKey(this.signerSk, event.pubkey);
    const req = JSON.parse(nip44.decrypt(event.content, key)) as { id: string; method: string; params: string[] };
    // The app sends one request to every relay of the link; answer it once.
    if (this.seenRequests.has(req.id)) return;
    this.seenRequests.add(req.id);
    this.heard.push(req.method);
    if (this.mood === 'silent') return;
    const answer = (result: string) => this.send(event.pubkey, { id: req.id, result });
    if (req.method === 'connect') return answer('ack');
    if (req.method === 'ping') return answer('pong');
    if (req.method === 'get_public_key') return answer(getPublicKey(this.userSk));
    if (req.method === 'sign_event') {
      if (this.mood === 'reject') return this.send(event.pubkey, { id: req.id, result: '', error: 'user rejected' });
      const asked = JSON.parse(req.params[0]) as EventTemplate;
      if (this.mood === 'half-the-list' && asked.kind === 10333) asked.tags = asked.tags.slice(0, asked.tags.length / 2);
      return answer(JSON.stringify(finalizeEvent(asked, this.userSk)));
    }
    if (this.mood === 'no-decrypt' && req.method === 'nip44_decrypt') return this.send(event.pubkey, { id: req.id, result: '', error: 'user rejected' });
    const self = nip44.getConversationKey(this.userSk, req.params[0]);
    if (req.method === 'nip44_encrypt') return answer(nip44.encrypt(req.params[1], self));
    if (req.method === 'nip44_decrypt') return answer(nip44.decrypt(req.params[1], self));
    this.send(event.pubkey, { id: req.id, result: '', error: `unknown method ${req.method}` });
  }

  /** One event, sent to every relay of the connection — so the app hears it once per relay. */
  private send(client: string, body: Record<string, string>) {
    const sk = this.answerSk ?? this.signerSk;
    const key = nip44.getConversationKey(sk, client);
    const event = finalizeEvent(
      { kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', client]], content: nip44.encrypt(JSON.stringify(body), key) },
      sk,
    );
    const go = () => {
      for (const ws of this.sockets.values()) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(['EVENT', event]));
    };
    if (this.answerAfterMs) void this.wait(this.answerAfterMs).then(go);
    else setTimeout(go, 0);
  }

  close() {
    for (const ws of this.sockets.values()) {
      ws.removeAllListeners();
      ws.on('error', () => {});
      ws.close();
    }
    this.sockets.clear();
  }
}
