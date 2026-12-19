import { NextResponse } from 'next/server';
import { isWavlakeRefusalFor } from './refresh-failure';
import { wavlakeGate } from '../wavlake-gate';

/**
 * The answer of an open feed route (`refresh-by-url`, `POST /api/feeds`) when Wavlake refused
 * a read of a Wavlake `url` (429/503), or the Wavlake gate did in its cool-off: 429 with `Retry-After`, never a
 * 400/500 that reads as "the feed is broken", and never a row (recordRefreshFailure writes
 * nothing for a refusal). A caller such as the podping listener waits and sends again.
 */
export function refusalRetryAfterSeconds(now = Date.now()): number {
  const { coolUntil } = wavlakeGate().snapshot();
  return Math.max(1, Math.ceil((Math.max(coolUntil, now + 60_000) - now) / 1000));
}

/**
 * A 429 answer when `errorMessage` is a Wavlake refusal for `url`, else null. Another host's
 * 429/503 keeps the route's old answer (the podping consumer retries a 5xx).
 */
export function refusalResponse(errorMessage: string, url: string | null | undefined): NextResponse | null {
  if (!isWavlakeRefusalFor(url, errorMessage)) return null;
  const retryAfter = refusalRetryAfterSeconds();
  return NextResponse.json(
    { error: 'Feed host is rate limiting us; try again later', message: errorMessage, retryAfter },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } }
  );
}
