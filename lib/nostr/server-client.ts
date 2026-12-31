/**
 * The only way SERVER code may open a `NostrClient`.
 *
 * Six routes open relay sockets from the server — the boost note
 * (`/api/nostr/boost`, the only place a boost note is published at all),
 * `/api/nostr/auth/me` and `/api/nostr/auth/nip05-login` (profile and relay
 * list reads), and `share`, `follow` and `profile/update`. For as long as they
 * existed, none of them brought a WebSocket. `node:20-alpine` runs
 * `node server.js` with no `--experimental-websocket`, and Node 20 exposes the
 * global only behind that flag, so every one of those connects threw inside
 * `RelayManager.connect` — and `NostrClient.connect` swallows per-relay
 * failures. Nothing was logged. A boost note came back `published: false`
 * ("Boost stored but may not have been published"), and `/auth/me` quietly
 * served the database copy of the profile it was written to refresh.
 *
 * It may also have worked intermittently: `installNodeWebSocket()` patches the
 * `nostr-tools/relay` module, so if the bundle shares that module between
 * routes, a Community tab sweep (community-favorites.ts) would have fixed these
 * routes too for the rest of that process — until the next deploy. Either way
 * the outcome depended on something no caller controls.
 *
 * So the install happens here, before every server connect, and a guard in
 * server-client.test.ts fails if a route under `app/api` constructs a client
 * any other way. It is not done inside `RelayManager`, because `relay.ts` is
 * also the browser's relay layer (NIP-46 signing, the favorites publish) and
 * `ws` has no business in that bundle.
 *
 * Reaching no relay is now logged. It is the same question
 * community-favorites.ts had to learn to ask: a connect that reached nobody
 * looks exactly like one that found nothing.
 */

import type { NextResponse } from 'next/server';
import { createRouteLimiter, enforceRateLimit } from '../rate-limit-guard';
import { NostrClient } from './client';
import { MAX_CONNECTION_BYTES, installNodeWebSocket, limitedRead } from './node-websocket';
import { usableRelays } from './relay-address';

/**
 * Requests that open relays, per address and minute, all routes together. A page load sends one at most (the profile of
 * an account with no name), the Community tab one more, and each boost, share, follow or sign-in is one.
 */
export const RELAY_REQUESTS_PER_MINUTE = 60;
const relayRequests = createRouteLimiter(RELAY_REQUESTS_PER_MINUTE);

/**
 * Before a route opens a relay: the 429 to return, or null to carry on.
 *
 * It refuses also while `RATE_LIMIT_MODE` is `log`, as `/api/fetch-rss` does: one request is a connection to each relay
 * of a list, and no page comes near the number.
 */
export function limitRelayRequest(headers: Headers, label: string): NextResponse | null {
  return enforceRateLimit(relayRequests, headers, label, 'enforce');
}

/**
 * Install `ws`, construct a client for the usable ones of `relays` (relay-address.ts), and connect.
 * They are the client's own list: a route publishes with no `relays` option, so the limit holds there too.
 *
 * `label` names the caller in the warning when no relay answered. The caller
 * still owns the client: always `disconnect()` it when done.
 */
export async function connectServerNostrClient(relays: string[], label: string): Promise<NostrClient> {
  // Must precede the connect. `nostr-tools/relay` hands each new Relay the
  // WebSocket it captured at module load — undefined on Node 20, undici's on
  // Node 22 — unless `useWebSocketImplementation` has replaced it, which this does.
  await installNodeWebSocket();

  const client = new NostrClient(usableRelays(relays));
  // One person's profile, relay list or note: a few KB, so all its relays share the limit of one connection. The
  // client tries a relay that did not answer once more when it reads or publishes: that is the same read.
  const inRead = limitedRead(MAX_CONNECTION_BYTES);
  const connectToRelays = client.connectToRelays.bind(client);
  client.connectToRelays = (urls) => inRead(() => connectToRelays(urls));
  await inRead(() => client.connect());

  const reached = client.getConnectedRelays().length;
  if (reached === 0) {
    console.warn(`[server-nostr] ${label}: reached 0 of ${relays.length} relays`);
  }
  return client;
}
