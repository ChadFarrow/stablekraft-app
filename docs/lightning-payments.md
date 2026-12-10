# Lightning payments: what is checked before the wallet pays

Read before you edit `lib/lightning/lnurl.ts` (`requestInvoice`), `lib/lightning/bolt11-amount.ts`,
`/api/lightning/lnurl/invoice`, or any code that pays an invoice it got from a recipient's server.

- **An LNURL-pay invoice is paid only when it is for exactly the amount asked for** (2026-12-09). LUD-06 makes the
  wallet check the invoice amount against the amount it requested. `requestInvoice` does that check on both of its
  paths (the browser path through the proxy, the server path direct) and throws `INVOICE_AMOUNT_MISMATCH_ERROR` for
  an invoice with another amount, with no amount, or for another network; the proxy refuses the same invoice with a
  502. Value splits, the single-recipient boost and the 2 sat fee all get their invoice from `requestInvoice`, so a
  new caller must too: never pay a `pr` that did not come through it. The amount is read from the invoice prefix
  after a full bech32 decode, in BigInt msat (`lnbc1p…` has no amount, `lnbcrt…` is regtest). The refusal has its
  own failure category, `invoice-mismatch`, so `/admin` diagnostics show which servers answer that way. Pinned by
  `lib/lightning/lnurl-invoice-check.test.ts` and `lib/lightning/bolt11-amount.test.ts`.
