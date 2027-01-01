// Run: npm run test:one -- lib/lightning/keysend-support.test.ts
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { advertisesKeysend } from './keysend-support';
import { walletRelay } from '../../scripts/e2e-standin-wallet.mjs';

/**
 * Which wallet is asked for a keysend. The wallet lists NIP-47 names (`pay_keysend`), and the wallet library
 * renames them before the app sees them, so a list of names in this file would prove nothing. The library's
 * own code talks here to a stand-in wallet on loopback: the copy that bitcoin-connect loads in the app.
 */
const { NostrWebLNProvider } = createRequire(require.resolve('@getalby/bitcoin-connect'))('@getalby/sdk/webln');

let relay: Awaited<ReturnType<typeof walletRelay>>;
before(async () => { relay = await walletRelay(); });
after(() => relay.close());

const BASE = ['get_info', 'get_balance', 'make_invoice', 'pay_invoice', 'lookup_invoice', 'list_transactions'];

/** Connect to a wallet that offers these methods, and ask the library what it can do. */
async function connect(t: test.TestContext, ...methods: string[]) {
  t.mock.method(console, 'error', () => {}); // the library prints each refusal
  const wallet = relay.wallet(...methods);
  const provider = new NostrWebLNProvider({ nostrWalletConnectUrl: wallet.link });
  t.after(() => provider.close());
  await provider.enable();
  const info = await provider.getInfo();
  return { wallet, provider, methods: info.methods.map(String) as string[] };
}
const NODE = '02' + 'ab'.repeat(32);
const keysend = { destination: NODE, amount: 21, customRecords: { '696969': 'acct', '7629169': '{"action":"boost"}' } };

test('a wallet that lists pay_keysend is asked for a keysend, and gets the node, the amount and the records', async (t) => {
  const { wallet, provider, methods } = await connect(t, ...BASE, 'pay_keysend');
  assert.equal(advertisesKeysend(methods), true, `the library gives: ${methods.join(', ')}`);
  await provider.keysend(keysend);
  assert.deepEqual(wallet.asked, [{ to: NODE, sats: 21, records: { 696969: 'acct' }, says: { action: 'boost' } }]);
});

test('a wallet that lists no keysend is not', async (t) => {
  const { wallet, methods } = await connect(t, ...BASE);
  assert.ok(methods.includes('sendPayment'), methods.join(', '));
  assert.equal(advertisesKeysend(methods), false, `the library gives: ${methods.join(', ')}`);
  assert.deepEqual(wallet.asked, []);
});

test('multi_pay_keysend alone is not enough: keysend() of the library asks for pay_keysend', async (t) => {
  const { wallet, provider, methods } = await connect(t, ...BASE, 'multi_pay_keysend');
  assert.ok(methods.includes('multiKeysend'), methods.join(', '));
  await assert.rejects(provider.keysend(keysend), /pay_keysend is not offered/);
  assert.deepEqual([wallet.heard.at(-1), wallet.asked], ['pay_keysend', []]);
  assert.equal(advertisesKeysend(methods), false);
});

test('a wallet that does not answer get_info, and a name that the library does not know, say nothing about keysend', async (t) => {
  assert.equal(advertisesKeysend((await connect(t, 'pay_invoice', 'pay_keysend')).methods), false);
  assert.equal(advertisesKeysend((await connect(t, ...BASE, 'a_new_method')).methods), false);
});

test('a browser extension lists keysend under its own name', () => {
  assert.equal(advertisesKeysend(['getInfo', 'keysend', 'sendPayment']), true);
  assert.equal(advertisesKeysend(['getInfo', 'sendPayment']), false);
  assert.equal(advertisesKeysend([]), false);
});
