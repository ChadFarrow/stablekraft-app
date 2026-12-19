/**
 * ONE gate for every HTTP request this server sends to a Wavlake host (`wavlake.com` and
 * every subdomain, `feeds.wavlake.com` included: Wavlake's old feed URLs 302 there).
 *
 * Why one gate and not one pause per job: Wavlake refuses a burst with 429, and every job
 * had its own idea of a burst. The nightly lane paused 1.5 s, the weekly re-read 1.5 s,
 * nightly Step 5 (`parseExistingPublishers`) 100 ms, a podping refresh none at all, and
 * nothing stopped two of them running at once. A refused fetch then hid a row with no
 * tracks (`status: 'error'`): 547 Wavlake publisher rows went that way in 2026.
 *
 * The rules, for every caller at once:
 *  1. One request at a time, and each one starts at least WAVLAKE_MIN_SPACING_MS after the
 *     previous one started. Measured from the previous START, so a job that already sleeps
 *     1.5 s between feeds (the re-read) waits no longer than before.
 *  2. A 429 or 503 from Wavlake starts a cool-off: the longer of its `Retry-After` (capped at
 *     an hour) and a backoff that doubles with each refusal in a row (60 s, 120 s, ... 15 min).
 *     Any other answer ends the run of refusals.
 *  3. A request never waits more than WAVLAKE_MAX_WAIT_MS. When the queue or the cool-off
 *     would hold it longer, the gate answers ITSELF with a 429 (`Retry-After`, and the header
 *     WAVLAKE_GATE_HEADER: refused) and sends nothing. Every caller already handles a 429:
 *     `fetchFeedXmlWithUrl` throws "HTTP 429 Too Many Requests", which `isWavlakeRefusalFor` (the
 *     text AND a Wavlake URL) and `categorizeReparseError` read, and `recordRefreshFailure`
 *     writes nothing for it. So a
 *     job that keeps going after a refusal costs no request and no row. The wait limit also
 *     keeps the open routes (`refresh-by-url`, `POST /api/feeds`) from holding a request
 *     for minutes behind a queue that anyone can fill.
 *
 * Where it sits: `installWavlakeGate()` wraps `globalThis.fetch` once, from `register()` in
 * `instrumentation.ts`, so `fetchFeed`, `safeFetch` and every older bare `fetch` in the
 * server pass it — each redirect hop separately, since `safeFetch` follows them by hand.
 * The state lives on `globalThis`, so the bundles Next builds per route share one gate.
 * That is correct only while Railway runs ONE replica of the service (true on 2026-12-17);
 * a second replica would need the gate in the database or in Redis.
 *
 * Every caller of a Wavlake URL shares it, the anonymous ones too: `/api/fetch-rss`, `POST
 * /api/feeds`, `refresh-by-url`, and `/api/proxy-image` and `/api/proxy-audio` for a wavlake.com
 * URL (the proxy allowlist has wavlake.com). Media bytes are not on a Wavlake host (audio is on
 * CloudFront, cover art on storage.googleapis.com), so playback does not queue here. A caller
 * that fills the queue only gets the gate's own 429s, and a job checks `wavlakeGateRefusesNow()`
 * before it starts. `scripts/` run in their own process and do not load `instrumentation.ts`.
 *
 * Server only.
 */

/** The smallest gap between the starts of two Wavlake requests. 3,183 reads at this pace
 *  (the weekly re-read of 2026-12-17) drew no 429. */
export const WAVLAKE_MIN_SPACING_MS = 1500;
/** The longest a request waits in the queue or out a cool-off before the gate answers 429. */
export const WAVLAKE_MAX_WAIT_MS = 10_000;
/** Cool-off after the first refusal in a row; it doubles with each further one. */
export const WAVLAKE_COOL_OFF_BASE_MS = 60_000;
export const WAVLAKE_COOL_OFF_MAX_MS = 15 * 60_000;
/** A `Retry-After` longer than this is read as this. */
export const WAVLAKE_RETRY_AFTER_MAX_MS = 60 * 60_000;
/** Set on a 429 the gate wrote itself, so a log can tell it from Wavlake's own. */
export const WAVLAKE_GATE_HEADER = 'x-stablekraft-wavlake-gate';

/** `wavlake.com` or a subdomain of it. Dot-boundary: `wavlake.com.evil.net` is not Wavlake. */
export function isWavlakeHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'wavlake.com' || host.endsWith('.wavlake.com');
}

/**
 * Is this request gated? Every Wavlake host. Outside production, also the one `host:port` in
 * WAVLAKE_GATE_TEST_HOST, so the e2e proof can stand a loopback stub in for Wavlake (a stub
 * cannot answer for wavlake.com). Production never honours it.
 */
export function isGatedUrl(url: URL, env: Record<string, string | undefined> = process.env): boolean {
  if (isWavlakeHost(url.hostname)) return true;
  if (process.env.NODE_ENV === 'production' || env.NODE_ENV === 'production') return false;
  const testHost = env.WAVLAKE_GATE_TEST_HOST;
  return !!testHost && url.host === testHost;
}

/** `Retry-After` as milliseconds from `nowMs`: delta-seconds or an HTTP date. Null when absent or unreadable. */
export function parseRetryAfterMs(value: string | null | undefined, nowMs: number): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Math.min(Number(v) * 1000, WAVLAKE_RETRY_AFTER_MAX_MS);
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(0, at - nowMs), WAVLAKE_RETRY_AFTER_MAX_MS);
}

/** Backoff for the `n`th refusal in a row (n >= 1). */
export function coolOffMs(refusalsInARow: number): number {
  const n = Math.max(1, Math.floor(refusalsInARow));
  return Math.min(WAVLAKE_COOL_OFF_BASE_MS * 2 ** (n - 1), WAVLAKE_COOL_OFF_MAX_MS);
}

export interface WavlakeGateDeps {
  now: () => number;
  /** Resolves after `ms`, or early when `signal` aborts. Never rejects. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  spacingMs?: number;
  maxWaitMs?: number;
  log?: (message: string) => void;
}

export interface WavlakeGateStats {
  /** Requests the gate let through to Wavlake. */
  sent: number;
  /** 429/503 answers from Wavlake itself. */
  refusedByWavlake: number;
  /** 429s the gate wrote without sending anything. */
  refusedByGate: number;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

export class WavlakeGate {
  private tail: Promise<void> = Promise.resolve();
  private lastStart = Number.NEGATIVE_INFINITY;
  private coolUntil = 0;
  private refusalsInARow = 0;
  readonly stats: WavlakeGateStats = { sent: 0, refusedByWavlake: 0, refusedByGate: 0 };
  private readonly spacingMs: number;
  private readonly maxWaitMs: number;

  constructor(private readonly deps: WavlakeGateDeps) {
    // Slower is allowed, faster is not.
    this.spacingMs = Math.max(WAVLAKE_MIN_SPACING_MS, deps.spacingMs ?? WAVLAKE_MIN_SPACING_MS);
    this.maxWaitMs = Math.max(0, deps.maxWaitMs ?? WAVLAKE_MAX_WAIT_MS);
  }

  /** The cool-off end and the refusals in a row, for logs and tests. */
  snapshot(): { coolUntil: number; refusalsInARow: number; lastStart: number } {
    return { coolUntil: this.coolUntil, refusalsInARow: this.refusalsInARow, lastStart: this.lastStart };
  }

  /** Send `send()` through the gate. `signal` is the request's own; an abort while waiting rejects as fetch would. */
  async run(send: () => Promise<Response>, signal?: AbortSignal, label = ''): Promise<Response> {
    const { now, sleep } = this.deps;
    if (signal?.aborted) throw abortReason(signal);
    const deadline = now() + this.maxWaitMs;
    if (this.coolUntil > deadline) {
      return this.refuse(`cooling off after Wavlake refused (${this.refusalsInARow} in a row)`, this.coolUntil, label);
    }

    // Take a place in the queue: the next caller waits for this one to finish (or give up).
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const prev = this.tail;
    this.tail = prev.then(() => mine);
    try {
      const stopWaiting = new AbortController();
      const onAbort = () => stopWaiting.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      let gotSlot: boolean;
      try {
        gotSlot = await Promise.race([
          prev.then(() => true),
          sleep(Math.max(0, deadline - now()), stopWaiting.signal).then(() => false),
        ]);
      } finally {
        stopWaiting.abort();
        signal?.removeEventListener('abort', onAbort);
      }
      if (signal?.aborted) throw abortReason(signal);
      if (!gotSlot) return this.refuse('queue full', deadline + this.spacingMs, label);

      const startAt = Math.max(this.lastStart + this.spacingMs, this.coolUntil);
      if (startAt > deadline) return this.refuse('queue full', startAt, label);
      if (startAt > now()) await sleep(startAt - now(), signal);
      if (signal?.aborted) throw abortReason(signal);

      this.lastStart = now();
      this.stats.sent++;
      const res = await send();
      if (res.status === 429 || res.status === 503) {
        this.refusalsInARow++;
        this.stats.refusedByWavlake++;
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'), now()) ?? 0;
        const wait = Math.max(coolOffMs(this.refusalsInARow), retryAfter);
        this.coolUntil = now() + wait;
        this.deps.log?.(
          `⚠️ Wavlake answered ${res.status}${label ? ` for ${label}` : ''}: no Wavlake request for ${Math.round(wait / 1000)} s ` +
            `(refusal ${this.refusalsInARow} in a row${retryAfter ? `, Retry-After ${Math.round(retryAfter / 1000)} s` : ''})`
        );
      } else {
        this.refusalsInARow = 0;
      }
      return res;
    } finally {
      release();
    }
  }

  private refuse(reason: string, until: number, label: string): Response {
    this.stats.refusedByGate++;
    const seconds = Math.max(1, Math.ceil((until - this.deps.now()) / 1000));
    this.deps.log?.(`⚠️ Wavlake gate: ${reason}${label ? ` for ${label}` : ''}, answered 429 (retry in ${seconds} s), nothing sent`);
    return new Response(`Too Many Requests (StableKraft Wavlake gate: ${reason})`, {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'content-type': 'text/plain', 'retry-after': String(seconds), [WAVLAKE_GATE_HEADER]: 'refused' },
    });
  }
}

/** Timer sleep that resolves early on abort and leaves no timer behind. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

const GATE_KEY = Symbol.for('stablekraft.wavlakeGate');
const WRAPPED_KEY = Symbol.for('stablekraft.wavlakeGate.wrapped');

/** The process-wide gate (one per server, shared by every route bundle). */
export function wavlakeGate(): WavlakeGate {
  const g = globalThis as unknown as Record<symbol, WavlakeGate | undefined>;
  if (!g[GATE_KEY]) {
    g[GATE_KEY] = new WavlakeGate({ now: () => Date.now(), sleep: abortableSleep, log: (m) => console.warn(m) });
  }
  return g[GATE_KEY]!;
}

function requestUrl(input: unknown): URL | null {
  try {
    if (typeof input === 'string') return new URL(input);
    if (input instanceof URL) return input;
    if (input && typeof (input as Request).url === 'string') return new URL((input as Request).url);
  } catch {
    // Not an absolute URL: not ours to gate; fetch reports it as it always did.
  }
  return null;
}

/** `inner`, with every request to a Wavlake host sent through `gate`. */
export function gatedFetch(inner: typeof fetch, gate: WavlakeGate, marksFrom: unknown = inner): typeof fetch {
  const wrapped = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = requestUrl(input);
    if (!url || !isGatedUrl(url)) return inner(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
    return gate.run(() => inner(input, init), signal, url.href);
  }) as typeof fetch;
  // If Next patched fetch first, keep its marks, or it would patch again on top of this.
  for (const key of ['__nextPatched', '_nextOriginalFetch'] as const) {
    if (marksFrom && key in (marksFrom as any)) (wrapped as any)[key] = (marksFrom as any)[key];
  }
  (wrapped as any)[WRAPPED_KEY] = true;
  return wrapped;
}

/** Wrap `target.fetch` once. True when this call installed it. */
export function installWavlakeGate(target: { fetch: typeof fetch } = globalThis, gate: WavlakeGate = wavlakeGate()): boolean {
  if ((target.fetch as any)?.[WRAPPED_KEY]) return false;
  const original = target.fetch;
  target.fetch = gatedFetch(((input, init) => original.call(target, input, init)) as typeof fetch, gate, original);
  return true;
}

/** Is `fetchImpl` (default: the global fetch) behind the gate? */
export function wavlakeGateInstalled(fetchImpl: unknown = globalThis.fetch): boolean {
  return !!(fetchImpl as any)?.[WRAPPED_KEY];
}

/**
 * Would the gate answer a new Wavlake request with its own 429 now (a cool-off that ends more than
 * `WAVLAKE_MAX_WAIT_MS` from now)? A job checks it before its first Wavlake request: then it sends
 * nothing, and the first refusal it does meet is Wavlake's own answer to that request.
 */
export function wavlakeGateRefusesNow(gate: WavlakeGate = wavlakeGate(), now: number = Date.now()): boolean {
  return gate.snapshot().coolUntil > now + WAVLAKE_MAX_WAIT_MS;
}
