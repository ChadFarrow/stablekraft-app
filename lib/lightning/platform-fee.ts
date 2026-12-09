/**
 * The 2 sat StableKraft fee: one LNURL payment to the platform Lightning Address, sent after a
 * boost that paid. It is a payment of its own, never a split row (Chad, 2026-12-08: "we've always
 * just read what's in the value block for stablekraft and paid that with the 2 sat stablekraft fee
 * on top"). Chapter AutoBoost sends it too since 2026-12-09 (Chad, Telegram 599).
 *
 * The same steps as BoostButton's `sendPlatformFeeMetaboost`:
 * - BoostBox keeps the Helipad record, and its `desc` becomes the LNURL comment.
 * - `sendPayment` RESOLVES with `{ error }` on failure; it does not throw. So the result is
 *   checked and turned into a throw, and the caller reports `feeStatus: 'failed'`.
 * - No retry here on purpose: `sendPayment` retries no-route and timeout itself, and a retry from
 *   out here pays a fresh invoice, twice over when the first one settled but reported failure.
 */
import { APP_NAME } from '@/lib/constants';
import { LIGHTNING_CONFIG } from './config';

export interface PlatformFeeDeps {
  sendPayment: (invoice: string) => Promise<{ preimage?: string; error?: string }>;
  payLightningAddress?: (address: string, amountSats: number, comment?: string) => Promise<{ invoice: string }>;
  storeMetadata?: (
    helipadMetadata: Record<string, any>,
    recipientName?: string,
    recipientAddress?: string,
    split?: number,
  ) => Promise<{ desc: string; url: string } | null>;
}

export interface PlatformFeeParams {
  trackTitle?: string;
  /** The Helipad metadata of the boost this fee follows. It is copied, never changed. */
  helipadMetadata: Record<string, any>;
  /** BoostBox URLs of that boost; the first becomes `boost_link`. */
  boostboxUrls?: string[];
}

/** Throws when the fee was not paid. */
export async function sendPlatformFee(params: PlatformFeeParams, deps: PlatformFeeDeps): Promise<void> {
  const fee = LIGHTNING_CONFIG.platform.fee || 2;
  const address = LIGHTNING_CONFIG.platform.lightningAddress;
  const message = `Metaboost for ${params.trackTitle || 'track'} - Platform fee`;

  const payLightningAddress = deps.payLightningAddress
    ?? (async (a: string, sats: number, comment?: string) => (await import('./lnurl')).LNURLService.payLightningAddress(a, sats, comment));
  const storeMetadata = deps.storeMetadata
    ?? (async (...args: Parameters<NonNullable<PlatformFeeDeps['storeMetadata']>>) => (await import('./boostbox')).BoostBoxService.storeMetadata(...args));

  let comment: string | undefined = message;
  if (LIGHTNING_CONFIG.features.boostbox) {
    const metadata: Record<string, any> = {
      ...params.helipadMetadata,
      value_msat: fee * 1000,
      value_msat_total: fee * 1000,
      message,
      name: APP_NAME,
      uuid: `metaboost-${Date.now()}-${Math.floor(Math.random() * 999)}`,
    };
    if (params.boostboxUrls && params.boostboxUrls.length > 0) metadata.boost_link = params.boostboxUrls[0];
    const stored = await storeMetadata(metadata, APP_NAME, address, 100);
    if (stored) comment = stored.desc;
  }

  const { invoice } = await payLightningAddress(address, fee, comment);
  const result = await deps.sendPayment(invoice);
  if (result.error) throw new Error(result.error);
}

export interface PlatformFeeReport {
  feeStatus: 'sent' | 'failed';
  feeError?: string;
}

/**
 * sendPlatformFee for a caller that only reports the result: it never throws, and a failure always carries a
 * reason. An error with an empty message (or a thrown non-Error) used to read as falsy and report the fee as
 * sent (review of #338).
 */
export async function trySendPlatformFee(params: PlatformFeeParams, deps: PlatformFeeDeps): Promise<PlatformFeeReport> {
  try {
    await sendPlatformFee(params, deps);
    return { feeStatus: 'sent' };
  } catch (error) {
    const reason = error instanceof Error ? error.message : error == null ? '' : String(error);
    return { feeStatus: 'failed', feeError: reason.trim() || 'Platform fee failed' };
  }
}
