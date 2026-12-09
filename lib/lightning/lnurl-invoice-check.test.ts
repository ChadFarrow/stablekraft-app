import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { bech32 } from 'bech32';
import { NextRequest } from 'next/server';
import { LNURLService, INVOICE_AMOUNT_MISMATCH_ERROR, type LNURLPayParams } from './lnurl';
import { ValueSplitsService } from './value-splits';
import { classifyBoostFailure } from './boost-failure';

/**
 * An LNURL-pay invoice is paid only when it asks for exactly the amount that was requested.
 *
 * LUD-06: the wallet checks the invoice amount against the amount it asked for. Every LNURL path
 * gets its invoice from LNURLService.requestInvoice (the browser path through
 * /api/lightning/lnurl/invoice, the server path direct), so that is where the check sits, and both
 * paths are tested here. `fetch` is stubbed in every test: nothing leaves the process.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { window?: unknown }).window;
});
after(() => {
  globalThis.fetch = realFetch;
});

/** A bech32 invoice for `msat`, or with no amount. Its checksum is real; its data part is filler. */
function invoiceFor(msat: number | null, network = 'bc'): string {
  let prefix = `ln${network}`;
  if (msat !== null) {
    // msat -> the shortest exact form: whole sats as n (1 sat = 10n), else p (1 msat = 10p).
    prefix += msat % 1000 === 0 ? `${(msat / 1000) * 10}n` : `${msat * 10}p`;
  }
  const words = Array.from({ length: 300 }, (_, i) => (i * 11) % 32);
  return bech32.encode(prefix, words, 2000);
}

const PARAMS: LNURLPayParams = {
  callback: 'https://pay.example-artist.com/lnurlp/callback',
  minSendable: 1000,
  maxSendable: 100_000_000,
  metadata: '[["text/plain","artist"]]',
  tag: 'payRequest',
};

/** Answer every fetch with this JSON; record the URLs asked for. */
function stubFetch(answer: (url: string) => unknown) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    return new Response(JSON.stringify(answer(url)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return urls;
}

for (const path of ['server', 'browser'] as const) {
  const setPath = () => {
    if (path === 'browser') (globalThis as { window?: unknown }).window = {};
  };

  test(`${path} path: an invoice for exactly the requested amount is returned`, async () => {
    setPath();
    const pr = invoiceFor(21_000);
    stubFetch(() => ({ pr, routes: [] }));
    const response = await LNURLService.requestInvoice(PARAMS, 21_000);
    assert.equal(response.pr, pr);
  });

  test(`${path} path: an invoice that does not match the requested amount is refused`, async () => {
    const wrong: Array<[string, string]> = [
      ['1 msat more', invoiceFor(21_001)],
      ['1 msat less', invoiceFor(20_999)],
      ['double', invoiceFor(42_000)],
      ['a thousand times', invoiceFor(21_000_000)],
      ['no amount', invoiceFor(null)],
      ['testnet', invoiceFor(21_000, 'tb')],
      ['not an invoice', 'lnbc-not-an-invoice'],
    ];
    for (const [label, pr] of wrong) {
      setPath();
      stubFetch(() => ({ pr, routes: [] }));
      await assert.rejects(
        LNURLService.requestInvoice(PARAMS, 21_000),
        (error: Error) => error.message === INVOICE_AMOUNT_MISMATCH_ERROR,
        `${path} path should refuse: ${label}`
      );
    }
  });

  test(`${path} path: an answer with no invoice at all is refused`, async () => {
    setPath();
    stubFetch(() => ({ routes: [] }));
    await assert.rejects(LNURLService.requestInvoice(PARAMS, 21_000));
  });
}

test('value splits: a Lightning Address that answers with a wrong invoice is never paid', async () => {
  const requested: number[] = [];
  stubFetch((url) => {
    if (url.includes('/.well-known/lnurlp/')) return PARAMS;
    const amount = Number(new URL(url).searchParams.get('amount'));
    requested.push(amount);
    return { pr: invoiceFor(amount * 1000), routes: [] }; // 1000 times what was asked
  });

  const paid: string[] = [];
  const result = await ValueSplitsService.sendMultiRecipientPayment(
    [{ name: 'Artist', type: 'lnaddress', address: 'artist@pay.example-artist.com', split: 100 }],
    21,
    async (invoice) => {
      paid.push(invoice);
      return { preimage: 'paid' };
    },
    async () => ({ error: 'keysend must not be called' })
  );

  assert.deepEqual(requested, [21_000], 'the callback was asked for 21 sats');
  assert.equal(paid.length, 0, 'sendPayment must never see the invoice');
  assert.equal(result.success, false);
  assert.equal(result.failedPayments.length, 1);
  assert.equal(result.failedPayments[0].result?.error, INVOICE_AMOUNT_MISMATCH_ERROR);
});

test('value splits: a Lightning Address that answers with the right invoice is paid once', async () => {
  stubFetch((url) => {
    if (url.includes('/.well-known/lnurlp/')) return PARAMS;
    const amount = Number(new URL(url).searchParams.get('amount'));
    return { pr: invoiceFor(amount), routes: [] };
  });

  const paid: string[] = [];
  const result = await ValueSplitsService.sendMultiRecipientPayment(
    [{ name: 'Artist', type: 'lnaddress', address: 'artist@pay.example-artist.com', split: 100 }],
    21,
    async (invoice) => {
      paid.push(invoice);
      return { preimage: 'paid' };
    },
    async () => ({ error: 'keysend must not be called' })
  );

  assert.deepEqual(paid, [invoiceFor(21_000)]);
  assert.equal(result.success, true);
});

test('the invoice proxy refuses an invoice that does not match the requested amount', async () => {
  const { POST } = await import('../../app/api/lightning/lnurl/invoice/route');
  const ask = (amount: number) =>
    POST(
      new NextRequest('http://localhost/api/lightning/lnurl/invoice', {
        method: 'POST',
        body: JSON.stringify({ callback: PARAMS.callback, amount }),
      })
    );

  stubFetch(() => ({ pr: invoiceFor(42_000), routes: [] }));
  const refused = await ask(21_000);
  assert.equal(refused.status, 502);
  assert.equal((await refused.json()).error, INVOICE_AMOUNT_MISMATCH_ERROR);

  const pr = invoiceFor(21_000);
  stubFetch(() => ({ pr, routes: [] }));
  const ok = await ask(21_000);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).pr, pr);
});

test('the refusal text passes the error remaps unchanged and has its own failure category', () => {
  // value-splits.ts rewrites an error that names a timeout, a route, a fetch, an HTTP status and
  // more; the refusal must reach the boost report as written.
  for (const word of ['no route', 'unreachable', 'insufficient', 'timeout', 'experiencing issues', 'rejected', 'cancelled', 'NetworkError', 'fetch', 'HTTP 4', 'HTTP 5', 'Invalid Lightning Address', 'keysend']) {
    assert.ok(!INVOICE_AMOUNT_MISMATCH_ERROR.includes(word), `must not contain "${word}"`);
  }
  for (const text of [INVOICE_AMOUNT_MISMATCH_ERROR, `Lightning Address payment failed: ${INVOICE_AMOUNT_MISMATCH_ERROR}`]) {
    assert.deepEqual(classifyBoostFailure(text), { category: 'invoice-mismatch', userActionable: false });
  }
});
