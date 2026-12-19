/**
 * Which relay events count as the signer (nip46-pairing.ts), and that the client has no
 * other way in. The same rules run in a browser in `E2E_ONLY=pairing npm run e2e:signers`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';
import { bytesToHex } from 'nostr-tools/utils';
import { PAIRING_LIMIT_MS, accountKey, mayHoldWalletBackup, readSignerEvent, type SignerLink } from './nip46-pairing';

const NOW = 1_800_000_000_000;
const SECRET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const appSk = generateSecretKey();
const app = { publicKey: getPublicKey(appSk), privateKey: bytesToHex(appSk) };
const signerSk = generateSecretKey();
const signer = getPublicKey(signerSk);
const otherSk = generateSecretKey();

const event = (sk: Uint8Array, content: string, tags = [['p', app.publicKey]], kind = 24133) =>
  finalizeEvent({ kind, created_at: 1_800_000_000, tags, content }, sk);
const sealed = (sk: Uint8Array, message: unknown, tags?: string[][]) =>
  event(sk, nip44.encrypt(JSON.stringify(message), nip44.getConversationKey(sk, app.publicKey)), tags);

const open: SignerLink = { app, secret: SECRET, pairingEndsAt: NOW + PAIRING_LIMIT_MS };
const paired: SignerLink = { app, secret: SECRET, signer };
const read = (e: ReturnType<typeof event>, link: SignerLink, now = NOW) => readSignerEvent(e, link, now);

test('the answer with the secret of the link names the signer, whatever its id', () => {
  for (const id of ['x', SECRET, undefined]) {
    assert.deepEqual(read(sealed(signerSk, { id, result: SECRET, error: '' }), open), { is: 'paired', signer });
  }
});

test('any other result leaves the pairing open, and is told apart from noise', () => {
  for (const result of ['ack', signer, SECRET.toUpperCase(), `${SECRET} `, `["${SECRET}"]`]) {
    assert.deepEqual(read(sealed(signerSk, { id: 'x', result }), open), { is: 'unproven' }, result);
  }
  for (const message of [{ id: 'x', result: 'auth_url' }, { id: 'x', error: 'no' }, { id: 'x', result: { a: 1 } }, { method: 'connect', params: [SECRET] }, [SECRET], SECRET]) {
    assert.deepEqual(read(sealed(signerSk, message), open), { is: 'ignored' }, JSON.stringify(message));
  }
});

test('only an event that is sealed for this app and tagged with its key is read', () => {
  const answer = { id: 'x', result: SECRET };
  for (const link of [open, paired]) {
    assert.equal(read(event(signerSk, JSON.stringify(answer)), link).is, 'ignored', 'plain JSON');
    assert.equal(read(event(signerSk, signer), link).is, 'ignored', 'a bare key');
    assert.equal(read(sealed(signerSk, answer, []), link).is, 'ignored', 'no p tag');
    assert.equal(read(sealed(signerSk, answer, [['p', signer]]), link).is, 'ignored', 'the p tag of another app');
    const elsewhere = nip44.encrypt(JSON.stringify(answer), nip44.getConversationKey(signerSk, getPublicKey(otherSk)));
    assert.equal(read(event(signerSk, elsewhere), link).is, 'ignored', 'sealed for another key');
  }
  const note = { ...sealed(signerSk, answer), kind: 1 };
  assert.equal(read(note, open).is, 'ignored', 'another kind');
});

test('an answer in NIP-04 is told, not read', () => {
  const old = event(signerSk, 'AAAA?iv=AAAA');
  assert.deepEqual(read(old, open), { is: 'unproven' });
  assert.deepEqual(read(old, paired), { is: 'ignored' });
  assert.deepEqual(read(old, open, NOW + PAIRING_LIMIT_MS), { is: 'ignored' });
});

test('a pairing has a secret and an end', () => {
  assert.equal(read(sealed(signerSk, { id: 'x', result: '' }), { ...open, secret: '' }).is, 'ignored');
  assert.equal(read(sealed(signerSk, { id: 'x', result: SECRET }), { ...open, secret: undefined }).is, 'ignored');
  assert.equal(read(sealed(signerSk, { id: 'x', result: SECRET }), open, NOW + PAIRING_LIMIT_MS).is, 'ignored');
  assert.equal(read(sealed(signerSk, { id: 'x', result: SECRET }), { app, secret: SECRET }).is, 'ignored');
});

test('a known signer is the only one that answers, for a pairing, a bunker:// link and a restore alike', () => {
  assert.deepEqual(read(sealed(signerSk, { id: '7', result: 'ack' }), paired), { is: 'answer', message: { id: '7', result: 'ack' } });
  assert.deepEqual(read(sealed(signerSk, { id: '7', error: 'no' }), { app, signer }), { is: 'answer', message: { id: '7', error: 'no' } });
  for (const result of ['ack', SECRET, signer]) {
    const message = { id: '7', result };
    for (const link of [paired, { ...open, signer }]) assert.deepEqual(read(sealed(otherSk, message), link), { is: 'other-key', message });
  }
});

test('an account is 64 hex characters', () => {
  assert.equal(accountKey(signer.toUpperCase()), signer);
  for (const bad of ['ack', '', undefined, null, {}, `${signer}0`, SECRET]) assert.throws(() => accountKey(bad), /did not return a public key/);
});

test('the wallet backup needs a proven pairing, and an extension has none to prove', () => {
  for (const remote of ['nip46', 'nsecbunker']) {
    assert.equal(mayHoldWalletBackup(remote, { proven: true, pubkey: signer }, signer), true);
    assert.equal(mayHoldWalletBackup(remote, { proven: true, pubkey: app.publicKey }, signer), false, 'another account');
    assert.equal(mayHoldWalletBackup(remote, { proven: false, pubkey: signer }, signer), false);
    assert.equal(mayHoldWalletBackup(remote, { pubkey: signer }, signer), false, 'saved before it was recorded');
    assert.equal(mayHoldWalletBackup(remote, null, signer), false);
  }
  assert.equal(mayHoldWalletBackup('nip07', null, signer), true);
  assert.equal(mayHoldWalletBackup(null, null, signer), true);
});

test('the client reads relay events through readSignerEvent alone', () => {
  const source = readFileSync(new URL('./nip46-client.ts', import.meta.url), 'utf8');
  assert.match(source, /onEvent: \(event: Event\) => this\.handleSignerEvent\(/);
  assert.equal(source.match(/readSignerEvent\(/g)?.length, 1);
  assert.doesNotMatch(source, /nip44\.decrypt|nip04|new WebSocket/, 'no second reader of answers');
  assert.match(source, /filters = \[\{ kinds: \[24133\], '#p': \[appPubkey\] \}\]/);
  assert.match(source, /if \(this\.connection && saved\.proven\) this\.connection\.proven = true;/);
  const proofs = source.match(/proven = [^;]+;/g);
  assert.deepEqual(proofs, ['proven = true;', 'proven = true;', 'proven = true;'], 'a new place that proves a pairing needs its own test');
});

test('a saved sign-in without a signer key asks for a new one, and opens no pairing', async () => {
  const { NIP46Client } = await import('./nip46-client');
  const client = new NIP46Client();
  await assert.rejects(client.restore({ signerUrl: 'wss://127.0.0.1:1', token: SECRET, connected: false }), /sign in again/);
  assert.equal(client.getConnection(), null);
});

test('a link without a secret opens no pairing', async () => {
  const { NIP46Client } = await import('./nip46-client');
  await assert.rejects(new NIP46Client().connect('wss://127.0.0.1:1', '', true), /no secret/);
});

test('every read and write of the wallet backup asks for access first', () => {
  const source = readFileSync(new URL('./nwc-backup.ts', import.meta.url), 'utf8');
  for (const fn of ['fetchNwcBackup', 'publishNwcBackup']) {
    assert.match(source, new RegExp(`export async function ${fn}\\([^{]*\\{\\n  await requireBackupAccess\\(pubkey\\);`));
  }
});

test('the signer of a restored sign-in must name the account of that sign-in', async () => {
  const { NIP46Client } = await import('./nip46-client');
  const { SignerAccountError } = await import('./nip46-pairing');
  const client = new NIP46Client() as any;
  client.connect = async () => {
    client.connection = { signerUrl: `bunker://${signer}`, token: SECRET, connected: false, pubkey: '' };
  };
  const account = app.publicKey;
  // The account of the session counts when the saved connection does not hold one.
  for (const [saved, session] of [[account, undefined], [undefined, account], [account, account]]) {
    await client.restore({ signerUrl: `bunker://${signer}`, token: SECRET, connected: false, pubkey: saved }, session);
    assert.throws(() => client.signedInAs(signer), SignerAccountError);
    assert.equal(client.connection.pubkey, '', 'and it does not become the account');
    assert.equal(client.connection.proven, undefined);
    assert.equal(client.signedInAs(account), account);
    assert.equal(client.connection.proven, true);
  }
  const reconnect = readFileSync('lib/nostr/signer-reconnect.ts', 'utf8');
  assert.doesNotMatch(reconnect, /\.pubkey = /, 'only the signer names the account');
});

test('a restore that fails leaves no client with open sockets', async () => {
  const { NIP46Client, restoreSigner } = await import('./nip46-client');
  const proto = NIP46Client.prototype as any;
  const { restore, authenticate, disconnect, getConnection } = proto;
  const saved = { signerUrl: `bunker://${signer}`, token: SECRET, connected: false, proven: true };
  let closed = 0;
  proto.disconnect = async () => void closed++;
  try {
    proto.authenticate = async () => signer;
    proto.getConnection = function () { return this.connection; };
    proto.restore = async function (c: object) { this.connection = { ...c }; };
    assert.ok((await restoreSigner(saved, signer)) instanceof NIP46Client);
    assert.equal(closed, 0);
    // Without the proof: a pairing link is not even opened, a bunker:// signer must answer now.
    await assert.rejects(restoreSigner({ ...saved, signerUrl: 'nostrconnect://x', proven: undefined }, signer), /sign in again/);
    assert.equal(closed, 0);
    await assert.rejects(restoreSigner({ ...saved, proven: undefined }, signer), /sign in again/);
    assert.equal(closed, 1);
    closed = 0;
    proto.authenticate = async () => { throw new Error('no answer'); };
    await assert.rejects(restoreSigner(saved, signer), /no answer/);
    assert.equal(closed, 1);
    proto.restore = async () => { throw new Error('no relay'); };
    await assert.rejects(restoreSigner(saved, signer), /no relay/);
    assert.equal(closed, 2);
  } finally {
    Object.assign(proto, { restore, authenticate, disconnect, getConnection });
  }
  const others = ['lib', 'components', 'contexts', 'app']
    .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((file) => `${dir}/${file}`))
    .filter((file) => /(?<!\.test)\.tsx?$/.test(file) && file !== 'lib/nostr/nip46-client.ts');
  assert.ok(others.length > 100);
  for (const file of others) assert.doesNotMatch(readFileSync(file, 'utf8'), /lient\.restore\(/, `${file}: restore a saved signer through restoreSigner`);
});
