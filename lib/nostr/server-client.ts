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

import { NextResponse } from 'next/server';
import { clientIp } from '../rate-limit';
import { createRouteLimiter, enforceRateLimit } from '../rate-limit-guard';
import { NostrClient } from './client';
import { readCappedText } from '../safe-fetch';
import { installNodeWebSocket, RELAY_BYTES } from './node-websocket';
import { usableRelays } from './relay-address';

/**
 * Requests that open relays, per address and minute, all routes together. A page load sends one at most (the profile of
 * an account with no name), the Community tab one more, and each boost, share, follow or sign-in is one.
 */
export const RELAY_REQUESTS_PER_MINUTE = 60;
const relayRequests = createRouteLimiter(RELAY_REQUESTS_PER_MINUTE);

/**
 * Requests of one address that may be open at the same time, all these routes together. Each one can hold a connection to
 * 50 relays for some seconds. A page sends one.
 */
export const RELAY_REQUESTS_AT_ONCE = 6;
const openRequests = new Map<string, number>();

/**
 * Run the part of a route that opens relays, or give the 429 to return.
 *
 * It refuses also while `RATE_LIMIT_MODE` is `log`, as `/api/fetch-rss` does. That needs one count for each visitor
 * (`clientIp`): measured on the live site on 2026-12-31, a change of that rule needs the same run again.
 */
export async function withRelayLimit<T>(headers: Headers, label: string, work: () => Promise<T>): Promise<T | NextResponse> {
  const refused = enforceRateLimit(relayRequests, headers, label, 'enforce');
  if (refused) return refused;

  const ip = clientIp(headers);
  const open = openRequests.get(ip) ?? 0;
  if (open >= RELAY_REQUESTS_AT_ONCE) {
    console.warn(`[rate-limit] refused ${label} ip=${ip}: ${open} requests are open`);
    return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '5' } });
  }
  openRequests.set(ip, open + 1);
  try {
    return await work();
  } finally {
    const left = openRequests.get(ip)! - 1;
    if (left > 0) openRequests.set(ip, left);
    else openRequests.delete(ip);
  }
}

/**
 * The JSON body of a route that opens relays, or a 413 to return. An event goes to each relay as a copy of its own, so
 * one over what we send to a relay stops here, before it is parsed.
 */
export async function relayRequestBody(request: Request): Promise<any> {
  const text = await readCappedText(new Response(request.body, { headers: request.headers }), RELAY_BYTES);
  if (text.ok) return JSON.parse(text.value);
  return NextResponse.json({ success: false, error: 'Request too large' }, { status: 413 });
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
  await client.connect();

  const reached = client.getConnectedRelays().length;
  if (reached === 0) {
    console.warn(`[server-nostr] ${label}: reached 0 of ${relays.length} relays`);
  }
  return client;
}
