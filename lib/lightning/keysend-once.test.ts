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
