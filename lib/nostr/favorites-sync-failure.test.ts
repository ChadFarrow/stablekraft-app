import test from 'node:test';
import assert from 'node:assert/strict';
import { signedAsAsked, syncFailureFrom, syncFailureNotice, type SyncFailure } from './favorites-sync-failure';
import { SignerRequestError } from './nip46-relays';

const template = { kind: 10333, created_at: 100, content: '', tags: [['alt', 'list'], ['i', 'podcast:guid:a'], ['i', 'podcast:guid:b']] };
const signed = { ...template, id: 'x', pubkey: 'me', sig: 'y' };

test('the list is published only as it was asked for, under the key it was asked for', () => {
  assert.equal(signedAsAsked(signed, template, 'me'), true);
  // A heart tap asks for two signatures; the reply to the OTHER one must never go out as the list.
  assert.equal(signedAsAsked({ ...signed, kind: 30001 }, template, 'me'), false);
  // A reply cut short, or one for an older and shorter list.
  assert.equal(signedAsAsked({ ...signed, tags: template.tags.slice(0, 2) }, template, 'me'), false);
  assert.equal(signedAsAsked({ ...signed, content: 'other' }, template, 'me'), false);
  // Another account in the same signer app: it would replace THAT person's list.
  assert.equal(signedAsAsked({ ...signed, pubkey: 'someone-else' }, template, 'me'), false);
  assert.equal(signedAsAsked(null, template, 'me'), false);
});

test('a signer may add a tag of its own or restamp the time', () => {
  assert.equal(signedAsAsked({ ...signed, created_at: 101, tags: [...template.tags, ['client', 'Signer']] }, template, 'me'), true);
  // Entries out of order are another list: medium is positional.
  assert.equal(signedAsAsked({ ...signed, tags: [template.tags[0], template.tags[2], template.tags[1]] }, template, 'me'), false);
});

test('what went wrong at the signer is named for what it is', () => {
  assert.equal(syncFailureFrom(new SignerRequestError('too-large', 'm')), 'too-large-for-signer');
  assert.equal(syncFailureFrom(new SignerRequestError('no-answer', 'm')), 'signer');
  assert.equal(syncFailureFrom(new SignerRequestError('unreachable', 'm')), 'signer');
  assert.equal(syncFailureFrom(new Error('NIP-46 error: user rejected')), 'signer');
});

test('each failure has its own words, and an action that can help', () => {
  const all: SyncFailure[] = ['relays', 'signer', 'private-half', 'too-large-for-signer', 'too-large-to-encrypt', 'refused', 'app'];
  assert.equal(new Set(all.map((f) => syncFailureNotice(f).text)).size, all.length);
  // Only one of them may blame the relays for being away.
  assert.deepEqual(all.filter((f) => /Couldn't reach the relays/.test(syncFailureNotice(f).text)), ['relays']);
  // A retry over the same pairing is refused again for the same size.
  assert.equal(syncFailureNotice('too-large-for-signer').action, 'sign-in');
  assert.equal(syncFailureNotice('signer').action, 'reconnect');
});
