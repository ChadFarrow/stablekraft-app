import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nip19 } from 'nostr-tools';
import { LAST_ACCOUNT_KEY, isStillOurAccount, settleAccount } from './browser-account';

const [ONE, TWO] = ['1'.repeat(64), '2'.repeat(64)];
let kept: Map<string, string>;
beforeEach(() => {
  kept = new Map();
  const localStorage = {
    getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k),
  };
  Object.assign(globalThis, { localStorage, window: { localStorage } });
});

const signIn = (pubkey: string) => kept.set('nostr_user', JSON.stringify({ nostrPubkey: pubkey }));
const signOut = () => kept.delete('nostr_user');
const signer = (userPubkey: string, lastUsed: number) => kept.set('nostr_preferred_signer', JSON.stringify({ ...JSON.parse(kept.get('nostr_preferred_signer') || '{}'), [userPubkey]: { userPubkey, lastUsed } }));
const THINGS = ['user_settings', 'boostSenderName', 'boostPostToNostr', 'sk_wallet_meta', 'bc:config', 'wallet_manually_disconnected', 'wallet_restore_after_login', 'coinos_username'];
const fill = () => { for (const key of THINGS) kept.set(key, 'x'); kept.set('sk_data_saver', '1'); };
const left = () => THINGS.filter((key) => kept.has(key)).length;

test('the same account keeps its wallet and its settings, over a sign-out and page loads', () => {
  signIn(ONE); settleAccount(); fill();
  for (const step of [signOut, () => signIn(ONE), () => signIn(ONE)]) { step(); settleAccount(); }
  assert.equal(left(), THINGS.length);
});

test('another account starts with no wallet and no settings, and only once', () => {
  signIn(ONE); settleAccount(); fill();
  signOut(); settleAccount();
  signIn(TWO); settleAccount();
  assert.equal(left(), 0);
  assert.equal(kept.get('sk_data_saver'), '1', 'a setting of the device stays');
  fill(); settleAccount();
  assert.equal(left(), THINGS.length, 'its own ones stay');
});

test('another account without a sign-out in between, and a key in its npub form', () => {
  signIn(ONE); settleAccount(); fill();
  signIn(nip19.npubEncode(ONE)); settleAccount();
  assert.equal(left(), THINGS.length, 'the same key');
  signIn(nip19.npubEncode(TWO)); settleAccount();
  assert.equal(left(), 0);
});

test('a wallet from before anybody signed in goes to the first account', () => {
  fill(); settleAccount();
  assert.equal(kept.has(LAST_ACCOUNT_KEY), false);
  signIn(ONE); settleAccount();
  assert.equal(left(), THINGS.length);
});

test('a browser from before this kept the last account: the signer that signed in last says it', () => {
  signer(ONE, 2); signer(TWO, 1); fill(); settleAccount();
  assert.equal(left(), THINGS.length, 'nobody is signed in: nothing changes');
  signer(TWO, 3); signIn(TWO); settleAccount(); // a sign-in writes its signer before the page loads again
  assert.equal(left(), 0);
});

test('such a browser with somebody signed in: that account keeps all, also one that has no signer', () => {
  signer(ONE, 2); signIn(TWO); fill(); kept.delete('wallet_restore_after_login'); settleAccount();
  assert.equal(left(), THINGS.length - 1);
});

test('such a browser whose first page load is the one after a sign-in: the other signer says it', () => {
  for (const mark of ['wallet_restore_after_login', 'nostr_pending_favorites_sync']) {
    kept.clear(); fill(); kept.delete('wallet_restore_after_login');
    signer(ONE, 2); signer(TWO, 3); signIn(TWO); kept.set(mark, 'true'); settleAccount();
    assert.equal(left(), 0, mark);
    kept.clear(); fill();
    signer(TWO, 3); signIn(TWO); kept.set(mark, 'true'); settleAccount();
    assert.equal(left(), THINGS.length, `${mark}, and nobody else was here`);
  }
});

test('a page knows when the browser is another account\'s', () => {
  settleAccount();
  assert.equal(isStillOurAccount(), true, 'nobody ever signed in');
  signIn(ONE); settleAccount(); signOut(); settleAccount();
  assert.equal(isStillOurAccount(), true, 'after a sign-out');
  kept.set(LAST_ACCOUNT_KEY, TWO); // another tab
  assert.equal(isStillOurAccount(), false);
  signIn(TWO); settleAccount();
  assert.equal(isStillOurAccount(), true, 'after its page load');
});

test('the first sign-in of a browser is no other account for the tabs that are open', () => {
  settleAccount();
  kept.set(LAST_ACCOUNT_KEY, ONE); // another tab
  assert.equal(isStillOurAccount(), true);
  kept.set(LAST_ACCOUNT_KEY, TWO);
  assert.equal(isStillOurAccount(), false, 'the next one is');
});

test('no storage: nothing throws', () => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('SecurityError'); } });
  try { settleAccount(); assert.equal(isStillOurAccount(), true); } finally { Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: undefined }); }
});

test('the page settles it before it renders, and each payment asks right before the wallet call', () => {
  const src = (f: string) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
  assert.match(src('contexts/NostrContext.tsx'), /^if \(typeof window !== 'undefined'\) settleAccount\(\);$/m);
  const wallet = src('components/Lightning/BitcoinConnectProvider.tsx');
  for (const call of ['await currentProvider.sendPayment(invoice)', 'await currentProvider.keysend(keysendPayload)']) {
    const asked = wallet.slice(0, wallet.indexOf(call)).split('if (!isStillOurAccount()) return');
    assert.ok(asked.length > 1 && !asked.at(-1)!.includes('await '), call);
  }
});
