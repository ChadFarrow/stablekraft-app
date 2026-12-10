import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bech32 } from 'bech32';
import { bolt11Amount, checkInvoiceAmount } from './bolt11-amount';

/**
 * The amount and network of a BOLT11 invoice, read from its human-readable part.
 *
 * Every invoice but one is built here with bech32.encode, so its checksum is real and its prefix is
 * exactly the one under test. The reader never looks past the prefix, so the data part does not
 * need to be a real payment request. The one real invoice comes from light-bolt11-decoder's own
 * test file (a 20u invoice).
 */

const REAL_20U =
  'lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567';

/** A bech32 string with this prefix and a fixed data part, long like a real invoice. */
function invoice(prefix: string): string {
  const words = Array.from({ length: 300 }, (_, i) => (i * 7) % 32);
  return bech32.encode(prefix, words, 2000);
}

test('a real 20u invoice is 2,000,000 msat on mainnet', () => {
  assert.deepEqual(bolt11Amount(REAL_20U), { ok: true, network: 'bc', amountMsat: BigInt(2_000_000) });
});

test('each multiplier gives the amount in msat', () => {
  const cases: Array<[string, bigint]> = [
    ['lnbc1', BigInt(100_000_000_000)], // 1 BTC, no multiplier
    ['lnbc20m', BigInt(2_000_000_000)],
    ['lnbc2500u', BigInt(250_000_000)],
    ['lnbc10n', BigInt(1_000)], // 1 sat
    ['lnbc10p', BigInt(1)], // 1 msat
    ['lnbc2500p', BigInt(250)],
  ];
  for (const [prefix, msat] of cases) {
    const read = bolt11Amount(invoice(prefix));
    assert.deepEqual(read, { ok: true, network: 'bc', amountMsat: msat }, prefix);
  }
});

test('an invoice with no amount reads as a null amount, not as one pico-bitcoin', () => {
  // "lnbc1p…": the 1 is the separator and the p is data, so the prefix is "lnbc" alone.
  const noAmount = invoice('lnbc');
  assert.match(noAmount, /^lnbc1/);
  assert.deepEqual(bolt11Amount(noAmount), { ok: true, network: 'bc', amountMsat: null });
});

test('the network is read from the whole prefix', () => {
  assert.deepEqual(bolt11Amount(invoice('lntb20u')), { ok: true, network: 'tb', amountMsat: BigInt(2_000_000) });
  assert.deepEqual(bolt11Amount(invoice('lntbs20u')), { ok: true, network: 'tbs', amountMsat: BigInt(2_000_000) });
  // Starts with "lnbc" but is regtest.
  assert.deepEqual(bolt11Amount(invoice('lnbcrt20u')), { ok: true, network: 'bcrt', amountMsat: BigInt(2_000_000) });
});

test('a malformed invoice is refused', () => {
  const bad: unknown[] = [
    undefined,
    null,
    42,
    '',
    'hello',
    invoice('lnbc25p'), // a p amount must end in 0
    invoice('lnbc020u'), // a leading zero
    invoice('lnbc20x'), // an unknown multiplier
    invoice('lnxy20u'), // an unknown network
    invoice('lnurl'), // an LNURL, not an invoice
    REAL_20U.slice(0, -1) + (REAL_20U.endsWith('7') ? '8' : '7'), // a broken checksum
    `lightning:${REAL_20U}`,
  ];
  for (const value of bad) {
    assert.equal(bolt11Amount(value).ok, false, `should refuse: ${String(value).slice(0, 30)}`);
  }
});

test('upper case is accepted, as in a QR code', () => {
  assert.deepEqual(bolt11Amount(REAL_20U.toUpperCase()), { ok: true, network: 'bc', amountMsat: BigInt(2_000_000) });
});

test('checkInvoiceAmount accepts only a mainnet invoice for exactly the requested msat', () => {
  assert.deepEqual(checkInvoiceAmount(REAL_20U, 2_000_000), { ok: true });
  assert.deepEqual(checkInvoiceAmount(invoice('lnbc20000n'), 2_000_000), { ok: true });

  const refusals: Array<[unknown, number, string]> = [
    [REAL_20U, 2_000_001, 'wrong-amount'], // the invoice is 1 msat less than asked
    [REAL_20U, 1_999_999, 'wrong-amount'], // the invoice is 1 msat more than asked
    [REAL_20U, 1_000_000, 'wrong-amount'], // the invoice is double the amount asked
    [invoice('lnbc'), 2_000_000, 'no-amount'],
    [invoice('lntb20u'), 2_000_000, 'wrong-network'],
    [invoice('lnbcrt20u'), 2_000_000, 'wrong-network'],
    ['not an invoice', 2_000_000, 'not-an-invoice'],
    [undefined, 2_000_000, 'not-an-invoice'],
    [REAL_20U, 0, 'bad-request'],
    [REAL_20U, 2_000_000.5, 'bad-request'],
    [REAL_20U, Number.NaN, 'bad-request'],
  ];
  for (const [pr, msat, reason] of refusals) {
    assert.deepEqual(checkInvoiceAmount(pr, msat), { ok: false, reason }, `${String(pr).slice(0, 12)} @ ${msat}`);
  }
});
