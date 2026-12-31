/**
 * Give `nostr-tools` a WebSocket when Node doesn't have one.
 *
 * NODE-ONLY. Nothing in `app/`, `components/` or `contexts/` may import this —
 * browsers have always had `WebSocket`, and pulling `ws` into the client bundle
 * would be pure dead weight. Its callers are the relay harnesses
 * (`relay-read.test.ts`, `relay-isolation.test.ts`, `favorites.relay-probe.ts`,
 * `scripts/e2e-favorites.ts`) and the two places the SERVER opens relay
 * sockets: `community-favorites.ts` (the Community tab sweep) and
 * `server-client.ts` (every `NostrClient` a route builds — the boost note,
 * `/auth/me`, NIP-05 login and the rest). Those two are why `ws` is a
 * production dependency and not a devDependency.
 *
 * WHY IT EXISTS
 * `globalThis.WebSocket` only landed as a default in **Node 21**. This repo
 * targeted **Node 20** until 2026-09, where it sits behind
 * `--experimental-websocket`; it now targets Node 22 (below for why that is no
 * reason to drop this). `nostr-tools` reads the global once, at module load:
 *
 *     var _WebSocket;
 *     try { _WebSocket = WebSocket; } catch {}      // lib/esm/pool.js
 *
 * so on Node 20 every relay connection fails with `WebSocket is not defined`.
 * That is invisible from the symptom: the relay test's seven "a relay answers"
 * cases fail while its degraded-read cases still pass (a failed connection is
 * indistinguishable from the degradation they assert), and the probe declares
 * every default relay dead — the exact inversion of what it exists to detect.
 * CI caught the first; the second had never been run on Node 20.
 *
 * WHY THREE LINES AND NOT ONE
 * This repo is CommonJS, so under `tsx` a **static** `import … from
 * 'nostr-tools/pool'` resolves the package's `require` condition (the CJS build)
 * while a **dynamic** `await import('nostr-tools/pool')` resolves its `import`
 * condition (the ESM build). Those are two separate module instances with two
 * separate `_WebSocket` variables, and our two callers use one each:
 * `fetchSharedFavorites` dynamic-imports the pool (ESM), while the probe builds
 * its own `SimplePool` from a static import (CJS). Patching one leaves the other
 * silently broken — measured, when this was written as the obvious one-liner.
 * So: set the global for any copy not yet loaded, then inject into every copy.
 *
 * And it is not two copies but four. `nostr-tools/relay` keeps its OWN
 * `_WebSocket`, separate from `nostr-tools/pool` -- `RelayManager` reaches it
 * through `Relay.connect`, while the reads go through the pool -- so each of the
 * two modules needs patching under each of the two conditions.
 *
 * WHY IT RUNS ON NODE >= 21 TOO, WHERE `WebSocket` ALREADY EXISTS
 * It used to return early whenever a global `WebSocket` was defined, which on
 * Node >= 21 left `nostr-tools` on **undici's** WebSocket. Undici re-fires
 * `error` from inside `close()` on a socket that already failed to connect, and
 * `nostr-tools` >= 2.25.2 calls `this.ws?.close?.()` from its own `onerror`
 * (the fix for its leaked-socket bug, nbd-wtf/nostr-tools#550). The two
 * together recurse until `RangeError: Maximum call stack size exceeded`, so on
 * Node 22 three relay tests failed while CI, then pinned to Node 20 by
 * `.nvmrc`, stayed green. Browsers are not affected: `close()` on an
 * already-failed socket is a no-op there, so the upstream fix does what it says.
 *
 * Installing `ws` unconditionally under Node makes a local run match CI and
 * production (`node:22-alpine`), and keeps the undici quirk out of the picture.
 * Production could only move to Node 22 once every server socket came through
 * here — see server-client.ts.
 * It does reach the production SERVER bundle, through the two callers above —
 * which is why `next.config.js` lists `ws` in `serverExternalPackages` — and
 * never the client bundle.
 */

// Static — reaches the CJS instance, whose `_WebSocket` was already captured
// (as undefined) when this module was imported. Aliased away from its `use…`
// name because eslint's `react-hooks/rules-of-hooks` reads any `useFoo()` call
// as a React hook and errors on it — an error, not a warning, so it fails
// `next lint` in CI.
import { useWebSocketImplementation as setCjsPoolWebSocket } from 'nostr-tools/pool';
import { useWebSocketImplementation as setCjsRelayWebSocket } from 'nostr-tools/relay';
import { AsyncLocalStorage } from 'node:async_hooks';
import dns from 'node:dns';
import type { LookupFunction } from 'node:net';
import { isPrivateIp } from '../url-security';
import { USER_AGENT } from '../user-agent';
import { isConfiguredLocalRelay, relayRefusal } from './relay-address';

let installed = false;

/**
 * A relay that is not open after this time is closed, also when its caller gave up before. Not `handshakeTimeout` of
 * `ws`: that one counts silence, so a relay that sends a byte now and then never reaches it.
 */
const OPEN_TIMEOUT_MS = 10_000;

/** `ws` reads on after a close until the relay answers it, 30 s by default. */
const CLOSE_TIMEOUT_MS = 2_000;

/**
 * One message of a relay. Measured on 2026-12-31: the largest saved favorites list is 35 KB as an event, the longest
 * feed as one list 65 KB, and the largest list that the app can write (PRIVATE_PLAINTEXT_MAX) 120 KB.
 */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * All that one relay sends on one connection, in bytes on the socket: a read takes in this for each relay at most, and
 * no relay can use the share of another. A route reads one profile and one relay list, a few KB. It is also the most
 * that we send in one message: a list that somebody signed goes to each relay as a copy.
 */
export const RELAY_BYTES = 256 * 1024;

/**
 * The same for the favorites of all users (1,808 events of about 0.7 KB on 2026-12-31, if one relay has them all) and
 * for their profiles.
 */
export const COMMUNITY_RELAY_BYTES = 3 * 1024 * 1024;

/** Another limit than RELAY_BYTES for the connections that are opened inside `run()`. */
export const relayBytes = new AsyncLocalStorage<number>();

/**
 * The DNS question of the connection itself: the socket gets only addresses that were checked here, so an answer
 * that changes afterwards cannot reach it. One private address refuses the relay.
 */
const publicLookup: LookupFunction = (host, options, done) => {
  dns.lookup(host, { ...options, all: true }, (err, found) => {
    if (err) return done(err, '');
    if (found.length === 0 || found.some((a) => isPrivateIp(a.address))) {
      return done(new Error(`${host} has no public address`), '');
    }
    if (options.all) done(null, found);
    else done(null, found[0].address, found[0].family);
  });
};

/**
 * No-op in a browser. Safe to call more than once; call it before constructing
 * a `SimplePool` or reading from a relay.
 */
export async function installNodeWebSocket(): Promise<void> {
  if (installed) return;
  // Browsers keep their own WebSocket. Under Node we always install `ws`, even
  // on Node >= 21 where a global already exists -- see the header.
  if (typeof process === 'undefined' || !process.versions?.node) return;

  const { default: WS } = await import('ws');

  // `ws` reports a close() that lands on a socket still in CONNECTING by
  // EMITTING an error, and an 'error' with no listener is rethrown -- so it
  // surfaces as `uncaughtException: WebSocket was closed before the connection
  // was established`. nostr-tools does exactly that from its connect timeout
  // (`this.ws?.close?.()`, added in 2.25.2) after clearing its own handler, so
  // every relay that timed out crashed out of the request. Measured against the
  // standalone build: two uncaught exceptions per sweep before this listener.
  //
  // A permanent no-op listener only stops the rethrow. nostr-tools still gets
  // its own `onerror`, and a relay that failed still reports `connected: false`,
  // so the connectivity check in community-favorites.ts is unaffected.
  //
  // It is also the one place that every relay socket of the server comes through, so
  // the rule for a relay address holds here (relay-address.ts). nostr-tools takes a
  // throw of the constructor as a relay that did not connect.
  class SafeWebSocket extends WS {
    constructor(url: string | URL, protocols: string | string[] = []) {
      const refusal = relayRefusal(String(url));
      if (refusal) throw new Error(`Relay refused: ${refusal}`);
      super(url, protocols, {
        headers: { 'User-Agent': USER_AGENT },
        maxPayload: MAX_MESSAGE_BYTES,
        // Not in @types/ws yet. `ws` keeps each piece of an unfinished message apart; 1 MiB is about 800 network packets.
        ...{ closeTimeout: CLOSE_TIMEOUT_MS, maxBufferedChunks: 4_096, maxFragments: 1_024 },
        // The size on the wire is then the size of the message.
        perMessageDeflate: false,
        ...(isConfiguredLocalRelay(String(url)) ? {} : { lookup: publicLookup }),
      });
      this.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') this.tooMuch(`a message over ${MAX_MESSAGE_BYTES} bytes`);
        this.terminate(); // `ws` would read on until the relay answers the close
      });
      // On the socket and not on 'message': that one leaves out pings and unfinished messages, and what comes during
      // the close counts too. Not before 'open': the first bytes would go to this listener and not to `ws`.
      const most = relayBytes.getStore() ?? RELAY_BYTES;
      let received = 0;
      this.on('upgrade', ({ socket }) => {
        const count = (chunk: Buffer) => {
          received += chunk.length;
          if (received <= most) return;
          socket.off('data', count);
          this.tooMuch(`more than ${most} bytes`);
          this.terminate();
        };
        this.on('open', () => {
          socket.on('data', count);
          // `ws` would wait, with no timer, until the relay has read all that we sent.
          socket.on('end', () => this.terminate());
        });
      });
      const limit = setTimeout(() => this.terminate(), OPEN_TIMEOUT_MS);
      for (const end of ['open', 'close']) this.once(end, () => clearTimeout(limit));
    }

    private tooMuch(what: string) {
      console.warn(`[server-nostr] closed ${new URL(this.url).host}: ${what}`);
    }

    send(data: string, ...rest: any[]) {
      if (Buffer.byteLength(data) <= RELAY_BYTES) return super.send(data, ...(rest as []));
      // Not a throw: nostr-tools sends in a promise that nobody waits for.
      this.tooMuch(`a message of ours over ${RELAY_BYTES} bytes`);
      this.terminate();
    }
  }

  (globalThis as any).WebSocket = SafeWebSocket; // for any copy loaded from here on
  setCjsPoolWebSocket(SafeWebSocket); // the CJS pool (the probe's own SimplePool)
  setCjsRelayWebSocket(SafeWebSocket); // the CJS relay (RelayManager's `Relay.connect`)
  const esmPool = await import('nostr-tools/pool');
  esmPool.useWebSocketImplementation(SafeWebSocket); // the ESM pool (fetchSharedFavorites')
  const esmRelay = await import('nostr-tools/relay');
  esmRelay.useWebSocketImplementation(SafeWebSocket); // the ESM relay

  installed = true;
}
