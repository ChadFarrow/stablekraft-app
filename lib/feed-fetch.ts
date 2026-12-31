import { safeFetch, declaredLengthExceeds, MAX_FEED_BYTES, type FetchLike, type LookupAll } from './safe-fetch';
import { withUserAgent } from './user-agent';

/**
 * The guarded fetch for feed XML (and the chapters JSON a feed points at).
 *
 * A feed URL is not ours: `POST /api/feeds` and `/api/feeds/refresh-by-url` are open
 * to anyone, and a feed's own `<podcast:remoteItem feedUrl>` and `<podcast:chapters
 * url>` name further URLs. `parseRSSFeed` fetched them with a bare `fetch` — no check
 * against private addresses, redirects followed by the platform, and an uncapped
 * `response.text()` (PC20-Nostr survey, 2026-11-24). `safeFetch` checks the name and the
 * DNS answer of every hop; this adds ONE deadline over the whole fetch: the lookups, every
 * redirect hop and the body. `safeFetch`'s own timer stops when the headers arrive, so a
 * server that sends headers and then one byte a minute held the request for ever.
 *
 * The returned Response is a drop-in for `fetch`'s: `ok`, `status`, `text()`,
 * `json()`. Its body is capped, so `text()` rejects past `maxBytes` instead of
 * buffering whatever arrives. A refusal throws `FeedFetchError`, as a network failure
 * makes `fetch` throw, so existing `try`/`catch` blocks handle both.
 *
 * It is also the fetch for other small documents of a host that somebody else names: the
 * chapters of a feed, and the nostr.json of a NIP-05 name (`allowHttp: false`).
 */

/** Total budget for one feed fetch: DNS, every hop and the body. */
export const FEED_FETCH_TIMEOUT_MS = 30_000;

/** Plain `fetch` followed 20. Real feeds chain http → https → www → CDN. */
export const FEED_MAX_REDIRECTS = 10;

export class FeedFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedFetchError';
  }
}

export interface FeedFetchOptions {
  /** Total budget, see FEED_FETCH_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Body cap in bytes. Default MAX_FEED_BYTES (12 MiB). */
  maxBytes?: number;
  headers?: Record<string, string>;
  /** Default true: some feeds are still plain http. False refuses it on every hop. */
  allowHttp?: boolean;
  /** Test seam. Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Test seam. Defaults to the system resolver. */
  lookup?: LookupAll;
  /** Test seam. Defaults to process.env. */
  env?: Record<string, string | undefined>;
}

/**
 * The timeout text. It must contain "timeout": `categorizeReparseError`
 * (lib/feeds/reparse-plan.ts) files a run's failures by their text, and "timed out" would
 * land in PARSE_ERROR (the parser's wrapper says "Failed to parse RSS feed: …").
 */
const timeoutMessage = (ms: number) => `Feed fetch timeout after ${ms} ms`;

/**
 * The e2e harness (`npm run e2e:block`) serves its feeds from 127.0.0.1. It sets
 * FEED_FETCH_ALLOW_LOOPBACK=1 on `next dev`. Never honoured in production, and only
 * for a loopback literal — not for any other private address, and not for a name.
 */
export function loopbackEscapeAllowed(
  url: string,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (process.env.NODE_ENV === 'production' || env.NODE_ENV === 'production') return false;
  if (env.FEED_FETCH_ALLOW_LOOPBACK !== '1') return false;
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/** Pass the body through, erroring (and cancelling the upstream) past `maxBytes` or at the `deadline`. `ended`: all of it came. */
function capBody(
  body: ReadableStream<Uint8Array>, maxBytes: number, url: string, deadline: AbortSignal, ended: () => void
): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        deadline.addEventListener('abort', () => controller.error(deadline.reason), { once: true });
      },
      flush: ended,
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          console.warn(`⚠️ Feed too large: ${url} sent more than ${maxBytes} bytes, refused`);
          controller.error(new FeedFetchError(`Response exceeds ${maxBytes} bytes`));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Fetch a feed URL through the guard. See the module comment.
 * Throws FeedFetchError when the URL, a redirect, a DNS answer or the size is refused.
 */
/** A feed response, plus the URL it was served from after any redirects (the input when none). */
export type FeedResponse = Response & { finalUrl: string };

export async function fetchFeed(url: string, opts: FeedFetchOptions = {}): Promise<FeedResponse> {
  const {
    timeoutMs = FEED_FETCH_TIMEOUT_MS,
    maxBytes = MAX_FEED_BYTES,
    headers,
    allowHttp = true,
    fetchImpl = fetch as unknown as FetchLike,
    lookup,
    env = process.env,
  } = opts;

  // The timer holds the controller. `AbortSignal.timeout` did not hold: `AbortSignal.any` below keeps its sources
  // weakly, so Node could collect the signal while a body was open, and that read then had no end.
  const late = new AbortController();
  const deadline = late.signal;
  const timer = setTimeout(
    () => late.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), // the words of AbortSignal.timeout
    timeoutMs
  );
  timer.unref();
  // `cache: 'no-store'`: on a cacheable fetch Next tees the body and buffers one copy
  // in full to store it, outside the cap.
  const withDeadline = (u: string, init?: RequestInit) =>
    fetchImpl(u, {
      ...init,
      cache: 'no-store',
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });

  let response: Response;
  let finalUrl = url;
  if (loopbackEscapeAllowed(url, env)) {
    try {
      // The loopback escape skips safeFetch, so it adds the User-Agent itself.
      response = await withDeadline(url, { headers: withUserAgent(headers), redirect: 'manual' });
    } catch {
      throw new FeedFetchError(deadline.aborted ? timeoutMessage(timeoutMs) : 'Upstream request failed');
    }
  } else {
    const got = await safeFetch(url, {
      allowHttp,
      maxRedirects: FEED_MAX_REDIRECTS,
      timeoutMs,
      signal: deadline,
      headers,
      fetchImpl: withDeadline,
      lookup,
    });
    if (!got.ok) {
      const why = got.dnsRefusal ? `Refused: ${got.dnsRefusal}` : deadline.aborted ? timeoutMessage(timeoutMs) : got.error;
      console.warn(`⚠️ Feed fetch refused or failed: ${url} — ${why}`);
      throw new FeedFetchError(why);
    }
    response = got.response;
    finalUrl = got.finalUrl.toString();
  }

  if (declaredLengthExceeds(response, maxBytes)) {
    await response.body?.cancel().catch(() => {});
    console.warn(`⚠️ Feed too large: ${url} declares ${response.headers.get('content-length')} bytes (cap ${maxBytes}), refused`);
    throw new FeedFetchError(`Response exceeds ${maxBytes} bytes`);
  }

  const body =
    response.body && !NULL_BODY_STATUSES.has(response.status) ? capBody(response.body, maxBytes, url, deadline, () => clearTimeout(timer)) : null;
  return Object.assign(
    new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    { finalUrl }
  );
}
