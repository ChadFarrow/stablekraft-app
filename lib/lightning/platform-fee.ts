import { ValueSplitsService, type SendKeysend, type SendPayment } from './value-splits';
import type { WalletProviderType } from './wallet-detection';

/**
 * The separate 2 sat StableKraft fee of a boost that a person sends (docs/boost-notes.md).
 *
 * It is paid as one split row, so it has the row's timer and stop signal: when the wallet gives no
 * answer in time the result is 'unknown', no wallet call for it starts after that, and no second
 * invoice is fetched. 'unknown' means "probably paid", never "failed": the wallet had the invoice.
 *
 * It never throws and nothing waits for it: the recipients are already paid.
 */
export interface FeeOutcome {
  status: 'sent' | 'failed' | 'unknown';
  error?: string;
}

export async function payPlatformFee(fee: {
  name: string;
  address: string;
  amount: number;
  message: string;
  metadata: Record<string, any>;
  sendPayment: SendPayment;
  sendKeysend: SendKeysend;
  walletType?: WalletProviderType;
}): Promise<FeeOutcome> {
  try {
    const result = await ValueSplitsService.sendMultiRecipientPayment(
      [{ name: fee.name, type: 'lnaddress', address: fee.address, split: 100 }],
      fee.amount,
      fee.sendPayment,
      fee.sendKeysend,
      fee.message,
      fee.metadata,
      undefined,
      fee.walletType
    );
    if (result.success) return { status: 'sent' };
    const row = result.failedPayments[0]?.result;
    return {
      status: row?.outcome === 'unknown' ? 'unknown' : 'failed',
      error: row?.error || result.errors.join(', ') || 'unknown error',
    };
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}
