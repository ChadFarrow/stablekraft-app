/**
 * The 2 sat fee of a manual boost: one invoice, one wallet payment, and a result within a time limit.
 * `fetch` is stubbed in every test: nothing leaves the process.
 *
 *   npx tsx --test lib/lightning/platform-fee.test.ts
 */
import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bech32 } from 'bech32';
import { payPlatformFee } from './platform-fee';
import { PAYMENT_OUTCOME_UNKNOWN_ERROR } from './keysend-outcome';
import type { SendPayment } from './value-splits';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
});

const VERIFY = 'https://pay.example-label.com/verify/1';

const PREIMAGE = 'cc'.repeat(32);
/** Timestamp, the payment hash of PREIMAGE (`p`, 52 words), then a filler signature. */
const INVOICE_WORDS = [
  ...Array(7).fill(0), 1, 1, 20,
  ...bech32.toWords(createHash('sha256').update(Buffer.from(PREIMAGE, 'hex')).digest()),
  ...Array(104).fill(3),
];

function stubLnurl({ verify, settled, preimage = PREIMAGE }: { verify?: boolean; settled?: boolean; preimage?: string | null } = {}) {
  const seen = { invoices: 0, verifies: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    let body: unknown;
    if (url.startsWith('/')) return new Response('', { status: 503 }); // the BoostBox proxy
    if (url.includes('/.well-known/lnurlp/')) {
      body = { tag: 'payRequest', callback: 'https://pay.example-label.com/cb', minSendable: 1000, maxSendable: 1e9, metadata: '[]' };
    } else if (url === VERIFY) {
      seen.verifies++;
      body = { status: 'OK', settled: !!settled, preimage: settled ? preimage : null };
    } else {
      seen.invoices++;
      const msat = Number(new URL(url).searchParams.get('amount'));
      body = {
        pr: bech32.encode(`lnbc${(msat / 1000) * 10}n`, INVOICE_WORDS, 2000),
        ...(verify ? { verify: VERIFY } : {}),
      };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return seen;
}

/** A fake wallet whose answer the test gives: `answer(...)`, or never. */
function heldWallet() {
  const calls: Array<{ invoice: string; signal?: AbortSignal }> = [];
  let answer: (value: { preimage?: string; error?: string }) => void = () => {};
  const sendPayment: SendPayment = (invoice, options) => {
    calls.push({ invoice, signal: options?.signal });
    return new Promise((resolve) => { answer = resolve; });
  };
  return { calls, sendPayment, answer: (v: { preimage?: string; error?: string }) => answer(v) };
}

const pay = (sendPayment: SendPayment) => payPlatformFee({
  name: 'StableKraft',
  address: 'fee@pay.example-label.com',
  amount: 2,
  message: 'Metaboost',
  metadata: {},
  sendPayment,
  sendKeysend: async () => { throw new Error('the fee is never a keysend'); },
});

async function drain() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}
async function untilCalled(calls: unknown[]) {
  for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, 'the wallet got the fee invoice');
}

test('a wallet that works: sent, one invoice, one payment', async () => {
  const seen = stubLnurl();
  const calls: string[] = [];
  const fee = await pay(async (invoice) => { calls.push(invoice); return { preimage: 'ok' }; });
  assert.deepEqual(fee, { status: 'sent' });
  assert.equal(calls.length, 1);
  assert.equal(seen.invoices, 1);
});

test('a wallet that fails at once: failed with its reason, and no second try', async () => {
  const seen = stubLnurl();
  const calls: string[] = [];
  const fee = await pay(async (invoice) => { calls.push(invoice); return { error: 'Insufficient balance in your Lightning wallet' }; });
  assert.deepEqual(fee, { status: 'failed', error: 'Insufficient balance in your Lightning wallet' });
  assert.equal(calls.length, 1);
  assert.equal(seen.invoices, 1);
});

test('a wallet that never answers: unknown at the limit, its call is stopped, and no second invoice', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const seen = stubLnurl();
  const w = heldWallet();
  const pending = pay(w.sendPayment);
  await untilCalled(w.calls);
  assert.equal(w.calls[0].signal?.aborted, false);
  mock.timers.tick(15_000);
  assert.deepEqual(await pending, { status: 'unknown', error: PAYMENT_OUTCOME_UNKNOWN_ERROR });
  assert.equal(w.calls[0].signal?.aborted, true, 'the provider may not retry after the limit');
  await drain();
  assert.equal(w.calls.length, 1);
  assert.equal(seen.invoices, 1);
});

test('a wallet that answers after the limit: still unknown, and nothing is sent again', async () => {
  for (const late of [{ preimage: 'late' }, { error: 'Cannot find payment route to recipient' }]) {
    mock.timers.reset();
    mock.timers.enable({ apis: ['setTimeout'] });
    const seen = stubLnurl();
    const w = heldWallet();
    const pending = pay(w.sendPayment);
    await untilCalled(w.calls);
    mock.timers.tick(15_000);
    assert.equal((await pending).status, 'unknown');
    w.answer(late);
    await drain();
    assert.equal(w.calls.length, 1);
    assert.equal(seen.invoices, 1);
  }
});

test('a lost wallet answer: the payee says the invoice is paid, so the fee is sent', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const seen = stubLnurl({ verify: true, settled: true });
  const w = heldWallet();
  const pending = pay(w.sendPayment);
  await untilCalled(w.calls);
  mock.timers.tick(15_000);
  assert.deepEqual(await pending, { status: 'sent' });
  assert.equal(seen.verifies, 1);
});

test('a lost wallet answer: "settled" without the preimage of the invoice proves nothing', async () => {
  for (const preimage of [null, 'cc', 'dd'.repeat(32)]) {
    mock.timers.enable({ apis: ['setTimeout'] });
    const seen = stubLnurl({ verify: true, settled: true, preimage });
    const w = heldWallet();
    const pending = pay(w.sendPayment);
    await untilCalled(w.calls);
    mock.timers.tick(15_000);
    assert.equal((await pending).status, 'unknown', String(preimage));
    assert.equal(seen.verifies, 1);
    mock.timers.reset();
  }
});

test('a lost wallet answer: "not settled" at the payee stays unknown, never failed, even after a late failure', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const seen = stubLnurl({ verify: true, settled: false });
  const w = heldWallet();
  const pending = pay(w.sendPayment);
  await untilCalled(w.calls);
  mock.timers.tick(15_000);
  w.answer({ error: 'Cannot find payment route to recipient' });
  assert.equal((await pending).status, 'unknown');
  assert.equal(seen.verifies, 1, 'one check only');
});

test('a wallet that reports a timeout itself is unknown, not failed', async () => {
  stubLnurl();
  const fee = await pay(async () => ({ error: 'Payment timed out - the recipient may be experiencing issues' }));
  assert.equal(fee.status, 'unknown');
});

test('in the Boost button nothing waits for the fee, the boost log or the note before the result shows', () => {
  const button = readFileSync(join(__dirname, '..', '..', 'components/Lightning/BoostButton.tsx'), 'utf8');
  assert.doesNotMatch(button, /await\s+(sendPlatformFeeMetaboost|payPlatformFee)\(/, 'an awaited fee holds up what follows it');
  // Only the body of sendBoost: the same calls, or the same two lines, in another function prove nothing here.
  const start = button.indexOf('\n  const sendBoost = async () => {\n');
  assert.ok(start > 0, 'BoostButton has sendBoost');
  const end = button.indexOf('\n  };\n', start);
  assert.ok(end > start, 'sendBoost ends at its own closing brace');
  const sendBoost = button.slice(start, end);
  const done = sendBoost.indexOf('payingRef.current = false;\n      setIsSending(false);');
  assert.ok(done > 0, 'the wallet result ends "Sending..."');
  for (const step of ['logBoost(', 'sendPlatformFeeMetaboost(', 'ensureSignerAvailable(']) {
    assert.ok(sendBoost.indexOf(step) > done, `${step} starts only after Done shows`);
  }
});
