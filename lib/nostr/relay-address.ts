import { isSafePublicUrl, normalizeHost } from '../url-security';
import { configuredLocalRelays } from './relay';

/**
 * The one rule for a relay address that the SERVER opens. The address comes from somebody else: a request body, a
 * profile, a NIP-05 file, a saved list. `node-websocket.ts` asks it for every socket, so no caller can forget it, and
 * checks there each address that DNS returns. The browser opens its relays without it.
 *
 * Real lists hold odd entries. A refused relay is left out, and the others still work.
 */

/** Longer than the longest saved list on 2026-12-27 (40) with the shared relays of a note. */
export const MAX_RELAYS = 50;

/** The local relay that this build is configured for: a test or `next dev`, never production. */
export function isConfiguredLocalRelay(url: string): boolean {
  return (configuredLocalRelays() ?? []).some((local) => new URL(local).origin === new URL(url).origin);
}

/** Null when the server may open `raw`, else the reason. */
export function relayRefusal(raw: unknown): string | null {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return 'not a URL';
  if (isConfiguredLocalRelay(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== 'wss:') return 'not wss';
  const host = normalizeHost(url.hostname);
  if (!isSafePublicUrl(`https://${host}`).ok) return 'a private host';
  // The URL parser writes every form of an IPv4 address as four numbers, and an IPv6 address in brackets.
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.endsWith('.onion')) return 'not a public host name';
  return null;
}

/** The relays of `list` that the server may open: each once, in the same order, `MAX_RELAYS` at most. */
export function usableRelays(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set<string>(list.filter((url) => relayRefusal(url) === null))].slice(0, MAX_RELAYS);
}
