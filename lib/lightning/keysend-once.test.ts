import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bech32 } from 'bech32';
import { keysendFailureKind, hasUnknownPaymentOutcome, PAYMENT_OUTCOME_UNKNOWN_ERROR } from './keysend-outcome';
import { ValueSplitsService } from './value-splits';
import type { ValueRecipient } from './value-parser';
import { classifyBoostFailure } from './boost-failure';

/**
 * A keysend is sent once (Chad, 2026-12-09: "Keysend should just send once").
 *
 * Each keysend call is a new payment, so a second call after an error the wallet did not explain
 * can pay the same recipient twice. Nothing sends it again: not the provider (no retry), and not
 * value-splits (no LNURL fallback after a keysend whose result is unknown). `fetch` is stubbed in
 * every test: nothing leaves the process.
 */

const ROOT = join(__dirname, '..', '..');
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
});

const NODE = '03' + 'a1'.repeat(32);
const FALLBACK_NODE = '02' + 'c3'.repeat(32);

/** A real-format invoice for `msat`; its data part is filler. */
function invoiceFor(msat: number): string {
  return bech32.encode(`lnbc${(msat / 1000) * 10}n`, Array.from({ length: 300 }, (_, i) => (i * 5) % 32), 2000);
}

/** Serve LNURL-pay for any Lightning Address; record every URL. */
function stubLnurl() {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    const body = url.includes('/.well-known/lnurlp/')
      ? { tag: 'payRequest', callback: 'https://pay.example-label.com/cb', minSendable: 1000, maxSendable: 1e9, metadata: '[]' }
      : { pr: invoiceFor(Number(new URL(url).searchParams.get('amount'))) };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return urls;
}

function wallet(keysendAnswer: () => Promise<{ preimage?: string; error?: string; outcome?: 'unknown' }>) {
  const calls = { keysend: [] as string[], sendPayment: [] as string[] };
  return {
    calls,
    sendPayment: async (invoice: string) => { calls.sendPayment.push(invoice); return { preimage: 'paid' }; },
    sendKeysend: async (pubkey: string) => { calls.keysend.push(pubkey); return keysendAnswer(); },
  };
}

const unknownAnswer = async () => ({ error: PAYMENT_OUTCOME_UNKNOWN_ERROR, outcome: 'unknown' as const });

test('only a wallet refusal or a final no-route counts as "nothing was sent"', () => {
  const failed = [
    'FAILURE_REASON_NO_ROUTE',
    'Payment failed: no route found',
    'FAILURE_REASON_INSUFFICIENT_BALANCE',
    'insufficient balance',
    'user rejected',
    'User cancelled the request',
    'command not implemented',
    'Insufficient budget remaining to make payment',
    'quota exceeded',
  ];
  for (const message of failed) assert.equal(keysendFailureKind(message), 'failed', message);

  const unknown = [
    'FAILURE_REASON_TIMEOUT',
    'timeout',
    'reply timeout: event abc',
    'Keysend payment failed',
    'Payment failed',
    'internal error',
    '',
  ];
  for (const message of unknown) assert.equal(keysendFailureKind(message), 'unknown', message);

  assert.equal(keysendFailureKind('something', 'QUOTA_EXCEEDED'), 'failed');
  assert.equal(keysendFailureKind('something', 'PAYMENT_FAILED'), 'unknown');
  assert.equal(keysendFailureKind('something', 'INTERNAL'), 'unknown');
});

test('a node row whose keysend result is unknown is not paid again over its LNURL fallback', async () => {
  const urls = stubLnurl();
  const w = wallet(unknownAnswer);
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100, lnurlFallback: 'artist@pay.example-label.com' };

  const result = await ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend);

  assert.deepEqual(w.calls.keysend, [NODE], 'exactly one keysend');
  assert.equal(w.calls.sendPayment.length, 0, 'no LNURL payment after an unknown keysend');
  assert.equal(urls.length, 0, 'no LNURL request at all');
  assert.equal(result.success, false);
  assert.equal(result.failedPayments[0].result?.error, PAYMENT_OUTCOME_UNKNOWN_ERROR);
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');
});

test('a Lightning Address whose keysend result is unknown is not paid again over LNURL', async () => {
  const urls = stubLnurl();
  const w = wallet(unknownAnswer);
  const recipient: ValueRecipient = {
    name: 'Label',
    type: 'lnaddress',
    address: 'label@pay.example-label.com',
    split: 100,
    keysendFallback: { pubkey: FALLBACK_NODE, customKey: '696969', customValue: 'labelAccount' },
  };

  const result = await ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend, undefined, undefined, undefined, undefined, true);

  assert.deepEqual(w.calls.keysend, [FALLBACK_NODE], 'exactly one keysend');
  assert.equal(w.calls.sendPayment.length, 0);
  assert.equal(urls.length, 0);
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');
});

test('a keysend that surely failed still falls back to LNURL, once', async () => {
  stubLnurl();
  const w = wallet(async () => ({ error: 'Cannot find payment route to recipient - they may be offline or unreachable via Lightning Network' }));
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100, lnurlFallback: 'artist@pay.example-label.com' };

  const result = await ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend);

  assert.deepEqual(w.calls.keysend, [NODE]);
  assert.deepEqual(w.calls.sendPayment, [invoiceFor(50_000)]);
  assert.equal(result.success, true);
});

test('a row that the wallet does not answer in time is reported as unknown, not as failed', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let resolveKeysend: (value: { preimage?: string; error?: string }) => void = () => {};
  const w = wallet(() => new Promise((resolve) => { resolveKeysend = resolve; }));
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100, lnurlFallback: 'artist@pay.example-label.com' };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend);
  for (let i = 0; i < 20 && w.calls.keysend.length === 0; i++) await Promise.resolve();
  mock.timers.tick(15_000);
  const result = await pending;

  assert.equal(result.success, false);
  assert.equal(result.failedPayments[0].result?.error, PAYMENT_OUTCOME_UNKNOWN_ERROR);
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');
  resolveKeysend({ preimage: 'late' });
});

// ── After the row timer: no new payment for that row ─────────────────────────────────────────
//
// When the row timer fires, the row is reported as "may have been paid" and the boost moves on, but
// the wallet call keeps running. A late answer must not start a second payment route for that row,
// and no wallet call may start for it after the report: the person was told to check the wallet
// before sending again, so a payment that lands after that check can pay the recipient twice.

const DEFINITE_NO_ROUTE = 'Cannot find payment route to recipient - they may be offline or unreachable via Lightning Network';

/** Lets every pending promise chain run to its end. Only setTimeout is mocked, so setImmediate is real. */
async function drain() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** A keysend that answers only when the test says so. */
function heldKeysend() {
  let answer: (value: { preimage?: string; error?: string }) => void = () => {};
  const w = wallet(() => new Promise((resolve) => { answer = resolve; }));
  return { w, answer: (value: { preimage?: string; error?: string }) => answer(value) };
}

async function untilCalled(list: unknown[]) {
  for (let i = 0; i < 50 && list.length === 0; i++) await Promise.resolve();
  assert.ok(list.length > 0, 'the wallet call started');
}

test('a node row: a definite error after the row timer starts no LNURL fallback', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const urls = stubLnurl();
  const { w, answer } = heldKeysend();
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100, lnurlFallback: 'artist@pay.example-label.com' };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend);
  await untilCalled(w.calls.keysend);
  mock.timers.tick(15_000);
  const result = await pending;
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');

  answer({ error: DEFINITE_NO_ROUTE });
  await drain();

  assert.equal(urls.length, 0, 'no LNURL request after the row was reported');
  assert.equal(w.calls.sendPayment.length, 0, 'no LNURL payment after the row was reported');
});

test('a Lightning Address row: a definite keysend error after the row timer starts no LNURL fallback', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const urls = stubLnurl();
  const { w, answer } = heldKeysend();
  const recipient: ValueRecipient = {
    name: 'Label',
    type: 'lnaddress',
    address: 'label@pay.example-label.com',
    split: 100,
    keysendFallback: { pubkey: FALLBACK_NODE, customKey: '696969', customValue: 'labelAccount' },
  };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend, undefined, undefined, undefined, undefined, true);
  await untilCalled(w.calls.keysend);
  mock.timers.tick(15_000);
  const result = await pending;
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');

  answer({ error: DEFINITE_NO_ROUTE });
  await drain();

  assert.deepEqual(w.calls.keysend, [FALLBACK_NODE], 'exactly one keysend');
  assert.equal(urls.length, 0, 'no LNURL request after the row was reported');
  assert.equal(w.calls.sendPayment.length, 0, 'no LNURL payment after the row was reported');
});

test('a Lightning Address row: an invoice that arrives after the row timer is not paid', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  // The first LNURL request answers only when the test says so: a slow Lightning Address server.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (url.includes('/.well-known/lnurlp/')) {
      await held;
      return new Response(JSON.stringify({ tag: 'payRequest', callback: 'https://pay.example-label.com/cb', minSendable: 1000, maxSendable: 1e9, metadata: '[]' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ pr: invoiceFor(Number(new URL(url).searchParams.get('amount'))) }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const w = wallet(unknownAnswer);
  const recipient: ValueRecipient = { name: 'Label', type: 'lnaddress', address: 'label@pay.example-label.com', split: 100 };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend);
  await untilCalled(urls);
  mock.timers.tick(15_000);
  const result = await pending;
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');

  release();
  await drain();

  assert.ok(urls.some((url) => url.includes('/cb')), 'the late invoice was fetched (the test reached the payment step)');
  assert.equal(w.calls.sendPayment.length, 0, 'an invoice that arrives after the row was reported is not paid');
  assert.equal(w.calls.keysend.length, 0);
});

test('Coinos: a definite error before its 30 s row timer still falls back to LNURL, once', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  stubLnurl();
  const { w, answer } = heldKeysend();
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100, lnurlFallback: 'artist@pay.example-label.com' };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend, undefined, undefined, undefined, 'coinos');
  await untilCalled(w.calls.keysend);
  mock.timers.tick(20_000);
  answer({ error: DEFINITE_NO_ROUTE });
  await drain();
  const result = await pending;

  assert.deepEqual(w.calls.sendPayment, [invoiceFor(50_000)], 'the fallback paid once');
  assert.equal(result.success, true);
});

test('Coinos: a definite error after its 30 s row timer starts no LNURL fallback', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const urls = stubLnurl();
  const { w, answer } = heldKeysend();
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100, lnurlFallback: 'artist@pay.example-label.com' };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, w.sendKeysend, undefined, undefined, undefined, 'coinos');
  await untilCalled(w.calls.keysend);
  mock.timers.tick(30_000);
  const result = await pending;
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');

  answer({ error: DEFINITE_NO_ROUTE });
  await drain();

  assert.equal(urls.length, 0);
  assert.equal(w.calls.sendPayment.length, 0);
});

test('the stop is per row: the next row is still paid, and the late row is not', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const urls = stubLnurl();
  const SECOND = '02' + 'd4'.repeat(32);
  let answerFirst: (value: { preimage?: string; error?: string }) => void = () => {};
  const w = wallet(() => (w.calls.keysend.length === 1
    ? new Promise((resolve) => { answerFirst = resolve; })
    : Promise.resolve({ preimage: 'second' })));
  const rows: ValueRecipient[] = [
    { name: 'Slow', type: 'node', address: NODE, split: 50, lnurlFallback: 'slow@pay.example-label.com' },
    { name: 'Fast', type: 'node', address: SECOND, split: 50, lnurlFallback: 'fast@pay.example-label.com' },
  ];

  const pending = ValueSplitsService.sendMultiRecipientPayment(rows, 100, w.sendPayment, w.sendKeysend);
  await untilCalled(w.calls.keysend);
  mock.timers.tick(15_000);
  await drain();
  mock.timers.tick(100); // the pause between rows
  const result = await pending;

  assert.deepEqual(w.calls.keysend, [NODE, SECOND]);
  assert.equal(result.successfulPayments.length, 1, 'the next row was paid');
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');

  answerFirst({ error: DEFINITE_NO_ROUTE });
  await drain();

  assert.equal(urls.length, 0, 'the late row starts no LNURL request');
  assert.equal(w.calls.sendPayment.length, 0, 'the late row is not paid over LNURL');
});

test('BitcoinConnectProvider sends a keysend once: no retry, and an unknown result says so', () => {
  const source = readFileSync(join(ROOT, 'components/Lightning/BitcoinConnectProvider.tsx'), 'utf8');
  const start = source.indexOf('const sendKeysend = async (');
  assert.ok(start > 0, 'sendKeysend found');
  const end = source.indexOf('\n  const ', start + 30);
  const body = source.slice(start, end);

  assert.equal((body.match(/\bsendKeysend\(/g) || []).length, 0, 'sendKeysend never calls itself');
  assert.ok(!/retryCount/.test(body), 'no retry counter in sendKeysend');
  assert.equal((body.match(/\.keysend\(/g) || []).length, 1, 'one wallet keysend call');
  assert.ok(body.includes('keysendFailureKind('), 'errors are sorted by keysendFailureKind');
  assert.ok(body.includes("outcome: 'unknown'"), 'an unknown result is returned as such');
  assert.ok(body.includes('buildKeysendCustomRecords('), 'records are built and checked in one place');
});

test('the unknown-result text survives every rewrite and has its own failure category', () => {
  for (const word of ['no route', 'unreachable', 'insufficient', 'timeout', 'experiencing issues', 'rejected', 'cancelled', 'NetworkError', 'fetch', 'HTTP 4', 'HTTP 5', 'Invalid Lightning Address', 'keysend', 'Keysend', 'not supported', 'not implemented']) {
    assert.ok(!PAYMENT_OUTCOME_UNKNOWN_ERROR.includes(word), `must not contain "${word}"`);
  }
  assert.deepEqual(classifyBoostFailure(PAYMENT_OUTCOME_UNKNOWN_ERROR), { category: 'outcome-unknown', userActionable: false });
  assert.deepEqual(classifyBoostFailure(`Artist: ${PAYMENT_OUTCOME_UNKNOWN_ERROR}, Label: Payment timeout`), { category: 'outcome-unknown', userActionable: false });
  assert.ok(hasUnknownPaymentOutcome(`Artist: ${PAYMENT_OUTCOME_UNKNOWN_ERROR}`));
  assert.ok(!hasUnknownPaymentOutcome('Payment timeout - recipient may be experiencing issues'));
});
