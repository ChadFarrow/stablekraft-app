import { bech32 } from 'bech32';

/**
 * The network and amount of a BOLT11 invoice, read from its human-readable part.
 *
 * Used to check an LNURL-pay invoice before it is handed to the wallet (LUD-06: the wallet checks
 * that the invoice amount equals the amount it asked for). Only the prefix is read; the wallet
 * decodes and checks the rest of the invoice itself.
 *
 * The prefix comes from a full bech32 decode, checksum included, so it is the same prefix the
 * wallet sees. It is matched whole: "lnbcrt…" (regtest) starts with "lnbc" too, and in a
 * no-amount invoice ("lnbc1p…") the 1 is the separator, not an amount.
 */

export type Bolt11Amount =
  | { ok: true; network: string; amountMsat: bigint | null }
  | { ok: false };

// BOLT11 invoices are far longer than bech32's default 90-character limit.
const MAX_INVOICE_LENGTH = 7089;

// ln + network + optional amount (digits, no leading zero) + optional multiplier.
const PREFIX = /^ln(bcrt|bc|tbs|tb)(?:([1-9][0-9]*)([munp])?)?$/;

// Millisatoshis per unit: 1 BTC = 10^11 msat. BigInt() calls, not BigInt literals: the TypeScript
// target of this repo is below ES2020.
const MSAT_PER_BTC = BigInt(100_000_000_000);
const MSAT_PER_MULTIPLIER: Record<string, bigint> = {
  m: BigInt(100_000_000), // milli-bitcoin
  u: BigInt(100_000), // micro-bitcoin
  n: BigInt(100), // nano-bitcoin
};
const ZERO = BigInt(0);
const TEN = BigInt(10);

export function bolt11Amount(invoice: unknown): Bolt11Amount {
  if (typeof invoice !== 'string' || invoice.length === 0 || invoice.length > MAX_INVOICE_LENGTH) {
    return { ok: false };
  }

  let prefix: string;
  try {
    prefix = bech32.decode(invoice, MAX_INVOICE_LENGTH).prefix.toLowerCase();
  } catch {
    return { ok: false };
  }

  const match = PREFIX.exec(prefix);
  if (!match) return { ok: false };
  const [, network, digits, multiplier] = match;

  if (digits === undefined) return { ok: true, network, amountMsat: null };

  const amount = BigInt(digits);
  if (multiplier === undefined) return { ok: true, network, amountMsat: amount * MSAT_PER_BTC };
  if (multiplier === 'p') {
    // One pico-bitcoin is a tenth of a msat; BOLT11 requires a p amount to end in 0.
    if (amount % TEN !== ZERO) return { ok: false };
    return { ok: true, network, amountMsat: amount / TEN };
  }
  return { ok: true, network, amountMsat: amount * MSAT_PER_MULTIPLIER[multiplier] };
}

export type InvoiceAmountCheck =
  | { ok: true }
  | { ok: false; reason: 'bad-request' | 'not-an-invoice' | 'wrong-network' | 'no-amount' | 'wrong-amount' };

/**
 * True only for a mainnet invoice for exactly `requestedMsat`. An invoice with no amount is refused:
 * the wallet would pay whatever amount it was told to with it.
 */
export function checkInvoiceAmount(invoice: unknown, requestedMsat: number): InvoiceAmountCheck {
  if (!Number.isSafeInteger(requestedMsat) || requestedMsat <= 0) return { ok: false, reason: 'bad-request' };

  const read = bolt11Amount(invoice);
  if (!read.ok) return { ok: false, reason: 'not-an-invoice' };
  if (read.network !== 'bc') return { ok: false, reason: 'wrong-network' };
  if (read.amountMsat === null) return { ok: false, reason: 'no-amount' };
  if (read.amountMsat !== BigInt(requestedMsat)) return { ok: false, reason: 'wrong-amount' };
  return { ok: true };
}
