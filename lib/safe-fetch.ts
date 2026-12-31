import { isPrivateIp, isSafePublicUrl, normalizeHost } from './url-security';
import { withUserAgent } from './user-agent';

/**
 * The one outbound fetch for every route that retrieves a caller-supplied URL.
 *
 * `isSafePublicUrl()` alone was not enough, and the gap was not theoretical.
 * It validates the URL it is given and nothing else, so three things slipped
 * past it:
 *
 *  1. REDIRECTS. Every proxy route followed them (`fetch` defaults to
 *     `redirect: 'follow'`; proxy-image set it explicitly). So
 *     `https://attacker.example/a.png` → `302 → http://169.254.169.254/`
 *     reached the metadata endpoint with a URL that passed the guard. We now
 *     follow redirects by hand and re-run the guard on every hop.
 *  2. RESPONSE SIZE. `arrayBuffer()` and `text()` buffer whatever arrives, so a
 *     single large URL was an out-of-memory primitive on a shared Railway
 *     instance. Every read here is capped, and a declared `content-length` over
 *     the cap is refused before a byte is read.
 *  3. ROUTES THAT NEVER CALLED THE GUARD AT ALL — `/api/fetch-rss` and the
 *     three lnurl routes parsed the URL (or did not) and fetched it.
 *  4. THE DNS ANSWER. `isSafePublicUrl()` reads the URL as text. Every address
 *     that the name of a hop resolves to must be public too, and a name that
 *     does not resolve is refused. Only `fetchFeed` asked DNS until 2026-12-31.
 *
 * Residual risk: this is resolve-then-fetch, and undici resolves the name again
 * to connect. A DNS server that answers the check with a public address and the
 * connect with a private one (rebinding) still gets through. Closing that needs
 * a dialer pinned to the checked address.
 *
 * Pure except for the injected `fetchImpl` and `lookup`, so the logic is
 * unit-testable without a network (scripts/loopback-only.cjs answers for a whole route).
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Every address `host` resolves to. Test seam; the default asks the system resolver. */
export type LookupAll = (host: string) => Promise<string[]>;

/**
 * `getBuiltinModule`, not an import: lib/lightning/lnurl.ts takes this module into the
 * browser bundle, which has no `node:dns`. There this throws, so a fetch is refused; the
 * browser calls our own routes instead.
 */
const systemLookup: LookupAll = async (host) => {
  const dns = globalThis.process.getBuiltinModule('node:dns/promises');
  return (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);
};

/**
 * Null when every address `hostname` resolves to is public, else the reason.
 * An IP literal is checked as it stands; a name that does not resolve is refused.
 */
export async function checkResolvedHost(
  hostname: string,
  lookup: LookupAll = systemLookup
): Promise<string | null> {
  const host = normalizeHost(hostname).replace(/^\[|\]$/g, '');
  if (isPrivateIp(host)) return `private address ${host}`;
  if (host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  let addrs: string[];
  try {
    addrs = await lookup(host);
  } catch (err) {
    // Keep the resolver's code (ENOTFOUND, EAI_AGAIN): categorizeReparseError files
    // "enotfound" as DNS_LOOKUP_FAILED, which is what a dead host is.
    const code = (err as { code?: unknown })?.code;
    return `${host} does not resolve${typeof code === 'string' ? ` (${code})` : ''}`;
  }
  if (addrs.length === 0) return `${host} does not resolve`;
  const bad = addrs.find((a) => isPrivateIp(a));
  return bad ? `${host} resolves to private address ${bad}` : null;
}

/** Reject when `signal` fires first. `dns.lookup` itself cannot be aborted. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export interface SafeFetchOptions {
  /** Allow `http://` as well as `https://`. Default false. */
  allowHttp?: boolean;
  /** Redirect hops to follow, each re-validated. Default 3. */
  maxRedirects?: number;
  /** Abort a hop (its DNS lookup, and the wait for its headers) after this many milliseconds. Default 15000. */
  timeoutMs?: number;
  method?: string;
  /** Sent on every hop. Gets our User-Agent (lib/user-agent.js) unless it sets one. */
  headers?: Record<string, string>;
  /** Caller-supplied abort signal, combined with the timeout. */
  signal?: AbortSignal;
  /** Test seam. Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Test seam. Defaults to the system resolver. */
  lookup?: LookupAll;
}

export type SafeFetchResult =
  | { ok: true; response: Response; finalUrl: URL }
  /** `dnsRefusal` says what DNS answered. For the server's log only, never for the caller of a route. */
  | { ok: false; error: string; dnsRefusal?: string };

const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 15_000;

/** 3xx codes that carry a Location we should follow. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch `raw`, refusing any URL — initial or redirected-to — that
 * `isSafePublicUrl()` or its DNS answer rejects.
 *
 * The body is NOT read. Use `readCappedText` / `readCappedArrayBuffer` /
 * `cappedStream` so the size limit is applied.
 */
export async function safeFetch(
  raw: string,
  opts: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const {
    allowHttp = false,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    method = 'GET',
    headers,
    signal,
    fetchImpl = fetch as unknown as FetchLike,
    lookup,
  } = opts;

  const first = isSafePublicUrl(raw, { allowHttp });
  if (!first.ok) return { ok: false, error: first.error };

  let current: URL = first.url;
  // Never Node's default `node`: a host that logs or filters on the name sees who
  // is calling and where to read about it. A caller's own User-Agent wins.
  const sendHeaders = withUserAgent(headers);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const onAbort = () => timeout.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    let response: Response;
    try {
      const dnsRefusal = await unlessAborted(checkResolvedHost(current.hostname, lookup), timeout.signal);
      // The same words as for a host that is down: a caller must not learn our DNS answers.
      if (dnsRefusal) return { ok: false, error: 'Upstream request failed', dnsRefusal };
      response = await fetchImpl(current.toString(), {
        method,
        headers: sendHeaders,
        // The whole point: never let the platform follow a redirect for us.
        redirect: 'manual',
        signal: timeout.signal,
      });
    } catch {
      // Deliberately generic. The upstream error text is what makes a blind
      // SSRF non-blind, so it never reaches the caller.
      return {
        ok: false,
        error: signal?.aborted ? 'Request cancelled' : 'Upstream request failed',
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      return { ok: true, response, finalUrl: current };
    }

    const location = response.headers.get('location');
    if (!location) {
      // A 3xx with no Location is not a redirect we can follow; hand it back.
      return { ok: true, response, finalUrl: current };
    }

    if (hop === maxRedirects) {
      return { ok: false, error: `Too many redirects (limit ${maxRedirects})` };
    }

    // Location may be relative — resolve against the URL we just fetched.
    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch {
      return { ok: false, error: 'Invalid redirect target' };
    }

    // THE POINT OF THIS MODULE: re-validate every hop, not just the first.
    const check = isSafePublicUrl(next, { allowHttp });
    if (!check.ok) {
      return { ok: false, error: `Redirect target refused: ${check.error}` };
    }
    current = check.url;
  }

  return { ok: false, error: `Too many redirects (limit ${maxRedirects})` };
}

/**
 * True when the response declares more bytes than we are willing to read.
 * A missing or unparseable `content-length` returns false — the streaming
 * readers below still enforce the cap.
 */
export function declaredLengthExceeds(response: Response, maxBytes: number): boolean {
  const raw = response.headers.get('content-length');
  if (!raw) return false;
  const n = Number(raw);
  return Number.isFinite(n) && n > maxBytes;
}

export type CappedRead<T> = { ok: true; value: T } | { ok: false; error: string };

/** The whole body must be here in this time: `fetchFeed` gives a feed as long. */
export const BODY_TIMEOUT_MS = 30_000;

/**
 * Read the whole body, refusing anything over `maxBytes` or slower than `timeoutMs`.
 *
 * Checks the declared length first so an honest oversized response costs
 * nothing, then counts real bytes so a lying or chunked one is caught too.
 * safeFetch's own timer stops at the headers, so without this one a server that
 * sends one byte a minute held the request for ever.
 */
export async function readCappedArrayBuffer(
  response: Response,
  maxBytes: number,
  timeoutMs = BODY_TIMEOUT_MS
): Promise<CappedRead<Uint8Array>> {
  if (declaredLengthExceeds(response, maxBytes)) {
    return { ok: false, error: `Response exceeds ${maxBytes} bytes` };
  }

  const body = response.body;
  if (!body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { ok: false, error: `Response exceeds ${maxBytes} bytes` };
    }
    return { ok: true, value: buf };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let late = false;
  // A cancel ends the read that waits, with `done`.
  const timer = setTimeout(() => { late = true; reader.cancel().catch(() => {}); }, timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (late) return { ok: false, error: `Response took longer than ${timeoutMs} ms` };
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: `Response exceeds ${maxBytes} bytes` };
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock?.();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: out };
}

/** `readCappedArrayBuffer` decoded as UTF-8. */
export async function readCappedText(
  response: Response,
  maxBytes: number,
  timeoutMs = BODY_TIMEOUT_MS
): Promise<CappedRead<string>> {
  const buf = await readCappedArrayBuffer(response, maxBytes, timeoutMs);
  if (!buf.ok) return buf;
  return { ok: true, value: new TextDecoder().decode(buf.value) };
}

/**
 * Pass a body straight through to the client while enforcing the cap.
 *
 * For routes that must stream (audio, video) and cannot buffer. The stream
 * errors once the cap is passed, which surfaces to the client as a truncated
 * response rather than as an out-of-memory process.
 */
export function cappedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          controller.error(new Error(`Response exceeds ${maxBytes} bytes`));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

/** Byte caps, named so the numbers are not scattered across route files. */
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_FEED_BYTES = 12 * 1024 * 1024;
export const MAX_JSON_BYTES = 1 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 300 * 1024 * 1024;
