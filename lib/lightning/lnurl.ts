import { safeFetch, readCappedText, MAX_JSON_BYTES } from '../safe-fetch';
import { verifyInvoiceDescriptionHash } from './lnurl-description-hash';
import { bech32 } from 'bech32';
import { USER_AGENT } from '../user-agent';
import { checkInvoiceAmount } from './bolt11-amount';

/**
 * The error when an LNURL-pay server answers with an invoice that is not for exactly the amount
 * asked for (or with no amount, or for another network). Nothing is paid: requestInvoice throws
 * before any caller can hand the invoice to the wallet. The text reaches the boost modal and the
 * boost report as written, so it names no word that value-splits.ts rewrites.
 */
export const INVOICE_AMOUNT_MISMATCH_ERROR =
  "The recipient's server returned an invoice that does not match the requested amount; nothing was paid.";

export interface LNURLPayParams {
  callback: string;
  maxSendable: number;
  minSendable: number;
  metadata: string;
  tag: string;
  /** LUD-12: the longest comment this payee takes. Missing or 0 means that it takes none. */
  commentAllowed?: number;
  payerData?: {
    name?: { mandatory: boolean };
    pubkey?: { mandatory: boolean };
    identifier?: { mandatory: boolean };
    email?: { mandatory: boolean };
    auth?: { mandatory: boolean; k1: string };
  };
  allowsNostr?: boolean;
  nostrPubkey?: string;
}

export interface LNURLPayResponse {
  pr: string; // Lightning invoice
  verify?: string; // URL to poll for payment verification
  successAction?: {
    tag: string;
    message?: string;
    url?: string;
    description?: string;
  };
  routes?: any[];
}

/**
 * Combined Lightning Address details (LNURL, keysend, and Nostr info)
 * 
 * This interface represents the comprehensive information returned by the Lightning Address
 * details API, which combines data from multiple sources:
 * - LNURL-pay parameters for invoice-based payments
 * - Keysend fallback information for direct node-to-node payments with Helipad metadata
 * - Nostr pubkeys from NIP-05 verification for social tagging
 * 
 * Works with any Lightning Address provider: Alby, Fountain, Strike, etc.
 */
export interface LightningAddressDetails {
  /** LNURL-pay parameters for generating invoices */
  lnurlp?: LNURLPayParams & { status?: 'OK' | 'ERROR'; reason?: string };
  /** 
   * Keysend fallback information when the Lightning Address supports direct keysend payments
   * Keysend is preferred over LNURL because it supports Helipad metadata for podcast apps
   */
  keysend?: {
    pubkey: string;
    customData: Array<{ customKey: string; customValue: string }>;
    status: 'OK' | 'ERROR';
    tag?: string;
    reason?: string;
  };
  /** 
   * Nostr information from NIP-05 verification
   * The names object maps Lightning Address usernames to their Nostr pubkeys (hex format)
   * Used for tagging musicians in Nostr boost posts
   */
  nostr?: {
    names: Record<string, string>;
    relays?: Record<string, string[]>;
  };
}

export class LNURLService {
  /**
   * Check if running in browser environment
   */
  private static isBrowser(): boolean {
    return typeof window !== 'undefined';
  }

  /**
   * The server-side fetch of every LNURL URL in this class, through the SSRF guard.
   *
   * The URLs come from feeds and from LNURL servers (a Lightning Address domain, a decoded
   * bech32 LNURL, a payRequest callback, a verify URL), so each one gets the same checks as the
   * three /api/lightning/lnurl proxy routes: https only, no private or loopback host name or IP
   * literal, every redirect hop re-checked, and a capped body. Like those routes it checks the
   * name as written, not the address DNS returns for it (fetchFeed in lib/feed-fetch.ts does
   * that, server only). In the browser these methods call those routes instead, so this runs
   * only when the class is used on the server.
   */
  private static async fetchServerJson(url: string): Promise<any> {
    const result = await safeFetch(url, {
      timeoutMs: 15000,
      headers: {
        'Accept': 'application/json',
        'User-Agent': USER_AGENT,
      },
    });
    if (!result.ok) {
      throw new Error(`LNURL request refused: ${result.error}`);
    }

    const response = result.response;
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const body = await readCappedText(response, MAX_JSON_BYTES);
    if (!body.ok) {
      throw new Error('LNURL response too large');
    }
    try {
      return JSON.parse(body.value);
    } catch {
      throw new Error('Invalid LNURL response');
    }
  }

  /**
   * Check if a string is a valid Lightning Address (email format)
   */
  static isLightningAddress(address: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(address);
  }

  /**
   * Check if a string is a valid LNURL
   */
  static isLNURL(lnurl: string): boolean {
    try {
      const decoded = bech32.decode(lnurl, 2000);
      return decoded.prefix === 'lnurl';
    } catch {
      return false;
    }
  }

  /**
   * Resolve Lightning Address to full details (LNURL, keysend, Nostr)
   * 
   * This method fetches comprehensive information about a Lightning Address including:
   * - LNURL-pay parameters for invoice generation
   * - Keysend fallback information (node pubkey and custom records) for direct keysend payments
   * - Nostr pubkeys from NIP-05 verification for tagging musicians in social posts
   * 
   * Keysend is preferred over LNURL when available because it supports Helipad metadata
   * for podcast apps. The system will attempt keysend first and fall back to LNURL if needed.
   * 
   * @param address - Lightning Address in email format (e.g., "user@getalby.com")
   * @returns Combined details including LNURL, keysend, and Nostr information
   * @throws Error if address format is invalid or resolution fails
   * @see https://github.com/getAlby/lightning-address-details-proxy
   */
  static async resolveLightningAddressDetails(address: string): Promise<LightningAddressDetails> {
    if (!this.isLightningAddress(address)) {
      throw new Error('Invalid Lightning Address format');
    }

    try {
      // Get combined LNURL + keysend + Nostr info for any Lightning Address
      const url = `https://api.getalby.com/lnurl/lightning-address-details?ln=${encodeURIComponent(address)}`;

      const response = await fetch(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': USER_AGENT,
        },
        // Runs before each boost, one address after the other; callers go on without the details.
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();
      return data as LightningAddressDetails;
    } catch (error) {
      console.error('Failed to resolve Lightning Address details:', error);
      throw error;
    }
  }

  /**
   * Convert Lightning Address to LNURL
   */
  static lightningAddressToLNURL(address: string): string {
    if (!this.isLightningAddress(address)) {
      throw new Error('Invalid Lightning Address format');
    }

    const [username, domain] = address.split('@');
    const url = `https://${domain}/.well-known/lnurlp/${username}`;

    // Convert to bech32 LNURL
    const words = bech32.toWords(Buffer.from(url, 'utf8'));
    return bech32.encode('lnurl', words, 2000);
  }

  /**
   * Decode LNURL to URL
   */
  static decodeLNURL(lnurl: string): string {
    try {
      const decoded = bech32.decode(lnurl, 2000);
      const words = bech32.fromWords(decoded.words);
      return Buffer.from(words).toString('utf8');
    } catch (error) {
      throw new Error('Invalid LNURL format');
    }
  }

  /**
   * Resolve Lightning Address to LNURL-pay parameters
   */
  static async resolveLightningAddress(address: string): Promise<LNURLPayParams> {
    if (!this.isLightningAddress(address)) {
      throw new Error('Invalid Lightning Address format');
    }

    try {
      // Use proxy endpoint in browser to avoid CORS issues
      if (this.isBrowser()) {
        const response = await fetch('/api/lightning/lnurl/resolve', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ address }),
        });

        if (!response.ok) {
          const errorData = await response.json();
          throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
      }

      // Server-side: fetch through the SSRF guard
      const [username, domain] = address.split('@');
      const url = `https://${domain}/.well-known/lnurlp/${encodeURIComponent(username)}`;

      const data = await this.fetchServerJson(url);

      if (data.status === 'ERROR') {
        throw new Error(data.reason || 'LNURL-pay request failed');
      }

      if (data.tag !== 'payRequest') {
        throw new Error('Invalid LNURL-pay response: wrong tag');
      }

      return data as LNURLPayParams;
    } catch (error) {
      console.error('Failed to resolve Lightning Address:', error);
      throw error;
    }
  }

  /**
   * Resolve LNURL to LNURL-pay parameters
   */
  static async resolveLNURL(lnurl: string): Promise<LNURLPayParams> {
    try {
      // Use proxy endpoint in browser to avoid CORS issues
      if (this.isBrowser()) {
        const response = await fetch('/api/lightning/lnurl/resolve', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lnurl }),
        });

        if (!response.ok) {
          const errorData = await response.json();
          throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
      }

      // Server-side: fetch through the SSRF guard
      const url = this.decodeLNURL(lnurl);

      const data = await this.fetchServerJson(url);

      if (data.status === 'ERROR') {
        throw new Error(data.reason || 'LNURL-pay request failed');
      }

      if (data.tag !== 'payRequest') {
        throw new Error('Invalid LNURL-pay response: wrong tag');
      }

      return data as LNURLPayParams;
    } catch (error) {
      console.error('Failed to resolve LNURL:', error);
      throw error;
    }
  }

  /**
   * Request invoice from LNURL-pay callback
   */
  static async requestInvoice(
    params: LNURLPayParams,
    amount: number, // in millisats
    comment?: string,
    payerData?: any
  ): Promise<LNURLPayResponse> {
    if (amount < params.minSendable || amount > params.maxSendable) {
      throw new Error(
        `Amount ${amount} msat is outside allowed range: ${params.minSendable}-${params.maxSendable} msat`
      );
    }

    // The comment is fitted to what this payee takes; it never stops the payment.
    const finalComment = fitComment(comment, params.commentAllowed);
    if (comment && finalComment !== comment) {
      console.warn(`LNURL comment shortened from ${comment.length} to ${finalComment?.length ?? 0} chars`);
    }

    try {
      // Use proxy endpoint in browser to avoid CORS issues
      if (this.isBrowser()) {
        const response = await fetch('/api/lightning/lnurl/invoice', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            callback: params.callback,
            amount,
            comment: finalComment,
            payerData,
          }),
        });

        if (!response.ok) {
          const errorData = await response.json();
          throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
        }

        return assertInvoiceAmount(await response.json(), amount);
      }

      // Server-side: fetch through the SSRF guard
      const callbackUrl = new URL(params.callback);
      callbackUrl.searchParams.set('amount', amount.toString());

      if (finalComment) {
        callbackUrl.searchParams.set('comment', finalComment);
      }

      if (payerData) {
        callbackUrl.searchParams.set('payerdata', JSON.stringify(payerData));
      }

      const data = await this.fetchServerJson(callbackUrl.toString());

      if (data.status === 'ERROR') {
        throw new Error(data.reason || 'Invoice request failed');
      }

      if (!data.pr) {
        throw new Error('No payment request in response');
      }

      return assertInvoiceAmount(data, amount);
    } catch (error) {
      console.error('Failed to request invoice:', error);
      throw error;
    }
  }

  /**
   * Pay to a Lightning Address
   */
  static async payLightningAddress(
    address: string,
    amountSats: number,
    comment?: string,
    payerData?: any
  ): Promise<{ invoice: string; verify?: string; successAction?: any }> {
    try {
      // Resolve Lightning Address to LNURL-pay params
      const params = await this.resolveLightningAddress(address);

      // Convert sats to millisats
      const amountMsat = amountSats * 1000;

      // Request invoice
      const invoiceResponse = await this.requestInvoice(params, amountMsat, comment, payerData);

      // LUD-06 description hash against the metadata of this payRequest (report only for now).
      await verifyInvoiceDescriptionHash(invoiceResponse.pr, params, payerData);

      return {
        invoice: invoiceResponse.pr,
        verify: invoiceResponse.verify,
        successAction: invoiceResponse.successAction,
      };
    } catch (error) {
      throw error;
    }
  }

  /**
   * Pay to an LNURL
   */
  static async payLNURL(
    lnurl: string,
    amountSats: number,
    comment?: string,
    payerData?: any
  ): Promise<{ invoice: string; successAction?: any }> {
    try {
      // Resolve LNURL to LNURL-pay params
      const params = await this.resolveLNURL(lnurl);

      // Convert sats to millisats
      const amountMsat = amountSats * 1000;

      // Request invoice
      const invoiceResponse = await this.requestInvoice(params, amountMsat, comment, payerData);

      // LUD-06 description hash against the metadata of this payRequest (report only for now).
      await verifyInvoiceDescriptionHash(invoiceResponse.pr, params, payerData);

      return {
        invoice: invoiceResponse.pr,
        successAction: invoiceResponse.successAction,
      };
    } catch (error) {
      throw error;
    }
  }

  /**
   * Check if an invoice has been paid using the verify URL
   * Returns true if paid, false if not paid yet
   */
  static async checkPaymentStatus(verifyUrl: string): Promise<{ settled: boolean; preimage?: string }> {
    try {
      // Use proxy endpoint in browser to avoid CORS issues
      if (this.isBrowser()) {
        const response = await fetch('/api/lightning/lnurl/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ verifyUrl }),
        });

        if (!response.ok) {
          return { settled: false };
        }

        const data = await response.json();
        return {
          settled: data.settled === true,
          preimage: data.preimage,
        };
      }

      // Server-side: fetch through the SSRF guard (a refusal throws, and the catch below
      // answers "not settled")
      const data = await this.fetchServerJson(verifyUrl);
      return {
        settled: data.settled === true,
        preimage: data.preimage,
      };
    } catch (error) {
      console.error('Failed to check payment status:', error);
      return { settled: false };
    }
  }

  /**
   * Validate amount for Lightning Address or LNURL
   */
  static async validateAmount(
    addressOrLnurl: string,
    amountSats: number
  ): Promise<{ valid: boolean; min: number; max: number; error?: string }> {
    try {
      let params: LNURLPayParams;

      if (this.isLightningAddress(addressOrLnurl)) {
        params = await this.resolveLightningAddress(addressOrLnurl);
      } else if (this.isLNURL(addressOrLnurl)) {
        params = await this.resolveLNURL(addressOrLnurl);
      } else {
        return {
          valid: false,
          min: 0,
          max: 0,
          error: 'Invalid Lightning Address or LNURL format',
        };
      }

      const amountMsat = amountSats * 1000;
      const minSats = Math.ceil(params.minSendable / 1000);
      const maxSats = Math.floor(params.maxSendable / 1000);

      return {
        valid: amountMsat >= params.minSendable && amountMsat <= params.maxSendable,
        min: minSats,
        max: maxSats,
      };
    } catch (error) {
      return {
        valid: false,
        min: 0,
        max: 0,
        error: error instanceof Error ? error.message : 'Validation failed',
      };
    }
  }
}

/** The link at the start of a BoostBox `desc`: `rss::payment::<action> <url>`, then the message. */
const BOOSTBOX_LINK = /^rss::payment::\S+[ \t]+\S+/;

/**
 * The comment this payee takes, or undefined for none (LUD-12).
 *
 * `commentAllowed` missing, 0 or not a positive number means that no comment may be sent, and a
 * server may refuse the whole request over one: wavlake@wavlake.com, the 10% row of the Wavlake
 * feeds, sends no `commentAllowed`. A text that is too long is cut at the limit, but a BoostBox
 * link is sent whole or not at all: when it does not fit, the message goes without it.
 */
function fitComment(comment: string | undefined, commentAllowed: unknown): string | undefined {
  if (!comment || typeof commentAllowed !== 'number' || !(commentAllowed > 0)) return undefined;
  if (comment.length <= commentAllowed) return comment;
  const link = BOOSTBOX_LINK.exec(comment)?.[0] ?? '';
  const text = link.length > commentAllowed ? comment.slice(link.length).trimStart() : comment;
  return text.slice(0, commentAllowed) || undefined;
}

/**
 * Return the LNURL-pay answer only when its invoice is for exactly `amountMsat` on mainnet.
 * Both paths of requestInvoice end here, so every caller that pays the returned `pr` gets an
 * invoice that was checked.
 */
function assertInvoiceAmount(data: unknown, amountMsat: number): LNURLPayResponse {
  const pr = (data as { pr?: unknown } | null)?.pr;
  const check = checkInvoiceAmount(pr, amountMsat);
  if (!check.ok) {
    console.warn(`[LNURL] invoice refused before payment: ${check.reason}`);
    throw new Error(INVOICE_AMOUNT_MISMATCH_ERROR);
  }
  return data as LNURLPayResponse;
}
