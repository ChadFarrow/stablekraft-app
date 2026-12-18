import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { bech32 } from 'bech32';
import { LNURLService, type LNURLPayParams } from './lnurl';
import { ValueSplitsService } from './value-splits';

/**
 * The comment of an LNURL payment follows the payee's `commentAllowed` (LUD-12): no comment at all
 * when it is missing or not a positive number, and never a BoostBox link cut in the middle.
 *
 * Every LNURL payment gets its invoice from LNURLService.requestInvoice, so the rule is tested
 * there, on both of its paths. `fetch` is stubbed in every test: nothing leaves the process.
 *
 *   npx tsx --test lib/lightning/lnurl-comment.test.ts
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { window?: unknown }).window;
});

/** A bech32 invoice for whole sats. Its checksum is real; its data part is filler. */
const invoiceFor = (msat: number) =>
  bech32.encode(`lnbc${(msat / 1000) * 10}n`, Array.from({ length: 300 }, (_, i) => (i * 11) % 32), 2000);

const MESSAGE = 'Great song, thank you!';
const LINK = 'rss::payment::boost https://tardbox.com/boost/01K9R9E2JNE1CR0ME6CFM45T8E';
/** What BoostBox returns as `desc`: the link first, then the message. */
const DESC = `${LINK} ${MESSAGE}`;

const payRequest = (commentAllowed: unknown, callback = 'https://pay.example-artist.com/cb'): LNURLPayParams =>
  ({
    callback,
    minSendable: 1000,
    maxSendable: 100_000_000,
    metadata: '[["text/plain","artist"]]',
    tag: 'payRequest',
    ...(commentAllowed === undefined ? {} : { commentAllowed }),
  }) as LNURLPayParams;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The callback request of one fetch, from the browser path (the proxy's JSON body) or the server path (the URL). */
function callbackRequest(url: string, init?: RequestInit) {
  if (url === '/api/lightning/lnurl/invoice') {
    const body = JSON.parse(String(init?.body));
    return { callback: body.callback as string, amount: Number(body.amount), hasComment: 'comment' in body, comment: body.comment };
  }
  const { origin, pathname, searchParams } = new URL(url);
  return {
    callback: origin + pathname,
    amount: Number(searchParams.get('amount')),
    hasComment: searchParams.has('comment'),
    comment: searchParams.get('comment') ?? undefined,
  };
}

const CASES: Array<[label: string, commentAllowed: unknown, comment: string | undefined, sent: string | undefined]> = [
  ['commentAllowed missing: no comment', undefined, DESC, undefined],
  ['commentAllowed 0: no comment', 0, DESC, undefined],
  ['commentAllowed negative: no comment', -1, DESC, undefined],
  ['commentAllowed null: no comment', null, DESC, undefined],
  ['commentAllowed not a number: no comment', 'yes', DESC, undefined],
  ['commentAllowed below 1: no comment', 0.5, DESC, undefined],
  ['large enough: the whole text', 500, DESC, DESC],
  ['exactly the length of the text: the whole text', DESC.length, DESC, DESC],
  ['smaller than the text: the link whole, the message cut', LINK.length + 6, DESC, `${LINK} Great`],
  ['exactly the length of the link: the link alone', LINK.length, DESC, LINK],
  ['one less than the link: the message without the link', LINK.length - 1, DESC, MESSAGE],
  ['smaller than the link and the message: the message cut', 10, DESC, 'Great song'],
  ['smaller than the link, with no message: no comment', 32, LINK, undefined],
  ['a message with no link is cut as before', 10, MESSAGE, 'Great song'],
  ['no comment to send', 500, undefined, undefined],
];

for (const path of ['server', 'browser'] as const) {
  for (const [label, commentAllowed, comment, sent] of CASES) {
    test(`${path} path: ${label}`, async () => {
      if (path === 'browser') (globalThis as { window?: unknown }).window = {};
      const requests: ReturnType<typeof callbackRequest>[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = callbackRequest(String(input), init);
        requests.push(request);
        return json({ pr: invoiceFor(request.amount), routes: [] });
      }) as typeof fetch;

      const response = await LNURLService.requestInvoice(payRequest(commentAllowed), 21_000, comment);

      assert.equal(requests.length, 1);
      assert.equal(requests[0].comment, sent);
      assert.equal(requests[0].hasComment, sent !== undefined, 'an unsent comment leaves no empty field');
      assert.equal(requests[0].amount, 21_000, 'the amount does not depend on the comment');
      assert.equal(response.pr, invoiceFor(21_000));
    });
  }
}

test('value splits: a row that takes no comment is paid, and the other row keeps its comment', async () => {
  // The split of a Wavlake feed: the artist 90, wavlake@wavlake.com 10 with no commentAllowed. The
  // fee row comes first here, so a failure in it would show on the row after it. Its server refuses
  // a request that carries a comment, as LUD-12 allows.
  (globalThis as { window?: unknown }).window = {};
  const requests: ReturnType<typeof callbackRequest>[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/lightning/boostbox') return json({ id: '1', desc: DESC, url: LINK.split(' ')[1] });
    if (url === '/api/lightning/lnurl/resolve') {
      const { address } = JSON.parse(String(init?.body));
      return json(payRequest(address.startsWith('fee@') ? undefined : 500, `https://pay.example.com/${address}`));
    }
    const request = callbackRequest(url, init);
    requests.push(request);
    if (request.callback.includes('/fee@') && request.hasComment) {
      return json({ error: 'LNURL-pay destination does not support comments' }, 400);
    }
    return json({ pr: invoiceFor(request.amount), routes: [] });
  }) as typeof fetch;

  const paid: string[] = [];
  const result = await ValueSplitsService.sendMultiRecipientPayment(
    [
      { name: 'Wavlake', type: 'lnaddress', address: 'fee@pay.example.com', split: 10 },
      { name: 'Artist', type: 'lnaddress', address: 'artist@pay.example.com', split: 90 },
    ],
    100,
    async (invoice) => {
      paid.push(invoice);
      return { preimage: 'paid' };
    },
    async () => ({ error: 'keysend must not be called' }),
    MESSAGE,
    { message: MESSAGE, value_msat: 100_000 }
  );

  assert.deepEqual(
    requests.map(({ callback, amount, comment }) => ({ callback, amount, comment })),
    [
      { callback: 'https://pay.example.com/fee@pay.example.com', amount: 10_000, comment: undefined },
      { callback: 'https://pay.example.com/artist@pay.example.com', amount: 90_000, comment: DESC },
    ]
  );
  assert.deepEqual(paid, [invoiceFor(10_000), invoiceFor(90_000)], 'two payments, one for each row');
  assert.equal(result.success, true);
  assert.deepEqual(result.failedPayments, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.boostboxUrls?.length, 2, 'the BoostBox record of each row is kept');
});
