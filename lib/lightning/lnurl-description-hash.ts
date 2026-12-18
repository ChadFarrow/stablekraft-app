import { bech32 } from 'bech32';
import { monitoring } from '../monitoring';

/**
 * The LUD-06 description-hash check of an LNURL-pay invoice.
 *
 * LUD-06: the wallet checks that the invoice's `h` tag (description_hash) is the SHA-256 of the
 * payRequest's `metadata` string, as UTF-8 bytes, exactly as the server sent it. With LUD-18 payer
 * data the hash covers the metadata followed by the payer-data JSON that was sent.
 *
 * REPORT ONLY (2026-12-09). A mismatch is reported through `monitoring.warn`, so it reaches
 * /admin diagnostics, and the invoice is still returned. Servers differ in what they hash, and a
 * refusal would stop every boost to a payee whose server hashes something else. Read the reports
 * first; refusing is a later decision. `ENFORCE_DESCRIPTION_HASH` is the one switch.
 *
 * Only the tagged fields are read. The signature is not checked here: the wallet checks it before
 * it pays.
 */

export const ENFORCE_DESCRIPTION_HASH = false;

/** The error when an enforced check refuses an invoice. Nothing is paid. */
export const DESCRIPTION_HASH_MISMATCH_ERROR =
  "The recipient's server returned an invoice that does not match its payment description; nothing was paid.";

// BOLT11 invoices are far longer than bech32's default 90-character limit.
const MAX_INVOICE_LENGTH = 7089;
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const TAG_PAYMENT_HASH = BECH32_CHARSET.indexOf('p');
const TAG_DESCRIPTION = BECH32_CHARSET.indexOf('d');
const TAG_DESCRIPTION_HASH = BECH32_CHARSET.indexOf('h');
const TIMESTAMP_WORDS = 7; // 35 bits
const SIGNATURE_WORDS = 104; // 520 bits: 64-byte signature + recovery id
const HASH_WORDS = 52; // 256 bits, padded to 260

export type DescriptionTags =
  | { ok: true; descriptionHashHex: string | null; hasDescription: boolean; paymentHashHex: string | null }
  | { ok: false };

/** The `h`, `d` and `p` tags of a BOLT11 invoice. Not ok for anything that does not decode as one. */
export function readDescriptionTags(invoice: unknown): DescriptionTags {
  if (typeof invoice !== 'string' || invoice.length === 0 || invoice.length > MAX_INVOICE_LENGTH) {
    return { ok: false };
  }

  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32.decode(invoice, MAX_INVOICE_LENGTH);
  } catch {
    return { ok: false };
  }
  if (!decoded.prefix.toLowerCase().startsWith('ln')) return { ok: false };

  const words = decoded.words;
  if (words.length < TIMESTAMP_WORDS + SIGNATURE_WORDS) return { ok: false };
  const fields = words.slice(TIMESTAMP_WORDS, words.length - SIGNATURE_WORDS);

  const hashes: string[] = [];
  let hasDescription = false;
  let paymentHashHex: string | null = null;
  let i = 0;
  while (i < fields.length) {
    // Each tagged field: 1 word type, 2 words length (in words), then the data.
    if (i + 3 > fields.length) return { ok: false };
    const type = fields[i];
    const length = fields[i + 1] * 32 + fields[i + 2];
    i += 3;
    if (i + length > fields.length) return { ok: false };
    const data = fields.slice(i, i + length);
    i += length;

    if (type === TAG_DESCRIPTION) {
      hasDescription = true;
    } else if (type === TAG_DESCRIPTION_HASH && length === HASH_WORDS) {
      // BOLT11: a reader skips an `h` field whose length is not 52.
      const bytes = bech32.fromWordsUnsafe(data);
      if (!bytes || bytes.length !== 32) return { ok: false };
      hashes.push(toHex(bytes));
    } else if (type === TAG_PAYMENT_HASH && length === HASH_WORDS && paymentHashHex === null) {
      const bytes = bech32.fromWordsUnsafe(data);
      if (!bytes || bytes.length !== 32) return { ok: false };
      paymentHashHex = toHex(bytes);
    }
  }

  // One description hash per invoice; two cannot both be the one the wallet is told about.
  if (hashes.length > 1) return { ok: false };
  return { ok: true, descriptionHashHex: hashes[0] ?? null, hasDescription, paymentHashHex };
}

/**
 * True only when `preimage` is the proof of payment of this invoice: its SHA-256 is the invoice's
 * payment hash. A payee's server that says "settled" proves nothing without it.
 */
export async function isPreimageOf(invoice: unknown, preimage: unknown): Promise<boolean> {
  if (typeof preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(preimage)) return false;
  const tags = readDescriptionTags(invoice);
  const digest = defaultDigest();
  if (!tags.ok || !tags.paymentHashHex || !digest) return false;
  const bytes = Uint8Array.from(preimage.match(/../g)!, (byte) => parseInt(byte, 16));
  return toHex(await digest(bytes)) === tags.paymentHashHex;
}

export type DescriptionHashCheck =
  | { status: 'match' }
  | { status: 'mismatch'; reason: 'not-an-invoice' | 'no-metadata' | 'no-description-hash' | 'wrong-description-hash' }
  /** This runtime has no SHA-256 (an http:// page has no crypto.subtle). Nothing was compared. */
  | { status: 'unchecked' };

type Digest = (bytes: Uint8Array) => Promise<Uint8Array>;

function defaultDigest(): Digest | null {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  // The copy is backed by a plain ArrayBuffer, which is what digest() is typed to take.
  return async (bytes) => new Uint8Array(await subtle.digest('SHA-256', new Uint8Array(bytes)));
}

/**
 * Compare the invoice's description hash with SHA-256 of the metadata (plus the payer-data JSON
 * that was sent, under LUD-18). The metadata string is hashed exactly as received: re-serialising
 * it would change the bytes.
 */
export async function checkDescriptionHash(
  invoice: unknown,
  metadata: unknown,
  payerDataJson?: string,
  digest: Digest | null = defaultDigest()
): Promise<DescriptionHashCheck> {
  const tags = readDescriptionTags(invoice);
  if (!tags.ok) return { status: 'mismatch', reason: 'not-an-invoice' };
  if (typeof metadata !== 'string' || metadata.length === 0) return { status: 'mismatch', reason: 'no-metadata' };
  if (tags.descriptionHashHex === null) return { status: 'mismatch', reason: 'no-description-hash' };
  if (!digest) return { status: 'unchecked' };

  const hashed = metadata + (payerDataJson ?? '');
  const expected = toHex(await digest(new TextEncoder().encode(hashed)));
  return expected === tags.descriptionHashHex ? { status: 'match' } : { status: 'mismatch', reason: 'wrong-description-hash' };
}

export type DescriptionHashReporter = (message: string, data: Record<string, unknown>) => void;

// The message is constant: it is the throttle key of the client log (see lib/monitoring.ts).
// The host and the reason go in `data`; the invoice, the metadata and the address never do.
export const DESCRIPTION_HASH_REPORT = 'LNURL invoice description hash does not match the metadata';

const defaultReporter: DescriptionHashReporter = (message, data) => monitoring.warn('lightning', message, data);
let reporter: DescriptionHashReporter = defaultReporter;

/** Test seam: capture reports instead of queueing them for /api/client-log. `null` restores. */
export function setDescriptionHashReporterForTests(fn: DescriptionHashReporter | null): void {
  reporter = fn ?? defaultReporter;
}

/**
 * Run the check for an invoice that `LNURLService` got from a payRequest, and report a mismatch.
 * Report only: it never throws while `ENFORCE_DESCRIPTION_HASH` is false, so the payment goes on
 * exactly as before.
 */
export async function verifyInvoiceDescriptionHash(
  invoice: unknown,
  params: { metadata?: unknown; callback?: unknown },
  payerData?: unknown,
  enforce: boolean = ENFORCE_DESCRIPTION_HASH
): Promise<DescriptionHashCheck> {
  let result: DescriptionHashCheck;
  try {
    const payerDataJson = payerData === undefined || payerData === null ? undefined : JSON.stringify(payerData);
    result = await checkDescriptionHash(invoice, params.metadata, payerDataJson);
  } catch {
    // A failure of the check itself (no TextEncoder, a digest that throws) compared nothing.
    result = { status: 'unchecked' };
  }

  if (result.status === 'mismatch') {
    try {
      reporter(DESCRIPTION_HASH_REPORT, { reason: result.reason, host: hostOf(params.callback) });
    } catch {
      // Reporting a problem must never become a second problem.
    }
    if (enforce) throw new Error(DESCRIPTION_HASH_MISMATCH_ERROR);
  }
  return result;
}

function hostOf(url: unknown): string {
  if (typeof url !== 'string') return '(none)';
  try {
    return new URL(url).hostname;
  } catch {
    return '(invalid)';
  }
}

function toHex(bytes: ArrayLike<number>): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}
