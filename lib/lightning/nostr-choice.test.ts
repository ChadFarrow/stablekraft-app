/**
 * The field `nostr` of a boost's payment record: what the person chose in the Boost window, so that a
 * receiver can respect it. `true` = post, `false` = do not post, absent = the app showed no choice.
 *
 * Here: the field reaches every payment of a boost unchanged, on each route that a row can take. What
 * the window puts in it is a matter of the page: `npm run e2e:library-boost`, lane `nostr`.
 * `fetch` is stubbed in every test: nothing leaves the process.
 *
 *   npm run test:one -- lib/lightning/nostr-choice.test.ts
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bech32 } from 'bech32';
import { buildKeysendCustomRecords, BOOST_METADATA_RECORD } from './routing-record';
import { ValueSplitsService } from './value-splits';
import type { ValueRecipient } from './value-parser';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { window?: unknown }).window;
});

const invoiceFor = (msat: number) =>
  bech32.encode(`lnbc${(msat / 1000) * 10}n`, Array.from({ length: 300 }, (_, i) => (i * 11) % 32), 2000);
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const node = (byte: string) => `02${byte.repeat(32)}`;

// One row for each way to pay: a node, a shared node with a routing record, an address that takes a
// keysend, an address whose keysend fails (then LNURL), an address with LNURL only, and a Fountain row.
const NO_ROUTE = node('dd');
const ROWS: ValueRecipient[] = [
  { name: 'node', type: 'node', address: node('aa'), split: 10 },
  { name: 'shared', type: 'node', address: node('bb'), split: 10, customKey: '696969', customValue: 'acct' },
  { name: 'keysend', type: 'lnaddress', address: 'keysend@pay.example.com', split: 10, keysendFallback: { pubkey: node('cc') } },
  { name: 'retried', type: 'lnaddress', address: 'retried@pay.example.com', split: 10, keysendFallback: { pubkey: NO_ROUTE } },
  { name: 'lnurl', type: 'lnaddress', address: 'lnurl@pay.example.com', split: 10 },
  { name: 'someone@fountain.fm', type: 'node', address: node('ee'), split: 10, customKey: '906608', customValue: 'acct' },
];
const RECORD = { app_name: 'StableKraft.app', sender_name: 'Probe', message: 'hi', remote_item_guid: 'item-1', value_msat: 600_000, value_msat_total: 600_000 };

/** Pays every row with that record, and returns the JSON that each payment carried. */
async function pay(choice: { nostr?: boolean }) {
  (globalThis as { window?: unknown }).window = {};
  const carried: Array<{ by: string; record: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url === '/api/lightning/boostbox') {
      carried.push({ by: `boostbox ${body.recipient_name}`, record: body });
      return json({ id: '1', desc: 'rss::payment::boost https://boostbox.invalid/boost/1', url: 'https://boostbox.invalid/boost/1' });
    }
    if (url === '/api/lightning/lnurl/resolve') {
      return json({ callback: 'https://pay.example.com/cb', minSendable: 1000, maxSendable: 1e9, metadata: '[]', tag: 'payRequest', commentAllowed: 500 });
    }
    if (url === '/api/lightning/lnurl/invoice') return json({ pr: invoiceFor(Number(body.amount)), routes: [] });
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const result = await ValueSplitsService.sendMultiRecipientPayment(
    ROWS,
    600,
    async () => ({ preimage: 'aa' }),
    async (pubkey, _amount, message, metadata) => {
      const built = buildKeysendCustomRecords(metadata, message); // as BitcoinConnectProvider does
      assert.ok(built.ok);
      carried.push({ by: `keysend ${pubkey.slice(2, 4)}`, record: JSON.parse(built.customRecords[BOOST_METADATA_RECORD]) });
      return pubkey === NO_ROUTE ? { error: 'Cannot find payment route to recipient' } : { preimage: 'bb' };
    },
    'hi',
    { ...RECORD, ...choice },
    undefined,
    'alby',
    true
  );
  assert.equal(result.failedPayments.length, 0, 'every row is paid');
  return carried;
}

const PAYMENTS = ['keysend aa', 'keysend bb', 'keysend cc', 'keysend dd', 'boostbox retried', 'boostbox lnurl', 'boostbox someone@fountain.fm'];

for (const nostr of [true, false]) {
  test(`the choice ${nostr} goes with every payment, also with the second way to pay a row`, async () => {
    const carried = await pay({ nostr });
    assert.deepEqual(carried.map((c) => c.by), PAYMENTS);
    for (const { by, record } of carried) assert.strictEqual(record.nostr, nostr, by);
  });
}

test('no choice on the screen: no payment has the field, and never as null', async () => {
  const carried = await pay({});
  assert.deepEqual(carried.map((c) => c.by), PAYMENTS);
  for (const { by, record } of carried) assert.equal('nostr' in record, false, by);
});

test('the choice changes nothing else in the record, and adds at most 14 bytes', async () => {
  const [without, withFalse, withTrue] = [await pay({}), await pay({ nostr: false }), await pay({ nostr: true })];
  const bytes = (record: unknown) => Buffer.byteLength(JSON.stringify(record));
  for (const [i, { by, record }] of without.entries()) {
    for (const [chosen, more] of [[withFalse, 14], [withTrue, 13]] as const) {
      const { nostr: _nostr, ...rest } = chosen[i].record;
      assert.deepEqual({ ...rest, timestamp: 0 }, { ...record, timestamp: 0 }, by);
      assert.equal(bytes({ ...chosen[i].record, timestamp: 0 }) - bytes({ ...record, timestamp: 0 }), more, by);
    }
  }
});

test('the box, the record and the note read one value, and no code writes a fixed true', () => {
  const read = (file: string) => readFileSync(join(__dirname, '..', '..', file), 'utf8');
  const button = read('components/Lightning/BoostButton.tsx');
  assert.match(button, /checked=\{nostrChoice\}/, 'the box');
  assert.match(button, /metadata\.nostr = nostrChoice;/, 'the record');
  assert.match(button, /if \(nostrChoice && nostrUser\) \{/, 'the note');
  assert.equal(button.match(/fetch\('\/api\/nostr\//g)?.length, 1, 'the note is the one request to Nostr');
  for (const file of ['components/Lightning/BoostButton.tsx', 'contexts/AudioContext.tsx', 'hooks/useAutoBoost.ts', 'lib/lightning/boostbox.ts', 'lib/lightning/value-splits.ts']) {
    assert.doesNotMatch(read(file), /\bnostr\s*[:=]\s*true\b/, file);
  }
});
