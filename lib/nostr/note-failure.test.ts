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
  assert.match(button, /toast\.warning\(`\$\{PAID_NOTE_PROBLEM\} \$\{text\}`/);
});

test('no text that can stand under a paid boost asks for a retry', () => {
  const afterThePayment = button.slice(button.indexOf("setNostrStatus('connecting')"), button.lastIndexOf("setNostrStatus('failed')"));
  assert.ok(afterThePayment.length > 5_000, 'the part that posts the note is found');
  const nip46 = readFileSync('lib/nostr/nip46-client.ts', 'utf8');
  const beforeSigning = nip46.slice(nip46.indexOf('async pingSigner('));
  assert.ok(beforeSigning.includes('Relay connection lost'), 'the part that brings the relay back before a signature is found');
  const files = ['signer-reconnect', 'nip55-client', 'signer-nudge'].map((name) => readFileSync(`lib/nostr/${name}.ts`, 'utf8'));
  for (const text of [afterThePayment, beforeSigning, ...files]) {
    assert.doesNotMatch(text, /(Error\(|toast\.\w+\(|error: )[^\n]*try (the boost |it |that )?again/i);
  }
});

test('a reason ends with one full stop, and the sentence about a log-out stays its last one', () => {
  for (const [reason, text] of [['Load failed', 'Load failed.'], ['Check your signer app.', 'Check your signer app.'], ['Wait...', 'Wait.']]) assert.equal(noteFailureText(reason), text);
  const other = noteFailureText(new SignerAccountError().message);
  assert.ok(other.endsWith(` ${LOG_OUT_COST}`), other);
});

test('only a remote signer has "Reconnect signer", in the settings and in the tip', () => {
  assert.deepEqual(['nip46', 'nsecbunker', 'nip55', 'extension', 'nip05', undefined].filter(canReconnectSigner), ['nip46', 'nsecbunker']);
  for (const file of ['components/Settings/NostrSettings.tsx', 'components/Lightning/BoostButton.tsx']) {
    assert.match(readFileSync(file, 'utf8'), /canReconnectSigner\(\w+\?\.loginType\)/, file);
  }
});
