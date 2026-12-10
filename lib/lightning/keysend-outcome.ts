/**
 * What a failed keysend means for the money: did nothing leave the wallet, or is the result unknown?
 *
 * A keysend has no invoice. Each call makes a new preimage and payment hash, so each call is a new,
 * independent payment. A keysend is therefore sent ONCE (Chad, 2026-12-09: "Keysend should just send
 * once"): never again after an error, and never followed by a second payment to the same row (the
 * LNURL fallback in value-splits.ts) unless the error proves that nothing was sent.
 *
 * 'failed'  — the wallet refused before sending, or the network found no route: nothing was paid,
 *             so a fallback to another payment method is safe.
 * 'unknown' — anything else, a timeout and a generic "payment failed" included: the payment may
 *             still be in flight and settle. The row reports PAYMENT_OUTCOME_UNKNOWN_ERROR.
 */

/**
 * The error for a payment whose result the wallet did not confirm. It reaches the boost dialog and
 * the boost report as written, so it names no word that value-splits.ts rewrites, and not the word
 * "keysend", which BoostButton turns into a "wallet does not support keysend" message.
 */
export const PAYMENT_OUTCOME_UNKNOWN_ERROR =
  'The wallet did not confirm this payment, so it may have been paid. Check your wallet before you send it again.';

/** The AutoBoost toast when a payment of the boost was not confirmed (screen often off: the report is the record). */
export const AUTO_BOOST_UNCONFIRMED_TOAST = 'Auto-boost: the wallet did not confirm a payment. Check your wallet.';

export type KeysendFailureKind = 'failed' | 'unknown';

// Wallet refusals before anything is sent, and a final "no route". Lower case.
const DEFINITE_FAILURE_PHRASES = [
  'failure_reason_no_route',
  'no route',
  'failure_reason_insufficient_balance',
  'insufficient',
  'user rejected',
  'user cancelled',
  'user canceled',
  'rejected by user',
  'command not implemented',
  'not implemented yet',
  'quota',
  'budget',
  'rate limit',
];

// NIP-47 error codes that a wallet service returns before it sends anything.
const DEFINITE_FAILURE_CODES = new Set([
  'INSUFFICIENT_BALANCE',
  'QUOTA_EXCEEDED',
  'RATE_LIMITED',
  'RESTRICTED',
  'UNAUTHORIZED',
  'NOT_IMPLEMENTED',
]);

export function keysendFailureKind(errorMessage: string, errorCode?: string): KeysendFailureKind {
  if (errorCode && DEFINITE_FAILURE_CODES.has(errorCode)) return 'failed';
  const text = errorMessage.toLowerCase();
  return DEFINITE_FAILURE_PHRASES.some((phrase) => text.includes(phrase)) ? 'failed' : 'unknown';
}

/** True when a reported error (a row's, or several joined) holds an unconfirmed payment. */
export function hasUnknownPaymentOutcome(reason: string | null | undefined): boolean {
  return !!reason && reason.includes(PAYMENT_OUTCOME_UNKNOWN_ERROR);
}
