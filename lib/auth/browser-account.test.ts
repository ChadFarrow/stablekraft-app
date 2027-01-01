import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { nip19 } from 'nostr-tools';
import { LAST_ACCOUNT_KEY, LAST_SIGN_OUT_KEY, WALLET_ENDED_EVENT, endWallet, isStillOurAccount, settleAccount } from './browser-account';

const [ONE, TWO] = ['1'.repeat(64), '2'.repeat(64)];
let kept: Map<string, string>;
let heard: string[];
beforeEach(() => {
  kept = new Map();
  heard = [];
  const localStorage = {
    getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k),
  };
  Object.assign(globalThis, { localStorage, window: { localStorage, dispatchEvent: (e: Event) => heard.push(e.type) } });
  settleAccount(); // a page load of its own
});

const signIn = (pubkey: string) => kept.set('nostr_user', JSON.stringify({ nostrPubkey: pubkey }));
const signOut = () => kept.delete('nostr_user');
const signer = (userPubkey: string, lastUsed: number) => kept.set('nostr_preferred_signer', JSON.stringify({ ...JSON.parse(kept.get('nostr_preferred_signer') || '{}'), [userPubkey]: { userPubkey, lastUsed } }));
const THINGS = ['user_settings', 'boostSenderName', 'boostPostToNostr', 'sk_wallet_meta', 'bc:config', 'wallet_manually_disconnected', 'wallet_restore_after_login', 'coinos_username'];
const fill = () => { for (const key of THINGS) kept.set(key, 'x'); kept.set('sk_data_saver', '1'); };
const left = () => THINGS.filter((key) => kept.has(key)).length;

test('the same account keeps its wallet and its settings when its sign-in ends by itself, and over page loads', () => {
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

test('a sign-out takes the wallet at once, and leaves the settings for the same account', () => {
  signIn(ONE); settleAccount(); fill();
  signOut(); endWallet();
  const settings = ['user_settings', 'boostSenderName', 'boostPostToNostr', 'wallet_manually_disconnected'];
  assert.deepEqual(THINGS.filter((key) => kept.has(key)), settings, 'before anything asynchronous runs');
  assert.deepEqual(heard, [WALLET_ENDED_EVENT], 'the page lets go of the wallet in use');
  signIn(ONE); settleAccount();
  assert.deepEqual(THINGS.filter((key) => kept.has(key)), settings);
  signOut(); endWallet(); signIn(TWO); settleAccount();
  assert.equal(left(), 0, 'another account gets none of them');
});

test('after a sign-out in another tab a page pays nothing until it loads again; the tab that signed out goes on', () => {
  signIn(ONE); settleAccount();
  signOut(); endWallet();
  assert.equal(isStillOurAccount(), true, 'the tab itself: a wallet that is connected there later may pay');
  kept.set(LAST_SIGN_OUT_KEY, 'of another tab');
  assert.equal(isStillOurAccount(), false);
  settleAccount();
  assert.equal(isStillOurAccount(), true, 'after its page load');
  kept.clear();
  assert.equal(isStillOurAccount(), true, 'a storage that was emptied is no sign-out');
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
  try { settleAccount(); endWallet(); assert.equal(isStillOurAccount(), true); } finally { Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: undefined }); }
});

test('a person\'s sign-out ends the wallet, and a sign-in that the app ends does not', () => {
  const src = readFileSync(new URL('../../contexts/NostrContext.tsx', import.meta.url), 'utf8');
  assert.equal(src.split('endWallet()').length, 2, 'one call');
  assert.match(src, /const logout = useCallback\(\(\) => \{\s+endSignIn\(\);\s+endWallet\(\);\s+\}, \[endSignIn\]\);/);
  assert.equal(src.match(/\blogout\(\)/g), null, 'the app itself calls endSignIn()');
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

test('each text that sends a person to the log-out says that it disconnects the wallet', () => {
  const sends = /\b(log|sign)(ging|ing)? out(,|\.(?!\.)| and\b| then\b)/i;
  const found: string[] = [];
  for (const dir of ['app', 'components', 'contexts', 'hooks', 'lib']) {
    for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
      readFileSync(`${dir}/${name}`, 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*|\{?\/\*)/.test(line) || !sends.test(line)) return;
        found.push(`${dir}/${name}:${i + 1}`);
        assert.match(line, /LOG_OUT_COST|disconnects your wallet/, `${dir}/${name}:${i + 1}`);
      });
    }
  }
  assert.ok(found.length >= 9, `the scan finds the texts: ${found.join(', ')}`);
});

test('after a paid boost whose note failed, the box says not to send it again, and our own texts do not ask for it', () => {
  const source = readFileSync('components/Lightning/BoostButton.tsx', 'utf8');
  assert.match(source, /nostrStatus === 'failed' && nostrError && \([\s\S]{0,400}Do not send the boost again\.<\/div>\s*<div>\{nostrError\}/);
  const afterThePayment = source.slice(source.indexOf("setNostrStatus('connecting')"), source.lastIndexOf("setNostrStatus('failed')"));
  assert.ok(afterThePayment.length > 5_000, 'the part that posts the note is found');
  // `ensureSignerAvailable` answers with the texts of the second file.
  for (const text of [afterThePayment, readFileSync('lib/nostr/signer-reconnect.ts', 'utf8')]) {
    assert.doesNotMatch(text, /(Error\(|toast\.\w+\(|error: )[^\n]*try (the boost |it |that )?again/i);
  }
});
