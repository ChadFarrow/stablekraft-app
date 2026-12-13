import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boostResultLine } from './boost-result-line';
import { PAYMENT_OUTCOME_UNKNOWN_ERROR } from './keysend-outcome';

const unconfirmed = { error: PAYMENT_OUTCOME_UNKNOWN_ERROR };
const refused = { error: 'Cannot find payment route to recipient' };

test('every row paid: a plain "Boost sent."', () => {
  assert.deepEqual(boostResultLine([]), { tone: 'success', text: 'Boost sent.', showRows: false });
});

test('a refused row is "not paid"', () => {
  const line = boostResultLine([refused, refused]);
  assert.equal(line.tone, 'warning');
  assert.equal(line.text, 'Boost sent, but 2 recipients were not paid. The list above shows which.');
  assert.equal(line.showRows, true);
});

// One paid row and one row the wallet did not confirm: that row may have been paid, so "not paid"
// would invite a second payment to it (security review of #354; docs/boost-notes.md).
test('an unconfirmed row is never called "not paid"', () => {
  const line = boostResultLine([unconfirmed]);
  assert.doesNotMatch(line.text, /not paid/);
  assert.match(line.text, /1 payment could not be confirmed and may have been paid/);
  assert.match(line.text, /Check your wallet before you send again\./);
  assert.equal(line.showRows, true);
});

test('refused and unconfirmed rows are counted apart', () => {
  const line = boostResultLine([refused, unconfirmed, unconfirmed]);
  assert.equal(
    line.text,
    'Boost sent, but 1 recipient was not paid, and 2 payments could not be confirmed and may have been paid. ' +
      'The list above shows which. Check your wallet before you send again.'
  );
});
