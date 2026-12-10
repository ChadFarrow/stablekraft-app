import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bech32 } from 'bech32';
import { keysendFailureKind, hasUnknownPaymentOutcome, PAYMENT_OUTCOME_UNKNOWN_ERROR } from './keysend-outcome';
import { ValueSplitsService } from './value-splits';
import type { ValueRecipient } from './value-parser';
import { classifyBoostFailure } from './boost-failure';
import { walletCallStopped, WALLET_CALL_STOPPED_ERROR, type WalletCallOptions } from './wallet-call';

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

// ── After the row timer: a wallet call that started before it pays nothing ───────────────────
//
// A wallet call that started before the timer can still be waiting in the provider when the timer
// fires: for the wallet to connect or unlock (`enable()`), or for the pause before a retry. value-splits
// hands each row's wallet calls a signal that it aborts when the row timer fires, and the provider
// checks it right before it hands the payment to the wallet (wallet-call.ts).

/** A promise the test resolves: the moment the person unlocks the wallet. */
function unlockLater() {
  let unlock: () => void = () => {};
  const unlocked = new Promise<void>((resolve) => { unlock = resolve; });
  return { unlocked, unlock: () => unlock() };
}

/**
 * The order of BitcoinConnectProvider's sendKeysend and sendPayment: wait for the wallet (`enable()`),
 * then `walletCallStopped`, then the wallet call, with no `await` between the last two. The source pin
 * below holds the provider to that order; `wallet` records the calls that reach the wallet.
 */
function lockedProvider(unlocked: Promise<void>) {
  const wallet = { keysend: [] as string[], sendPayment: [] as string[] };
  const signals: (AbortSignal | undefined)[] = [];
  return {
    wallet,
    signals,
    sendKeysend: async (pubkey: string, _amount: number, _message?: string, _metadata?: unknown, options?: WalletCallOptions) => {
      signals.push(options?.signal);
      await unlocked;
      if (walletCallStopped(options)) return { error: WALLET_CALL_STOPPED_ERROR };
      wallet.keysend.push(pubkey);
      return { preimage: 'paid' };
    },
    sendPayment: async (invoice: string, options?: WalletCallOptions) => {
      signals.push(options?.signal);
      await unlocked;
      if (walletCallStopped(options)) return { error: WALLET_CALL_STOPPED_ERROR };
      wallet.sendPayment.push(invoice);
      return { preimage: 'paid' };
    },
  };
}

test('a keysend that started before the row timer gets a stop signal, aborted when the timer fires', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { w, answer } = heldKeysend();
  const signals: (AbortSignal | undefined)[] = [];
  const sendKeysend = (pubkey: string, amount: number, message?: string, metadata?: unknown, options?: WalletCallOptions) => {
    signals.push(options?.signal);
    return w.sendKeysend(pubkey);
  };
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100 };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, w.sendPayment, sendKeysend);
  await untilCalled(w.calls.keysend);
  assert.ok(signals[0] instanceof AbortSignal, 'the keysend gets the row stop signal');
  assert.equal(signals[0].aborted, false, 'not aborted before the timer');
  mock.timers.tick(15_000);
  const result = await pending;

  assert.equal(signals[0].aborted, true, 'aborted when the row timer fires');
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown', 'the row is still reported as "may have been paid"');
  answer({ preimage: 'late' });
});

test('an invoice handed to the wallet before the row timer gets a stop signal, aborted when the timer fires', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  stubLnurl();
  const signals: (AbortSignal | undefined)[] = [];
  const invoices: string[] = [];
  let answer: (value: { preimage?: string; error?: string }) => void = () => {};
  const sendPayment = (invoice: string, options?: WalletCallOptions) => {
    signals.push(options?.signal);
    invoices.push(invoice);
    return new Promise<{ preimage?: string; error?: string }>((resolve) => { answer = resolve; });
  };
  const recipient: ValueRecipient = { name: 'Label', type: 'lnaddress', address: 'label@pay.example-label.com', split: 100 };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, sendPayment, wallet(unknownAnswer).sendKeysend);
  for (let i = 0; i < 50 && invoices.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(invoices.length, 1, 'the invoice reached sendPayment before the timer');
  assert.ok(signals[0] instanceof AbortSignal, 'the invoice gets the row stop signal');
  assert.equal(signals[0].aborted, false);
  mock.timers.tick(15_000);
  const result = await pending;

  assert.equal(signals[0].aborted, true, 'aborted when the row timer fires');
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');
  answer({ preimage: 'late' });
});

test('a wallet that unlocks after the row timer sends no keysend for that row', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const urls = stubLnurl();
  const { unlocked, unlock } = unlockLater();
  const p = lockedProvider(unlocked);
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100, lnurlFallback: 'artist@pay.example-label.com' };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, p.sendPayment, p.sendKeysend);
  await untilCalled(p.signals);
  mock.timers.tick(15_000);
  const result = await pending;
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown', 'reported as "may have been paid" at the timer');

  unlock();
  await drain();

  assert.equal(p.wallet.keysend.length, 0, 'no keysend reached the wallet after the row was reported');
  assert.equal(p.wallet.sendPayment.length, 0, 'and no invoice');
  assert.equal(urls.length, 0, 'and no LNURL fallback');
});

test('a wallet that unlocks after the row timer pays no invoice for that row', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  stubLnurl();
  const { unlocked, unlock } = unlockLater();
  const p = lockedProvider(unlocked);
  const recipient: ValueRecipient = { name: 'Label', type: 'lnaddress', address: 'label@pay.example-label.com', split: 100 };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, p.sendPayment, p.sendKeysend);
  for (let i = 0; i < 50 && p.signals.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.signals.length, 1, 'the invoice reached the provider before the timer');
  mock.timers.tick(15_000);
  const result = await pending;
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');

  unlock();
  await drain();

  assert.equal(p.wallet.sendPayment.length, 0, 'the invoice did not reach the wallet after the row was reported');
});

test('a wallet that unlocks before the row timer pays the row once (control)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  stubLnurl();
  const { unlocked, unlock } = unlockLater();
  const p = lockedProvider(unlocked);
  const recipient: ValueRecipient = { name: 'Artist', type: 'node', address: NODE, split: 100 };

  const pending = ValueSplitsService.sendMultiRecipientPayment([recipient], 50, p.sendPayment, p.sendKeysend);
  await untilCalled(p.signals);
  mock.timers.tick(10_000);
  unlock();
  const result = await pending;

  assert.deepEqual(p.wallet.keysend, [NODE], 'one keysend');
  assert.equal(result.success, true);
  mock.timers.tick(10_000);
  assert.equal(p.signals[0]?.aborted, false, 'a row that answered in time is never stopped');
});

test('each row has its own stop: the timer of one row stops only that row', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  stubLnurl();
  const SECOND = '02' + 'd4'.repeat(32);
  const signals: (AbortSignal | undefined)[] = [];
  const keysends: string[] = [];
  const sendKeysend = (pubkey: string, amount: number, message?: string, metadata?: unknown, options?: WalletCallOptions) => {
    signals.push(options?.signal);
    keysends.push(pubkey);
    // The first row answers at once; the second never does.
    return pubkey === NODE ? Promise.resolve({ preimage: 'first' }) : new Promise<{ preimage?: string }>(() => {});
  };
  const rows: ValueRecipient[] = [
    { name: 'Fast', type: 'node', address: NODE, split: 50 },
    { name: 'Slow', type: 'node', address: SECOND, split: 50 },
  ];

  const pending = ValueSplitsService.sendMultiRecipientPayment(rows, 100, wallet(unknownAnswer).sendPayment, sendKeysend);
  await untilCalled(keysends);
  await drain();
  mock.timers.tick(100); // the pause between rows
  for (let i = 0; i < 50 && keysends.length < 2; i++) await Promise.resolve();
  assert.deepEqual(keysends, [NODE, SECOND]);
  assert.notEqual(signals[0], signals[1], 'one signal per row');
  mock.timers.tick(15_000);
  const result = await pending;

  assert.equal(signals[0]?.aborted, false, 'the row paid in time is not stopped');
  assert.equal(signals[1]?.aborted, true, 'the row that timed out is stopped');
  assert.equal(result.successfulPayments.length, 1);
  assert.equal(result.failedPayments[0].result?.outcome, 'unknown');
});

test('walletCallStopped: only an aborted signal stops the call, and the stop text survives every rewrite', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(walletCallStopped(undefined), false);
  assert.equal(walletCallStopped({}), false);
  const stop = new AbortController();
  assert.equal(walletCallStopped({ signal: stop.signal }), false);
  assert.equal(warn.mock.callCount(), 0);
  stop.abort();
  assert.equal(walletCallStopped({ signal: stop.signal }), true);
  assert.equal(warn.mock.callCount(), 1, 'a stop logs with console.warn (kept in production)');

  // value-splits.ts and BoostButton rewrite errors that contain these words.
  for (const word of ['no route', 'unreachable', 'insufficient', 'timeout', 'experiencing issues', 'rejected', 'cancelled', 'NetworkError', 'fetch', 'HTTP 4', 'HTTP 5', 'keysend', 'Keysend', 'not supported', 'not implemented']) {
    assert.ok(!WALLET_CALL_STOPPED_ERROR.includes(word), `must not contain "${word}"`);
  }
});

test('BitcoinConnectProvider checks the row stop right before each wallet payment call and each retry', () => {
  const source = readFileSync(join(ROOT, 'components/Lightning/BitcoinConnectProvider.tsx'), 'utf8');
  const bodyOf = (head: string, next: string) => {
    const start = source.indexOf(head);
    assert.ok(start > 0, `${head} found`);
    const end = source.indexOf(next, start + head.length);
    assert.ok(end > start, `${next} found after ${head}`);
    return source.slice(start, end);
  };

  // Between the check and the wallet call there is no await: a wallet that connects or unlocks
  // after the row timer reaches the check after the timer, and the call does not start.
  const checkedRightBefore = (body: string, call: string) => {
    const at = body.indexOf(call);
    assert.ok(at > 0, `${call} found`);
    const guard = body.lastIndexOf('walletCallStopped(options)', at);
    assert.ok(guard > 0, `walletCallStopped(options) comes before ${call}`);
    // The `await` of the wallet call itself ("= await currentProvider.keysend(") does not count.
    assert.ok(!/\bawait\b/.test(body.slice(guard, at).replace(/\bawait\s*$/, '')), `no await between the check and ${call}`);
    assert.ok(body.slice(guard, at).includes('WALLET_CALL_STOPPED_ERROR'), 'a stopped call answers WALLET_CALL_STOPPED_ERROR');
  };

  const keysend = bodyOf('const sendKeysend = async (', '\n  const ');
  assert.ok(/options\?: WalletCallOptions,?\s*\)/.test(keysend), 'sendKeysend takes the row stop');
  checkedRightBefore(keysend, 'currentProvider.keysend(');

  const payment = bodyOf('const sendPayment = async (', '\n  const sendKeysend');
  assert.ok(payment.includes('options?: WalletCallOptions, retryCount = 0'), 'sendPayment takes the row stop');
  checkedRightBefore(payment, 'currentProvider.sendPayment(invoice)');
  const retries = payment.match(/return sendPayment\([^)]*\)/g) || [];
  assert.equal(retries.length, 2, 'two retry paths (no route, timeout)');
  for (const retry of retries) assert.equal(retry, 'return sendPayment(invoice, options, retryCount + 1)', 'a retry keeps the row stop');
  assert.equal((payment.match(/retryCount < \d && !walletCallStopped\(options\)/g) || []).length, 2, 'no retry starts after the row timer');

  const contextType = bodyOf('interface BitcoinConnectContextType', '\n}');
  assert.ok(contextType.includes('sendPayment: (invoice: string, options?: WalletCallOptions)'), 'the context passes the row stop to sendPayment');
  assert.ok(/options\?: WalletCallOptions\s*\) => Promise<\{ preimage\?: string; error\?: string; outcome\?: 'unknown' \}>/.test(contextType), 'and to sendKeysend');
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
