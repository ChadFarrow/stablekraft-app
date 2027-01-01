import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LOG_OUT_COST } from '../auth/browser-account';
import { canReconnectSigner, noteFailureText, PAID_NOTE_PROBLEM } from './note-failure';
import { SignerAccountError } from './nip46-pairing';

const button = readFileSync('components/Lightning/BoostButton.tsx', 'utf8');

test('the sheet and the message of a closed sheet both say first that the boost is paid', () => {
  assert.match(PAID_NOTE_PROBLEM, /^Your boost is paid\. Do not send it again\./);
  assert.match(button, /\{PAID_NOTE_PROBLEM\}<\/div>\s*<div>\{nostrError\}/);
  assert.match(button, /const text = reason === null \? null : noteFailureText\(reason\);\s*if \(isCurrent\(\)\) applyNostrError\(text\);/);
  assert.match(button, /toast\.warning\(`\$\{PAID_NOTE_PROBLEM\} \$\{text\}`/);
});

test('no text of ours that can stand under a paid boost asks for a retry', () => {
  const afterThePayment = button.slice(button.indexOf("setNostrStatus('connecting')"), button.lastIndexOf("setNostrStatus('failed')"));
  assert.ok(afterThePayment.length > 5_000, 'the part that posts the note is found');
  const files = ['nip46-client', 'nip46-relays', 'nip46-pairing', 'signer-reconnect', 'nip55-client', 'signer-nudge'].map((name) => readFileSync(`lib/nostr/${name}.ts`, 'utf8'));
  // A message that this function does not prepare shows its text as it is.
  for (const text of [afterThePayment, files[3]]) assert.doesNotMatch(text, /(Error\(|toast\.\w+\(|error: )[^\n]*try (the boost |it |that )?again/i);
  assert.match(files[3], /export async function reconnectSignerManually/);
  let found = 0;
  for (const text of [afterThePayment, ...files]) {
    for (const [, , reason] of text.matchAll(/(['"`])((?:(?!\1)[^\n\\]|\\.)*? .*?)\1/g)) {
      if (!/\btry\b/i.test(reason)) continue;
      found++;
      assert.doesNotMatch(noteFailureText(reason), /\btry (the boost |it |that )?(again|(re)?connecting)/i, reason);
    }
  }
  assert.ok(found >= 8, `the texts of the sign-in are read too: ${found}`);
});

test('a reason is whole sentences, with one full stop each and none that says "try ..."', () => {
  for (const [reason, text] of [
    ['Load failed', 'Load failed.'],
    ['Wait...', 'Wait.'],
    ['Failed to connect to relay. Please try again.', 'Failed to connect to relay.'],
    ['Reconnection failed: No relay at wss://a.example, wss://b.example.. Please try reconnecting your signer.', 'Reconnection failed: No relay at wss://a.example, wss://b.example.'],
    ['It may be offline. Try a link with wss://a.example. Please try reconnecting your signer.', 'It may be offline.'],
    ['Is your signer open? Open it', 'Is your signer open? Open it.'],
    ['Please try again.', 'Unknown error.'],
    ['', 'Unknown error.'],
    ['Load failed ', 'Load failed.'],
  ]) assert.equal(noteFailureText(reason), text);
  assert.equal(noteFailureText('.'.repeat(50_000) + 'x').length, 1);
  assert.equal(noteFailureText('x'.repeat(50_000)).length, 601);
  const other = noteFailureText(new SignerAccountError().message);
  assert.ok(other.endsWith(` ${LOG_OUT_COST}`), other);
});

test('only a remote signer has "Reconnect signer", in the settings and in the tip', () => {
  assert.deepEqual(['nip46', 'nsecbunker', 'nip55', 'extension', 'nip05', undefined].filter(canReconnectSigner), ['nip46', 'nsecbunker']);
  for (const file of ['components/Settings/NostrSettings.tsx', 'components/Lightning/BoostButton.tsx']) {
    assert.match(readFileSync(file, 'utf8'), /canReconnectSigner\(\w+\?\.loginType\)/, file);
  }
});
