/**
 * What an AutoBoost reports and shows when some split rows are paid and some are not.
 *
 * The track-end AutoBoost (`triggerAutoBoost` in contexts/AudioContext.tsx) counted a boost as
 * `succeeded` as soon as one row was paid, sent its report with no `failedRecipients`, and showed
 * "Auto-boost: 100 sats" — so a boost where most of the sats never left the wallet looked fully paid
 * to the listener, and the unpaid rows reached neither the Railway log nor the BoostFailure table.
 * `isPartialSuccess` does not catch it: it is false below 50% paid, and 2 of 5 rows is 40%.
 *
 *   npx tsx --test lib/lightning/autoboost-outcome.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { autoBoostToast, unpaidRecipients } from './autoboost-outcome';
import { PAYMENT_OUTCOME_UNKNOWN_ERROR } from './keysend-outcome';
import type { MultiRecipientResult, ValueSplitPayment } from './value-splits';

const paid = (name: string, address: string, amount: number): ValueSplitPayment => ({
  recipient: { name, address, type: 'node', split: amount },
  amount,
  result: { success: true, preimage: 'aa'.repeat(32), recipient: address, amount },
});
const unpaid = (name: string, address: string, amount: number, error?: string): ValueSplitPayment => ({
  recipient: { name, address, type: 'node', split: amount },
  amount,
  result: { success: false, error, recipient: address, amount },
});

function result(ok: ValueSplitPayment[], failed: ValueSplitPayment[]): MultiRecipientResult {
  const rate = ok.length / (ok.length + failed.length);
  return {
    success: ok.length > 0,
    totalAmount: [...ok, ...failed].reduce((s, p) => s + p.amount, 0),
    successfulPayments: ok,
    failedPayments: failed,
    errors: failed.map((p) => `${p.recipient.name}: ${p.result?.error}`),
    primaryPreimage: ok[0]?.result?.preimage,
    isPartialSuccess: rate >= 0.5 && rate < 1,
    successRate: rate,
  };
}

// Two of five rows paid: `success` is true and `isPartialSuccess` is false (40% < 50%).
const twoOfFive = result(
  [paid('Mirror Node', '02aa', 5), paid('Tip Bot', '02bb', 1)],
  [
    unpaid('Band Wallet', '03cc', 84, 'Cannot find payment route to recipient'),
    unpaid('Host Wallet', '03cc', 5, 'Cannot find payment route to recipient'),
    unpaid('', '03dd', 5),
  ],
);

test('a boost with unpaid rows names every unpaid row, even below 50% paid', () => {
  assert.equal(twoOfFive.success, true);
  assert.equal(twoOfFive.isPartialSuccess, false);
  assert.deepEqual(unpaidRecipients(twoOfFive), [
    { name: 'Band Wallet', amount: 84, error: 'Cannot find payment route to recipient' },
    { name: 'Host Wallet', amount: 5, error: 'Cannot find payment route to recipient' },
    // No name: the address names it. No error text: the log route still needs one.
    { name: '03dd', amount: 5, error: 'unknown error' },
  ]);
});

test('a fully paid boost sends no failedRecipients at all', () => {
  const all = result([paid('Band Wallet', '03cc', 95), paid('Tip Bot', '02bb', 5)], []);
  assert.equal(unpaidRecipients(all), undefined);
});

test('the toast of a fully paid boost is unchanged', () => {
  const all = result([paid('Band Wallet', '03cc', 95), paid('Tip Bot', '02bb', 5)], []);
  assert.deepEqual(autoBoostToast(all, 100), { type: 'success', message: 'Auto-boost: 100 sats ⚡' });
});

test('the toast of a partly paid boost says how many sats went out and warns', () => {
  assert.deepEqual(autoBoostToast(twoOfFive, 100), {
    type: 'warning',
    message: 'Auto-boost: 6 of 100 sats sent. 3 recipients could not be paid.',
  });
  const oneUnpaid = result([paid('Band Wallet', '03cc', 95)], [unpaid('Tip Bot', '02bb', 5, 'timeout')]);
  assert.deepEqual(autoBoostToast(oneUnpaid, 100), {
    type: 'warning',
    message: 'Auto-boost: 95 of 100 sats sent. 1 recipient could not be paid.',
  });
});

// A row whose result the wallet did not confirm may have been paid (keysend-outcome.ts): the toast
// must not count it as "could not be paid", and must not count its sats as surely not sent.
const unconfirmed = (name: string, address: string, amount: number): ValueSplitPayment => ({
  recipient: { name, address, type: 'node', split: amount },
  amount,
  result: { success: false, outcome: 'unknown', error: PAYMENT_OUTCOME_UNKNOWN_ERROR, recipient: address, amount },
});

test('the toast of a boost with an unconfirmed row says "could not be confirmed", not "could not be paid"', () => {
  const oneUnconfirmed = result([paid('Band Wallet', '03cc', 95)], [unconfirmed('Tip Bot', '02bb', 5)]);
  assert.deepEqual(autoBoostToast(oneUnconfirmed, 100), {
    type: 'warning',
    message: 'Auto-boost: 95 of 100 sats confirmed. 1 payment could not be confirmed. Check your wallet.',
  });

  const mixed = result(
    [paid('Mirror Node', '02aa', 5), paid('Tip Bot', '02bb', 1)],
    [
      unpaid('Band Wallet', '03cc', 84, 'Cannot find payment route to recipient'),
      unconfirmed('Host Wallet', '03dd', 5),
      unconfirmed('Side Project', '03ee', 5),
    ],
  );
  assert.deepEqual(autoBoostToast(mixed, 100), {
    type: 'warning',
    message: 'Auto-boost: 6 of 100 sats confirmed. 1 recipient could not be paid. 2 payments could not be confirmed. Check your wallet.',
  });
});

test('an unconfirmed row is still reported with its own error', () => {
  const oneUnconfirmed = result([paid('Band Wallet', '03cc', 95)], [unconfirmed('Tip Bot', '02bb', 5)]);
  assert.deepEqual(unpaidRecipients(oneUnconfirmed), [{ name: 'Tip Bot', amount: 5, error: PAYMENT_OUTCOME_UNKNOWN_ERROR }]);
});

// ── The track-end AutoBoost must report its unpaid rows ──────────────────────────────────────

const root = join(__dirname, '..', '..');

/** The text between the first `start` and the first `end` after it. */
function region(file: string, start: string, end: string): string {
  const src = readFileSync(join(root, file), 'utf8');
  const a = src.indexOf(start);
  assert.ok(a >= 0, `${file}: "${start}" not found — update this test with the code`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `${file}: "${end}" not found after "${start}"`);
  return src.slice(a, b);
}

test('contexts/AudioContext.tsx: the track-end AutoBoost reports its unpaid rows and warns on a partial boost', () => {
  const code = region('contexts/AudioContext.tsx', 'const triggerAutoBoost = useCallback(', 'const triggerAutoBoostRef');
  const succeeded = code.slice(code.indexOf("status: 'succeeded'") - 200, code.indexOf("status: 'succeeded'") + 200);
  assert.ok(code.includes("status: 'succeeded'"), "the track-end AutoBoost no longer reports status: 'succeeded'");
  assert.match(succeeded, /failedRecipients/, 'the track-end AutoBoost success report carries no failedRecipients: a partly paid boost reads as fully paid');
  assert.match(code, /unpaidRecipients\(/, 'the track-end AutoBoost must name its unpaid rows with lib/lightning/autoboost-outcome.ts');
  assert.match(code, /autoBoostToast\(/, 'the track-end AutoBoost must pick its toast with lib/lightning/autoboost-outcome.ts');
  assert.doesNotMatch(code, /toast\.success\(`Auto-boost: \$\{amount\} sats ⚡`\)/, 'a fixed success toast says "100 sats" when only some rows were paid');
});
