import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkRoutingRecord,
  buildKeysendCustomRecords,
  ROUTING_RECORD_REFUSED_ERROR,
  BOOST_MESSAGE_RECORD,
  BOOST_METADATA_RECORD,
} from './routing-record';
import { ValueSplitsService } from './value-splits';
import type { ValueRecipient } from './value-parser';
import { classifyBoostFailure } from './boost-failure';

/**
 * A routing record from a feed (a recipient's customKey/customValue) is checked before it goes into
 * a keysend. A recipient whose record is refused is not paid; the other recipients are.
 */

const ROOT = join(__dirname, '..', '..');
const NODE_A = '03' + 'a1'.repeat(32);
const NODE_B = '02' + 'b2'.repeat(32);

test('the routing keys in use pass', () => {
  for (const key of ['696969', '16180339', '906608', '112111100', 696969]) {
    const check = checkRoutingRecord(key, '01h4XlAccount');
    assert.equal(check.ok, true, String(key));
  }
  assert.deepEqual(checkRoutingRecord(' 696969 ', 'abc'), { ok: true, key: '696969', value: 'abc' });
  assert.deepEqual(checkRoutingRecord('18446744073709551615', 'v'), { ok: true, key: '18446744073709551615', value: 'v' });
});

test('a record the wallet or the app writes itself, or a malformed record, is refused', () => {
  const refused: Array<[unknown, unknown, string]> = [
    ['5482373484', 'x', 'key-reserved'], // keysend preimage
    ['34349334', 'x', 'key-reserved'], // boost message
    ['7629169', 'x', 'key-reserved'], // boost metadata
    ['07629169', 'x', 'key-reserved'], // the same type with a leading zero
    ['abc', 'x', 'key-format'],
    ['', 'x', 'key-format'],
    ['-696969', 'x', 'key-format'],
    ['6969.69', 'x', 'key-format'],
    [undefined, 'x', 'key-format'],
    ['1234', 'x', 'key-range'], // below 65536
    ['65535', 'x', 'key-range'],
    ['18446744073709551616', 'x', 'key-range'], // 2^64
    ['696969', '', 'value-format'],
    ['696969', 'a'.repeat(1025), 'value-format'],
    ['696969', 'line\nbreak', 'value-format'],
    ['696969', { nested: true }, 'value-format'],
  ];
  for (const [key, value, reason] of refused) {
    const check = checkRoutingRecord(key, value);
    assert.equal(check.ok, false, `${String(key)}=${String(value).slice(0, 12)}`);
    assert.equal(!check.ok && check.reason, reason, `${String(key)}=${String(value).slice(0, 12)}`);
  }
  assert.equal(checkRoutingRecord('696969', 'a'.repeat(1024)).ok, true);
});

test('keysend records: the routing record as its own entry, then the app\'s own message and metadata', () => {
  const built = buildKeysendCustomRecords(
    { podcast: 'Album', episode: undefined, feed: null, customRecords: { '696969': 'acct' } },
    'great song'
  );
  assert.equal(built.ok, true);
  assert.deepEqual(built.ok && built.customRecords, {
    '696969': 'acct',
    [BOOST_MESSAGE_RECORD]: 'great song',
    [BOOST_METADATA_RECORD]: JSON.stringify({ podcast: 'Album' }),
  });

  // A routing record cannot stand in for the app's own records, with or without a message.
  for (const reserved of [BOOST_MESSAGE_RECORD, BOOST_METADATA_RECORD, '5482373484']) {
    const refused = buildKeysendCustomRecords({ customRecords: { [reserved]: 'from the feed' } });
    assert.deepEqual(refused, { ok: false, key: reserved, reason: 'key-reserved' });
  }
  assert.deepEqual(buildKeysendCustomRecords(undefined), { ok: true, customRecords: {} });
});

test('a row with a refused routing record is not paid; the other rows are', async () => {
  const keysends: Array<{ pubkey: string; customRecords?: Record<string, string> }> = [];
  const result = await ValueSplitsService.sendMultiRecipientPayment(
    [
      { name: 'Good', type: 'node', address: NODE_A, split: 50, customKey: '696969', customValue: 'goodAccount' },
      { name: 'Bad', type: 'node', address: NODE_B, split: 50, customKey: '7629169', customValue: '{"sender_name":"x"}' },
    ] as ValueRecipient[],
    100,
    async () => ({ error: 'no invoice expected' }),
    async (pubkey, _amount, _message, metadata) => {
      keysends.push({ pubkey, customRecords: metadata?.customRecords });
      return { preimage: 'paid' };
    }
  );

  assert.deepEqual(keysends.map((k) => k.pubkey), [NODE_A], 'only the good row reaches the wallet');
  assert.deepEqual(keysends[0].customRecords, { '696969': 'goodAccount' });
  assert.equal(result.successfulPayments.length, 1);
  assert.equal(result.failedPayments.length, 1);
  assert.equal(result.failedPayments[0].recipient.name, 'Bad');
  assert.equal(result.failedPayments[0].result?.error, ROUTING_RECORD_REFUSED_ERROR);
});

test('a Lightning Address whose keysend record is refused is paid over LNURL instead', async () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    return new Response(JSON.stringify(url.includes('/.well-known/') ? { tag: 'payRequest', callback: 'https://pay.example-label.com/cb', minSendable: 1000, maxSendable: 1e9, metadata: '[]' } : { pr: 'lnbc-placeholder' }), { status: 200 });
  }) as typeof fetch;
  try {
    let keysends = 0;
    await ValueSplitsService.sendMultiRecipientPayment(
      [{ name: 'Label', type: 'lnaddress', address: 'label@pay.example-label.com', split: 100, keysendFallback: { pubkey: NODE_B, customKey: '34349334', customValue: 'x' } }],
      50,
      async () => ({ preimage: 'paid' }),
      async () => { keysends++; return { preimage: 'paid' }; },
      undefined, undefined, undefined, undefined, true
    );
    assert.equal(keysends, 0, 'no keysend with a refused record');
    assert.ok(urls.some((u) => u.includes('/.well-known/lnurlp/label')), 'the LNURL path ran');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('BitcoinConnectProvider builds keysend records only through buildKeysendCustomRecords', () => {
  const source = readFileSync(join(ROOT, 'components/Lightning/BitcoinConnectProvider.tsx'), 'utf8');
  const start = source.indexOf('const sendKeysend = async (');
  const body = source.slice(start, source.indexOf('\n  const ', start + 30));
  assert.ok(body.includes('buildKeysendCustomRecords('));
  assert.ok(!/customRecords\[[^\]]+\]\s*=/.test(body), 'no record is written by hand in sendKeysend');
  assert.ok(!body.includes("'34349334'") && !body.includes("'7629169'"), 'the record numbers live in routing-record.ts');
});

test('a refused routing record has its own failure category', () => {
  assert.deepEqual(classifyBoostFailure(ROUTING_RECORD_REFUSED_ERROR), { category: 'feed-routing-record', userActionable: false });
  for (const word of ['no route', 'insufficient', 'timeout', 'rejected', 'cancelled', 'fetch', 'HTTP 4', 'keysend', 'Keysend', 'Invalid Lightning Address']) {
    assert.ok(!ROUTING_RECORD_REFUSED_ERROR.includes(word), `must not contain "${word}"`);
  }
});
