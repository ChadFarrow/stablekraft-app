import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bech32 } from 'bech32';
import { LNURLService } from './lnurl';
import {
  readDescriptionTags,
  checkDescriptionHash,
  verifyInvoiceDescriptionHash,
  setDescriptionHashReporterForTests,
  DESCRIPTION_HASH_REPORT,
  DESCRIPTION_HASH_MISMATCH_ERROR,
} from './lnurl-description-hash';

/**
 * LUD-06: an LNURL-pay invoice's description hash (`h` tag) is SHA-256 of the payRequest metadata.
 * The check reports a mismatch and, while ENFORCE_DESCRIPTION_HASH is false, still returns the
 * invoice. `fetch` is stubbed and the reporter captured, so nothing leaves the process.
 *
 *   npx tsx --test lib/lightning/lnurl-description-hash.test.ts
 */

// BOLT11 spec test vectors (lightning/bolts, 11-payment-encoding.md, "Examples").
// "Now send $24 for an entire list of things (hashed)": an `h` tag.
const SPEC_HASHED = 'lnbc20m1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqhp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqs9qrsgq7ea976txfraylvgzuxs8kgcw23ezlrszfnh8r6qtfpr6cxga50aj6txm9rxrydzd06dfeawfk6swupvz4erwnyutnjq7x39ymw6j38gp7ynn44';
const SPEC_HASHED_TEXT =
  'One piece of chocolate cake, one icecream cone, one pickle, one slice of swiss cheese, one slice of salami, one lollypop, one piece of cherry pie, one sausage, one cupcake, and one slice of watermelon';
const SPEC_HASHED_SHA256 = '3925b6f67e2c340036ed12093dd44e0368df1b6ea26c53dbe4811f58fd5db8c1';
// "Please send $3 for a cup of coffee to the same peer, within one minute": a `d` tag, no `h`.
const SPEC_DESCRIBED = 'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh';

const sha256 = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest();

/**
 * A mainnet invoice for `prefixAmount` whose `h` tag is `hash`. The signature is zeros: the check
 * reads tagged fields only, and the wallet checks the signature itself.
 */
function invoiceWithHash(hash: Buffer, prefixAmount = '10n'): string {
  const timestamp = [0, 0, 0, 0, 0, 0, 1];
  const hashWords = bech32.toWords(hash); // 52 words
  const hField = [23, Math.floor(hashWords.length / 32), hashWords.length % 32, ...hashWords];
  const signature = new Array(104).fill(0);
  return bech32.encode(`lnbc${prefixAmount}`, [...timestamp, ...hField, ...signature], 7089);
}

const reports: { message: string; data: Record<string, unknown> }[] = [];
setDescriptionHashReporterForTests((message, data) => reports.push({ message, data }));

// The payment hash of every example invoice in the BOLT11 spec.
const SPEC_PAYMENT_HASH = '0001020304050607080900010203040506070809000102030405060708090102';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  reports.length = 0;
});

test('reads the description hash of the BOLT11 spec example', () => {
  assert.deepEqual(readDescriptionTags(SPEC_HASHED), {
    ok: true,
    descriptionHashHex: SPEC_HASHED_SHA256,
    hasDescription: false,
    paymentHashHex: SPEC_PAYMENT_HASH,
  });
  assert.deepEqual(readDescriptionTags(SPEC_DESCRIBED), {
    ok: true,
    descriptionHashHex: null,
    hasDescription: true,
    paymentHashHex: SPEC_PAYMENT_HASH,
  });
});

test('anything that is not an invoice does not decode', () => {
  for (const bad of ['', 'lnbc', 'not an invoice', SPEC_HASHED.slice(0, -1) + 'q', 42, null, undefined]) {
    assert.deepEqual(readDescriptionTags(bad), { ok: false }, String(bad));
  }
  const notLightning = bech32.encode('lnurl', bech32.toWords(Buffer.alloc(80)), 2000);
  assert.deepEqual(readDescriptionTags(notLightning.replace(/^lnurl/, 'abc')), { ok: false });
});

test('the spec example matches its own text, and only that text', async () => {
  assert.deepEqual(await checkDescriptionHash(SPEC_HASHED, SPEC_HASHED_TEXT), { status: 'match' });
  assert.deepEqual(await checkDescriptionHash(SPEC_HASHED, SPEC_HASHED_TEXT + ' '), {
    status: 'mismatch',
    reason: 'wrong-description-hash',
  });
});

test('with payer data (LUD-18) the hash covers the metadata followed by the payer-data JSON', async () => {
  const metadata = SPEC_HASHED_TEXT.slice(0, 40);
  const payerDataJson = SPEC_HASHED_TEXT.slice(40);
  assert.deepEqual(await checkDescriptionHash(SPEC_HASHED, metadata, payerDataJson), { status: 'match' });
  assert.equal((await checkDescriptionHash(SPEC_HASHED, metadata)).status, 'mismatch');
});

test('an invoice with no description hash, no metadata, or no invoice at all is a mismatch', async () => {
  assert.deepEqual(await checkDescriptionHash(SPEC_DESCRIBED, '[["text/plain","x"]]'), {
    status: 'mismatch',
    reason: 'no-description-hash',
  });
  assert.deepEqual(await checkDescriptionHash(SPEC_HASHED, undefined), { status: 'mismatch', reason: 'no-metadata' });
  assert.deepEqual(await checkDescriptionHash('lnbc1garbage', 'x'), { status: 'mismatch', reason: 'not-an-invoice' });
});

test('a runtime with no SHA-256 (an http:// page) compares nothing and reports nothing', async () => {
  assert.deepEqual(await checkDescriptionHash(SPEC_HASHED, SPEC_HASHED_TEXT, undefined, null), { status: 'unchecked' });
});

test('report only: a mismatch is reported with the host and the reason, and does not throw', async () => {
  const result = await verifyInvoiceDescriptionHash(SPEC_HASHED, {
    metadata: 'other metadata',
    callback: 'https://pay.example.com/cb',
  });
  assert.deepEqual(result, { status: 'mismatch', reason: 'wrong-description-hash' });
  assert.deepEqual(reports, [
    { message: DESCRIPTION_HASH_REPORT, data: { reason: 'wrong-description-hash', host: 'pay.example.com' } },
  ]);
});

test('the enforce switch refuses a mismatch and passes a match', async () => {
  await assert.rejects(
    verifyInvoiceDescriptionHash(SPEC_HASHED, { metadata: 'other', callback: 'https://pay.example.com/cb' }, undefined, true),
    { message: DESCRIPTION_HASH_MISMATCH_ERROR }
  );
  assert.deepEqual(
    await verifyInvoiceDescriptionHash(SPEC_HASHED, { metadata: SPEC_HASHED_TEXT }, undefined, true),
    { status: 'match' }
  );
});

// --- wiring: both pay methods check the invoice they got --------------------------------------

const METADATA = '[["text/plain","Pay artist"],["text/identifier","artist@pay.example.com"]]';

function stubLnurlServer(invoice: string) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    const body = url.includes('/callback')
      ? { pr: invoice, routes: [] }
      : {
          tag: 'payRequest',
          callback: 'https://pay.example.com/lnurlp/artist/callback',
          minSendable: 1000,
          maxSendable: 100_000_000,
          metadata: METADATA,
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return urls;
}

for (const [name, pay] of [
  ['payLightningAddress', () => LNURLService.payLightningAddress('artist@pay.example.com', 1, 'hi')],
  [
    'payLNURL',
    () =>
      LNURLService.payLNURL(
        bech32.encode('lnurl', bech32.toWords(Buffer.from('https://pay.example.com/.well-known/lnurlp/artist')), 2000),
        1,
        'hi'
      ),
  ],
] as const) {
  test(`${name}: an invoice whose hash matches the metadata is returned with no report`, async () => {
    const invoice = invoiceWithHash(sha256(METADATA));
    stubLnurlServer(invoice);
    const result = await pay();
    assert.equal(result.invoice, invoice);
    assert.deepEqual(reports, []);
  });

  test(`${name}: an invoice whose hash does not match is reported (and still returned while report-only)`, async () => {
    const invoice = invoiceWithHash(sha256(METADATA + 'x'));
    stubLnurlServer(invoice);
    const result = await pay();
    assert.equal(result.invoice, invoice);
    assert.deepEqual(reports, [
      { message: DESCRIPTION_HASH_REPORT, data: { reason: 'wrong-description-hash', host: 'pay.example.com' } },
    ]);
  });
}

test('only the two pay methods ask for an invoice, so every LNURL invoice gets the check', () => {
  // requestInvoice is public. A caller that used it directly would skip the description-hash check
  // in payLightningAddress / payLNURL.
  const root = path.join(__dirname, '..', '..');
  const callers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        if (fs.readFileSync(full, 'utf8').includes('requestInvoice(')) callers.push(path.relative(root, full));
      }
    }
  };
  for (const dir of ['app', 'components', 'contexts', 'hooks', 'lib']) walk(path.join(root, dir));
  assert.deepEqual(callers, ['lib/lightning/lnurl.ts']);

  const src = fs.readFileSync(path.join(root, 'lib/lightning/lnurl.ts'), 'utf8');
  const invoiceCalls = src.match(/this\.requestInvoice\(/g) ?? [];
  const checks = src.match(/await verifyInvoiceDescriptionHash\(invoiceResponse\.pr, params, payerData\)/g) ?? [];
  assert.equal(invoiceCalls.length, 2);
  assert.equal(checks.length, invoiceCalls.length, 'each requestInvoice call is followed by the check');
});
