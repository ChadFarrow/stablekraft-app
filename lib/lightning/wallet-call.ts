/**
 * The stop of a split row's wallet call (value-splits.ts → BitcoinConnectProvider).
 *
 * Each split row has a timer (15 s, 30 s on Coinos). When it fires, the row is reported as "may have
 * been paid" and the boost moves on, but the wallet call keeps running: the provider can still be
 * waiting for the wallet to connect or unlock (`enable()`), or for the pause before a retry of the
 * same invoice. The person was told to check the wallet before sending again, so a payment that leaves
 * after that check can pay the recipient twice.
 *
 * So value-splits hands each row's wallet call a signal that it aborts when the row timer fires, and
 * the provider checks it with `walletCallStopped` right before it hands a payment to the wallet, with
 * no `await` between the check and the wallet call, and before each retry. A payment the wallet
 * already holds cannot be taken back (WebLN has no cancel): that row stays "may have been paid".
 */

export interface WalletCallOptions {
  /** Aborted when the row timer fires: no wallet payment call may start for the row after that. */
  signal?: AbortSignal;
}

/**
 * The answer when the provider did not start a wallet call because the row timer had fired. Nothing
 * was sent. The row was already reported as "may have been paid", so value-splits does not use this
 * answer. It names no word that value-splits.ts or BoostButton rewrites (no "timeout", no "keysend").
 */
export const WALLET_CALL_STOPPED_ERROR = 'Not sent: the wallet was not ready before this payment row timed out.';

/** True when the row timer fired: the caller must not start the wallet call. Logs with `console.warn` (kept in production). */
export function walletCallStopped(options: WalletCallOptions | undefined): boolean {
  if (!options?.signal?.aborted) return false;
  console.warn('⚠️ Wallet call not started: this split row already timed out and was reported as unconfirmed');
  return true;
}
