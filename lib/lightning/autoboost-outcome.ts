/**
 * What an AutoBoost reports, and which toast it shows, once some of its split rows are paid.
 *
 * `sendMultiRecipientPayment` calls a boost a success when ONE row is paid, and `isPartialSuccess`
 * is false below 50% paid. So a track-end AutoBoost that paid 2 of 5 rows reported `succeeded` with
 * no unpaid rows and toasted the full amount: most of the sats never left the wallet, and nothing
 * said so — not the listener's screen, not the Railway log, not the BoostFailure table. These two
 * helpers decide from `failedPayments` itself, whatever the rate.
 *
 * Kept dependency-free (type imports only), so it tests under `node:test`.
 * Tests: lib/lightning/autoboost-outcome.test.ts.
 */
import type { MultiRecipientResult } from './value-splits';

/** One unpaid row, in the shape `/api/lightning/log-boost` takes as `failedRecipients`. */
export interface UnpaidRecipient {
  name: string;
  amount: number;
  error: string;
}

/** Every row that got nothing, or `undefined` when every row was paid (the report then has no such key). */
export function unpaidRecipients(result: Pick<MultiRecipientResult, 'failedPayments'>): UnpaidRecipient[] | undefined {
  const failed = result.failedPayments ?? [];
  if (failed.length === 0) return undefined;
  return failed.map((payment) => ({
    name: payment.recipient.name || payment.recipient.address,
    amount: payment.amount,
    error: payment.result?.error || 'unknown error',
  }));
}

/**
 * The toast for an AutoBoost that paid at least one row: the old success text when every row was
 * paid, else a warning with the sats that went out and the rows that did not.
 *
 * A row with `outcome: 'unknown'` (the wallet did not confirm it, keysend-outcome.ts) may have been
 * paid, so it is not counted as "could not be paid" and its sats are not called "not sent": the
 * toast then says "confirmed" and asks the listener to check the wallet. With no such row the text
 * is the same as before.
 */
export function autoBoostToast(
  result: Pick<MultiRecipientResult, 'successfulPayments' | 'failedPayments'>,
  amount: number,
): { type: 'success' | 'warning'; message: string } {
  const failedPayments = result.failedPayments ?? [];
  if (failedPayments.length === 0) return { type: 'success', message: `Auto-boost: ${amount} sats ⚡` };
  const sent = (result.successfulPayments ?? []).reduce((sum, payment) => sum + payment.amount, 0);
  const unconfirmed = failedPayments.filter((payment) => payment.result?.outcome === 'unknown').length;
  const failed = failedPayments.length - unconfirmed;
  const notPaid = `${failed} recipient${failed === 1 ? '' : 's'} could not be paid.`;
  if (unconfirmed === 0) {
    return { type: 'warning', message: `Auto-boost: ${sent} of ${amount} sats sent. ${notPaid}` };
  }
  const parts = [`Auto-boost: ${sent} of ${amount} sats confirmed.`];
  if (failed > 0) parts.push(notPaid);
  parts.push(`${unconfirmed} payment${unconfirmed === 1 ? '' : 's'} could not be confirmed. Check your wallet.`);
  return { type: 'warning', message: parts.join(' ') };
}
