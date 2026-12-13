import { hasUnknownPaymentOutcome } from './keysend-outcome';

/**
 * The result line of the Boost sheet after a boost that paid at least one row.
 *
 * A row whose wallet call gave no answer (keysend-outcome.ts, `outcome: 'unknown'`) may have
 * been paid, so it is never called "not paid": a person who reads "not paid" sends again and
 * pays that row twice. Such rows are counted apart, as the AutoBoost toast does
 * (autoboost-outcome.ts, #348).
 */
export interface BoostResultLine {
  tone: 'success' | 'warning';
  text: string;
  /** True when some row needs a look: the sheet opens its per-row list. */
  showRows: boolean;
}

export function boostResultLine(
  failedRecipients: ReadonlyArray<{ error?: string | null }>
): BoostResultLine {
  const unconfirmed = failedRecipients.filter((r) => hasUnknownPaymentOutcome(r.error)).length;
  const notPaid = failedRecipients.length - unconfirmed;
  if (notPaid === 0 && unconfirmed === 0) {
    return { tone: 'success', text: 'Boost sent.', showRows: false };
  }
  const parts: string[] = [];
  if (notPaid > 0) {
    parts.push(`${notPaid} ${notPaid === 1 ? 'recipient was' : 'recipients were'} not paid`);
  }
  if (unconfirmed > 0) {
    parts.push(
      `${unconfirmed} ${unconfirmed === 1 ? 'payment' : 'payments'} could not be confirmed and may have been paid`
    );
  }
  const tail = unconfirmed > 0 ? ' Check your wallet before you send again.' : '';
  return {
    tone: 'warning',
    text: `Boost sent, but ${parts.join(', and ')}. The list above shows which.${tail}`,
    showRows: true,
  };
}
