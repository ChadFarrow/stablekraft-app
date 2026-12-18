import { ValueRecipient, ValueTag } from './value-parser';
import { LNURLService } from './lnurl';
import { isFountainRecipient, deriveFountainLightningAddress } from './fountain';
import { LIGHTNING_CONFIG } from './config';
import { BoostBoxService } from './boostbox';
import type { WalletProviderType } from './wallet-detection';
import { withTimeLimit } from '@/lib/time-limit';
import { keysendFailureKind, PAYMENT_OUTCOME_UNKNOWN_ERROR } from './keysend-outcome';
import { isPreimageOf } from './lnurl-description-hash';
import { checkRoutingRecords, ROUTING_RECORD_REFUSED_ERROR } from './routing-record';
import type { WalletCallOptions } from './wallet-call';

/** What a keysend call answers. `outcome: 'unknown'`: the wallet did not confirm the result. */
type KeysendAnswer = { preimage?: string; error?: string; outcome?: 'unknown' };
export type SendKeysend = (pubkey: string, amount: number, message?: string, helipadMetadata?: any, options?: WalletCallOptions) => Promise<KeysendAnswer>;
/** `options.signal` is the row's stop (wallet-call.ts). */
export type SendPayment = (invoice: string, options?: WalletCallOptions) => Promise<{ preimage?: string; error?: string }>;

export interface PaymentResult {
  success: boolean;
  preimage?: string;
  error?: string;
  recipient?: string;
  amount?: number;
  boostboxUrl?: string;
  /**
   * 'unknown': the wallet did not confirm the result, so the payment may have gone through. Such a
   * row is never paid again by another route (keysend-outcome.ts), and reports
   * PAYMENT_OUTCOME_UNKNOWN_ERROR.
   */
  outcome?: 'unknown';
}

export interface ValueSplitPayment {
  recipient: ValueRecipient;
  amount: number;
  result?: PaymentResult;
}

export interface MultiRecipientResult {
  success: boolean;
  totalAmount: number;
  successfulPayments: ValueSplitPayment[];
  failedPayments: ValueSplitPayment[];
  errors: string[];
  primaryPreimage?: string; // First successful preimage
  isPartialSuccess?: boolean; // True if 50%+ succeeded but not 100%
  successRate?: number; // 0-1 ratio of successful payments
  boostboxUrls?: string[]; // BoostBox URLs from LNURL payments
}

export class ValueSplitsService {
  /**
   * Calculate payment amounts for each recipient based on their split percentages
   */
  static calculateSplitAmounts(
    recipients: ValueRecipient[],
    totalAmount: number
  ): Array<{ recipient: ValueRecipient; amount: number }> {
    // Ensure splits are numeric to prevent string concatenation bugs
    // (e.g., "50" + "50" = "5050" instead of 100)
    const totalSplits = recipients.reduce((sum, r) => sum + Number(r.split), 0);

    if (totalSplits === 0) {
      console.warn('No splits defined for recipients');
      return [];
    }

    // Calculate amounts and ensure minimum 1 sat per recipient
    const splits = recipients.map(recipient => ({
      recipient,
      amount: Math.max(1, Math.floor((Number(recipient.split) / totalSplits) * totalAmount)),
    }));

    // Adjust for rounding errors by adding remaining sats to largest recipient
    const totalCalculated = splits.reduce((sum, s) => sum + s.amount, 0);
    const difference = totalAmount - totalCalculated;

    if (difference !== 0) {
      const largestSplit = splits.reduce((max, current) =>
        current.amount > max.amount ? current : max
      );
      largestSplit.amount += difference;
    }

    return splits.filter(split => split.amount > 0);
  }

  /**
   * Send payments to multiple recipients using value splits
   */
  static async sendMultiRecipientPayment(
    recipients: ValueRecipient[],
    totalAmount: number,
    sendPayment: SendPayment,
    sendKeysend: SendKeysend,
    message?: string,
    helipadMetadata?: any,
    onProgress?: (recipientKey: string, status: 'sending' | 'success' | 'failed', error?: string, amount?: number) => void,
    walletType?: WalletProviderType,
    supportsKeysend?: boolean
  ): Promise<MultiRecipientResult> {
    const splitAmounts = this.calculateSplitAmounts(recipients, totalAmount);
    const successfulPayments: ValueSplitPayment[] = [];
    const failedPayments: ValueSplitPayment[] = [];
    const errors: string[] = [];
    const boostboxUrls: string[] = [];

    console.log(`⚡ Sending ${totalAmount} sats to ${splitAmounts.length} recipients`);

    // Process each recipient
    for (let i = 0; i < splitAmounts.length; i++) {
      const { recipient, amount } = splitAmounts[i];

      // Add minimal delay between payments to avoid overwhelming wallets
      // Fast wallets (Alby Hub, browser extensions) handle rapid payments well
      const isSlowWallet = walletType === 'coinos';
      const betweenDelay = isSlowWallet ? 300 : 100; // 300ms for Coinos, 100ms debounce for fast wallets

      // Only add delay between payments (not before the first one)
      if (i > 0) {
        await new Promise(resolve => setTimeout(resolve, betweenDelay));
      }

      // Notify that this payment is starting
      if (onProgress) {
        onProgress(`${recipient.name || 'Unknown'}|${recipient.address}`, 'sending', undefined, amount);
      }

      let result: PaymentResult;

      // The row's result when the wallet did not confirm it: the payment may have gone through.
      const unknownResult = (): PaymentResult => ({
        success: false,
        outcome: 'unknown',
        error: PAYMENT_OUTCOME_UNKNOWN_ERROR,
        recipient: recipient.address,
        amount,
      });

      // Set when this row's timer fires. The row is then reported as "may have been paid" and the
      // loop moves on, but its wallet call keeps running. From then on no new payment for this row
      // may start: no fallback after a late answer, and no invoice paid after a slow LNURL server.
      // The person was told to check the wallet before sending again, so a payment that lands after
      // that check could pay this recipient twice (keysend-outcome.ts).
      let rowTimedOut = false;
      // Aborted together with rowTimedOut, and handed to every wallet call of this row. A call that
      // started before the timer can still be waiting in the provider (a wallet unlock, the pause
      // before a retry); the provider checks this right before it hands the payment to the wallet,
      // so that call pays nothing after the row was reported (wallet-call.ts).
      const rowStop = new AbortController();
      const walletCall: WalletCallOptions = { signal: rowStop.signal };
      // The invoice the wallet got, with the payee's LUD-21 verify URL when its server gives one.
      let rowInvoice: { invoice: string; verifyUrl?: string } | undefined;
      const sendPaymentForRow = (invoice: string, verifyUrl?: string) => {
        if (rowTimedOut) {
          console.warn('⚠️ Invoice not paid: this row already timed out and was reported as unconfirmed');
          return Promise.resolve({ error: PAYMENT_OUTCOME_UNKNOWN_ERROR });
        }
        rowInvoice = { invoice, verifyUrl };
        return sendPayment(invoice, walletCall);
      };

      try {
        // Add timeout wrapper for faster failures
        const paymentPromise = (async () => {
          // Fountain asked to be paid over LNURL rather than keysend. Their recipients are
          // published as node entries pointing at a shared pubkey, so this has to be checked
          // before the type dispatch below — by the time we're inside the `node` branch the
          // recipient is indistinguishable from any other keysend destination.
          if (isFountainRecipient(recipient)) {
            const fountainAddress = deriveFountainLightningAddress(recipient);
            if (fountainAddress) {
              console.log(`⚡ Paying Fountain recipient ${fountainAddress} over LNURL (keysend skipped by request)`);
              return await this.payLightningAddress(
                { ...recipient, type: 'lnaddress', address: fountainAddress },
                amount,
                message,
                sendPaymentForRow,
                helipadMetadata
              );
            }
            // No Lightning Address anywhere in the feed entry — only an opaque account id. Fall
            // through to keysend so the artist is still paid; payKeysend carries customKey/
            // customValue as TLV records so Fountain can still tell whose account to credit.
            console.log(`⚡ Fountain recipient ${recipient.name || recipient.address.slice(0, 20)} has no Lightning Address, falling back to keysend`);
          }

          if (recipient.type === 'lnaddress' && LNURLService.isLightningAddress(recipient.address)) {
            // If we have keysend fallback info from Lightning Address lookup, try keysend first
            // Keysend is preferred because it includes Helipad metadata for podcast apps
            // This enables better integration with podcast players that support Helipad protocol
            // Skip keysend if wallet doesn't support it (e.g., Cashu wallets)
            if (recipient.keysendFallback && supportsKeysend !== false) {
              console.log(`⚡ Trying keysend first for ${recipient.address} (has keysend fallback)`);

              // Merge keysend custom records with Helipad metadata
              const keysendMetadata = {
                ...helipadMetadata,
                // Add Alby/Fountain routing records if present
                ...(recipient.keysendFallback.customKey && recipient.keysendFallback.customValue ? {
                  customRecords: {
                    [recipient.keysendFallback.customKey]: recipient.keysendFallback.customValue,
                  }
                } : {})
              };

              const keysendResult = await this.payKeysend(
                { ...recipient, type: 'node', address: recipient.keysendFallback.pubkey },
                amount,
                message,
                sendKeysend,
                keysendMetadata,
                walletCall
              );

              if (keysendResult.success) {
                console.log(`✅ Keysend succeeded for ${recipient.address}`);
                return keysendResult;
              }

              // A keysend whose result is unknown may have paid: never pay this row again over LNURL.
              if (keysendResult.outcome === 'unknown') {
                return keysendResult;
              }

              // The answer came after the row timer: the row is already reported, so no fallback.
              if (rowTimedOut) {
                console.warn('⚠️ LNURL fallback skipped: the keysend answered after this row timed out');
                return unknownResult();
              }

              // Keysend surely failed (nothing was sent), fall back to LNURL
              console.warn(`⚠️ Keysend failed for ${recipient.address}, falling back to LNURL: ${keysendResult.error}`);
            }

            // Pay via Lightning Address (LNURL) - either as fallback or primary method
            return await this.payLightningAddress(recipient, amount, message, sendPaymentForRow, helipadMetadata);
          } else if (recipient.type === 'node') {
            // If wallet doesn't support keysend and we have LNURL fallback, use it directly
            if (supportsKeysend === false && recipient.lnurlFallback) {
              console.log(`⚡ Wallet doesn't support keysend, using LNURL fallback for ${recipient.name || recipient.address.slice(0, 20)}`);
              const lnurlRecipient: ValueRecipient = {
                ...recipient,
                type: 'lnaddress',
                address: recipient.lnurlFallback
              };
              return await this.payLightningAddress(lnurlRecipient, amount, message, sendPaymentForRow, helipadMetadata);
            }

            // If wallet doesn't support keysend and no fallback, return error
            if (supportsKeysend === false) {
              return {
                success: false,
                error: 'Keysend not supported and no LNURL fallback available',
                recipient: recipient.address,
                amount
              };
            }

            // Pay via keysend (with Helipad metadata)
            const keysendResult = await this.payKeysend(recipient, amount, message, sendKeysend, helipadMetadata, walletCall);

            // If keysend surely failed (nothing was sent) and the recipient has a Lightning Address
            // fallback, try LNURL. Not after a keysend whose result is unknown: it may have paid.
            if (!keysendResult.success && keysendResult.outcome !== 'unknown' && recipient.lnurlFallback) {
              // The answer came after the row timer: the row is already reported, so no fallback.
              if (rowTimedOut) {
                console.warn('⚠️ LNURL fallback skipped: the keysend answered after this row timed out');
                return unknownResult();
              }
              console.warn(`⚠️ Keysend failed for ${recipient.name || recipient.address.slice(0, 20)}, trying LNURL fallback: ${recipient.lnurlFallback}`);
              const lnurlRecipient: ValueRecipient = {
                ...recipient,
                type: 'lnaddress',
                address: recipient.lnurlFallback
              };
              return await this.payLightningAddress(lnurlRecipient, amount, message, sendPaymentForRow, helipadMetadata);
            }

            return keysendResult;
          } else {
            return {
              success: false,
              error: `Unsupported recipient type: ${recipient.type}`,
              recipient: recipient.address,
              amount
            };
          }
        })();

        // Timeout varies by wallet type: Coinos is slow, 15s is plenty for fast wallets.
        // The payment is still in flight when this fires and may settle, so the row is reported
        // as unknown, not as failed (keysend-outcome.ts), and no new payment for it starts
        // (rowTimedOut, and rowStop for a wallet call that is still waiting in the provider).
        const timeoutMs = isSlowWallet ? 30000 : 15000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<PaymentResult>((resolve) => {
          timer = setTimeout(() => {
            rowTimedOut = true;
            rowStop.abort();
            // The wallet's answer can get lost while the payment lands, so ask the payee once.
            void this.paidAtPayee(rowInvoice).then((paid) => {
              resolve(paid
                ? { success: true, preimage: paid.preimage, recipient: recipient.address, amount }
                : unknownResult());
            });
          }, timeoutMs);
        });
        // While the payee is asked, a late success still counts. A late failure does not: the row
        // keeps the timer's answer.
        const walletAnswer = paymentPromise.then(
          (answer) => (rowTimedOut && !answer.success ? timeoutPromise : answer),
          (error) => {
            if (rowTimedOut) return timeoutPromise;
            throw error;
          }
        );

        try {
          result = await Promise.race([walletAnswer, timeoutPromise]);
        } finally {
          clearTimeout(timer);
        }

        const payment: ValueSplitPayment = { recipient, amount, result };

        if (result.success) {
          successfulPayments.push(payment);
          if (result.boostboxUrl) {
            boostboxUrls.push(result.boostboxUrl);
          }
          // Notify success
          if (onProgress) {
            onProgress(`${recipient.name || 'Unknown'}|${recipient.address}`, 'success', undefined, amount);
          }
        } else {
          failedPayments.push(payment);
          errors.push(`${recipient.name || recipient.address}: ${result.error}`);
          console.error(`❌ ${recipient.name || recipient.address.slice(0, 20)}: ${result.error}`);
          // Notify failure
          if (onProgress) {
            onProgress(`${recipient.name || 'Unknown'}|${recipient.address}`, 'failed', result.error, amount);
          }
        }
      } catch (error) {
        // Extract the actual Lightning error message
        let errorMessage = 'Unknown error';
        if (error instanceof Error) {
          errorMessage = error.message;
          // Check for common Lightning errors and provide clearer messages
          if (errorMessage.includes('no route') || errorMessage.includes('unreachable via Lightning Network')) {
            errorMessage = 'Cannot find payment route - recipient may be offline';
          } else if (errorMessage.includes('insufficient')) {
            errorMessage = 'Insufficient balance in wallet';
          } else if (errorMessage.includes('timeout') || errorMessage.includes('experiencing issues')) {
            errorMessage = 'Payment timeout - recipient may be experiencing issues';
          } else if (errorMessage.includes('rejected') || errorMessage.includes('cancelled')) {
            errorMessage = 'Payment rejected or cancelled';
          } else if (errorMessage.includes('NetworkError') || errorMessage.includes('fetch')) {
            errorMessage = 'Network error - check your connection';
          } else if (errorMessage.includes('HTTP 4') || errorMessage.includes('HTTP 5')) {
            errorMessage = 'Recipient server error - they may be experiencing downtime';
          }
        }

        const payment: ValueSplitPayment = {
          recipient,
          amount,
          result: { success: false, error: errorMessage, recipient: recipient.address, amount }
        };

        failedPayments.push(payment);
        errors.push(`${recipient.name || recipient.address}: ${errorMessage}`);
        console.error(`❌ ${recipient.name || recipient.address.slice(0, 20)}: ${errorMessage}`);
        // Notify failure
        if (onProgress) {
          onProgress(`${recipient.name || 'Unknown'}|${recipient.address}`, 'failed', errorMessage, amount);
        }
      }
    }

    const success = successfulPayments.length > 0;
    const primaryPreimage = successfulPayments[0]?.result?.preimage;
    const successRate = successfulPayments.length / splitAmounts.length;

    console.log(`📊 Multi-recipient payment complete: ${successfulPayments.length}/${splitAmounts.length} successful (${Math.round(successRate * 100)}%)`);

    // Consider partial success (>= 50%) as overall success for better UX
    const isPartialSuccess = successRate >= 0.5 && successRate < 1.0;

    return {
      success,
      totalAmount,
      successfulPayments,
      failedPayments,
      errors: isPartialSuccess ?
        [`Partial success: ${successfulPayments.length}/${splitAmounts.length} recipients received payment`] :
        errors,
      primaryPreimage,
      isPartialSuccess,
      successRate,
      boostboxUrls: boostboxUrls.length > 0 ? boostboxUrls : undefined
    };
  }

  /**
   * Pay to a Lightning Address recipient.
   * When helipadMetadata is provided and BoostBox is enabled, stores the
   * metadata in BoostBox and uses the returned description as the LNURL
   * invoice comment so recipients can retrieve full payment context.
   */
  private static async payLightningAddress(
    recipient: ValueRecipient,
    amount: number,
    message: string | undefined,
    sendPayment: (invoice: string, verifyUrl?: string) => Promise<{ preimage?: string; error?: string }>,
    helipadMetadata?: Record<string, any>
  ): Promise<PaymentResult> {
    try {
      // Store metadata in BoostBox for LNURL payments (graceful degradation)
      let comment = message;
      let boostboxUrl: string | undefined;
      if (LIGHTNING_CONFIG.features.boostbox && helipadMetadata) {
        const boostboxResult = await BoostBoxService.storeMetadata(
          helipadMetadata,
          recipient.name,
          recipient.address,
          recipient.split ? Number(recipient.split) : 1
        );
        if (boostboxResult) {
          comment = boostboxResult.desc;
          boostboxUrl = boostboxResult.url;
        }
      }

      const { invoice, verify } = await LNURLService.payLightningAddress(
        recipient.address,
        amount,
        comment
      );

      const result = await sendPayment(invoice, verify);

      // The wallet gave up waiting, which does not prove that nothing was paid: an NWC reply can get
      // lost. A new boost fetches a new invoice, so never call this "failed".
      if (result.error && /timed out|timeout/i.test(result.error)) {
        return { success: false, outcome: 'unknown', error: PAYMENT_OUTCOME_UNKNOWN_ERROR, recipient: recipient.address, amount };
      }

      return {
        success: !result.error,
        preimage: result.preimage,
        error: result.error,
        recipient: recipient.address,
        amount,
        boostboxUrl
      };
    } catch (error) {
      // Extract the actual Lightning error message
      let errorMessage = 'Lightning Address payment failed';
      if (error instanceof Error) {
        errorMessage = error.message;
        // Check for common Lightning errors and provide clearer messages
        if (errorMessage.includes('no route') || errorMessage.includes('unreachable via Lightning Network')) {
          errorMessage = 'Cannot find payment route - recipient may be offline';
        } else if (errorMessage.includes('insufficient')) {
          errorMessage = 'Insufficient balance in wallet';
        } else if (errorMessage.includes('timeout') || errorMessage.includes('experiencing issues')) {
          errorMessage = 'Payment timeout - recipient may be experiencing issues';
        } else if (errorMessage.includes('rejected') || errorMessage.includes('cancelled')) {
          errorMessage = 'Payment rejected or cancelled';
        } else if (errorMessage.includes('NetworkError') || errorMessage.includes('fetch')) {
          errorMessage = 'Network error - check your connection';
        } else if (errorMessage.includes('HTTP 4') || errorMessage.includes('HTTP 5')) {
          errorMessage = 'Recipient server error - they may be experiencing downtime';
        } else if (errorMessage.includes('Invalid Lightning Address')) {
          errorMessage = 'Invalid Lightning Address format';
        }
      }

      return {
        success: false,
        error: errorMessage,
        recipient: recipient.address,
        amount
      };
    }
  }

  /**
   * Asks the payee's server, once and for at most 5 s, whether the invoice is paid (LUD-21).
   * Null means "not known", never "not paid". "Settled" counts only with the preimage of the
   * invoice: a paid boost sends the fee and the Nostr note, so the server's word is not enough.
   */
  private static async paidAtPayee(sent?: { invoice: string; verifyUrl?: string }): Promise<{ preimage?: string } | null> {
    if (!sent?.verifyUrl) return null;
    try {
      const answer = await withTimeLimit(LNURLService.checkPaymentStatus(sent.verifyUrl), 5000, 'verify: no answer');
      return answer.settled && (await isPreimageOf(sent.invoice, answer.preimage)) ? { preimage: answer.preimage } : null;
    } catch {
      return null;
    }
  }

  /**
   * Pay to a node recipient via keysend
   */
  private static async payKeysend(
    recipient: ValueRecipient,
    amount: number,
    message: string | undefined,
    sendKeysend: SendKeysend,
    helipadMetadata?: any,
    walletCall?: WalletCallOptions
  ): Promise<PaymentResult> {
    let sent = false;
    try {
      // A node recipient's customKey/customValue is how the receiving node knows which account to
      // credit (Fountain's 906608, Alby's routing key, …). sendKeysend only promotes records it
      // finds under `customRecords` into individual TLV entries, so without this merge the sats
      // arrive at a shared node with nothing identifying the artist.
      const metadata = recipient.customKey && recipient.customValue
        ? {
            ...helipadMetadata,
            customRecords: {
              ...(helipadMetadata?.customRecords ?? {}),
              [String(recipient.customKey)]: String(recipient.customValue),
            },
          }
        : helipadMetadata;

      // The routing records come from the feed (or the Lightning Address lookup). A refused record
      // fails this row before anything is sent: sending without it would credit the shared node's
      // owner instead of the recipient (routing-record.ts).
      const records = checkRoutingRecords(metadata?.customRecords);
      if (!records.ok) {
        console.warn(`⚠️ Routing record refused (${records.reason}, key ${records.key.slice(0, 24)}) for ${recipient.name || recipient.address.slice(0, 20)}`);
        return { success: false, error: ROUTING_RECORD_REFUSED_ERROR, recipient: recipient.address, amount };
      }

      // Keysend with Helipad metadata
      sent = true;
      const result = await sendKeysend(recipient.address, amount, message, metadata, walletCall);

      return {
        success: !result.error,
        preimage: result.preimage,
        error: result.error,
        recipient: recipient.address,
        amount,
        ...(result.error && result.outcome === 'unknown' ? { outcome: 'unknown' as const } : {}),
      };
    } catch (error) {
      // sendKeysend answers its errors; a throw from it means the result is not known, unless the
      // error itself proves that nothing was sent.
      const thrown = error instanceof Error ? error.message : String(error);
      if (sent && keysendFailureKind(thrown) === 'unknown') {
        return { success: false, outcome: 'unknown', error: PAYMENT_OUTCOME_UNKNOWN_ERROR, recipient: recipient.address, amount };
      }

      // Extract the actual Lightning error message
      let errorMessage = 'Keysend is not supported';
      if (error instanceof Error) {
        errorMessage = error.message;
        // Check for common Lightning errors and provide clearer messages
        if (errorMessage.includes('no route') || errorMessage.includes('unreachable via Lightning Network')) {
          errorMessage = 'Cannot find payment route - recipient may be offline';
        } else if (errorMessage.includes('insufficient')) {
          errorMessage = 'Insufficient balance in wallet';
        } else if (errorMessage.includes('timeout') || errorMessage.includes('experiencing issues')) {
          errorMessage = 'Payment timeout - recipient may be experiencing issues';
        } else if (errorMessage.includes('rejected') || errorMessage.includes('cancelled')) {
          errorMessage = 'Payment rejected or cancelled';
        } else if (errorMessage.includes('not supported') || errorMessage.toLowerCase().includes('keysend')) {
          errorMessage = 'Keysend is not supported by your wallet. Try Alby or Coinos via NWC.';
        } else if (errorMessage.includes('command not implemented') || errorMessage.includes('not implemented yet')) {
          errorMessage = 'Your wallet doesn\'t support keysend. This artist only accepts keysend payments. Try Alby or Coinos.';
        }
      }

      return {
        success: false,
        error: errorMessage,
        recipient: recipient.address,
        amount
      };
    }
  }

  /**
   * Add platform fee to value splits
   */
  static addPlatformFee(
    recipients: ValueRecipient[],
    totalAmount: number
  ): { recipients: ValueRecipient[]; totalWithFee: number } {
    const platformFee = LIGHTNING_CONFIG.platform.fee || 0;
    const platformSplitPercentage = LIGHTNING_CONFIG.platform.splitPercentage || 0;

    if (platformFee === 0 && platformSplitPercentage === 0) {
      return { recipients, totalWithFee: totalAmount };
    }

    const feeAmount = Math.max(platformFee, Math.floor(totalAmount * (platformSplitPercentage / 100)));
    const totalWithFee = totalAmount + feeAmount;

    // Add platform as a fee recipient
    const platformRecipient: ValueRecipient = {
      name: 'Platform Fee',
      type: 'node',
      address: LIGHTNING_CONFIG.platform.nodePublicKey || '',
      split: (feeAmount / totalWithFee) * 100,
      fee: true
    };

    // Adjust existing recipients' splits to account for platform fee
    const adjustedRecipients = recipients.map(recipient => ({
      ...recipient,
      split: (recipient.split / 100) * (totalAmount / totalWithFee) * 100
    }));

    return {
      recipients: [...adjustedRecipients, platformRecipient],
      totalWithFee
    };
  }

  /**
   * Validate value splits configuration
   */
  static validateValueSplits(recipients: ValueRecipient[]): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (recipients.length === 0) {
      errors.push('No recipients defined');
      return { valid: false, errors };
    }

    // Ensure splits are numeric to prevent string concatenation
    const totalSplits = recipients.reduce((sum, r) => sum + Number(r.split), 0);

    if (totalSplits <= 0) {
      errors.push('Total split percentage must be greater than 0');
    }

    if (totalSplits > 100) {
      errors.push('Total split percentage cannot exceed 100%');
    }

    for (const recipient of recipients) {
      if (!recipient.address) {
        errors.push(`Recipient ${recipient.name || 'Unknown'} has no address`);
      }

      if (Number(recipient.split) <= 0) {
        errors.push(`Recipient ${recipient.name || recipient.address} has invalid split percentage`);
      }

      if (recipient.type === 'lnaddress' && !LNURLService.isLightningAddress(recipient.address)) {
        errors.push(`Recipient ${recipient.name || recipient.address} has invalid Lightning Address format`);
      }

      if (recipient.type === 'node' && !this.isValidNodePubkey(recipient.address)) {
        errors.push(`Recipient ${recipient.name || recipient.address} has invalid node pubkey format`);
      }
    }

    return { valid: errors.length === 0, errors };
  }

  /**
   * Check if a string is a valid node pubkey
   */
  private static isValidNodePubkey(pubkey: string): boolean {
    // Basic validation for 33-byte hex pubkey
    return /^[0-9a-fA-F]{66}$/.test(pubkey);
  }

  /**
   * Get summary of value splits for display
   */
  static getValueSplitsSummary(recipients: ValueRecipient[], totalAmount: number): string {
    const splitAmounts = this.calculateSplitAmounts(recipients, totalAmount);
    
    return splitAmounts
      .map(({ recipient, amount }) => 
        `${recipient.name || recipient.address.slice(0, 20)}...: ${amount} sats (${recipient.split}%)`
      )
      .join(', ');
  }
}
