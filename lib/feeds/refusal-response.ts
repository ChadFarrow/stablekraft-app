import { NextResponse } from 'next/server';
import { isWavlakeRefusal } from './reparse-plan';
import { wavlakeGate } from '../wavlake-gate';

/**
 * The answer of an open feed route (`refresh-by-url`, `POST /api/feeds`) when the feed host
 * refused us (429/503), or the Wavlake gate did in its cool-off: 429 with `Retry-After`, never a
 * 400/500 that reads as "the feed is broken", and never a row (recordRefreshFailure writes
 * nothing for a refusal). A caller such as the podping listener waits and sends again.
 */
export function refusalRetryAfterSeconds(now = Date.now()): number {
  const { coolUntil } = wavlakeGate().snapshot();
  return Math.max(1, Math.ceil((Math.max(coolUntil, now + 60_000) - now) / 1000));
}

/** A 429 answer when `errorMessage` is a refusal, else null. */
export function refusalResponse(errorMessage: string): NextResponse | null {
  if (!isWavlakeRefusal(errorMessage)) return null;
  const retryAfter = refusalRetryAfterSeconds();
  return NextResponse.json(
    { error: 'Feed host is rate limiting us; try again later', message: errorMessage, retryAfter },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } }
  );
}
