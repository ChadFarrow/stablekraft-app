/**
 * The 2 sat StableKraft fee: one LNURL payment to the platform Lightning Address after a boost.
 * Chad, 2026-12-09 (Telegram 599): chapter AutoBoost sends it too, as the boost button does.
 *
 *   npx tsx --test lib/lightning/platform-fee.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendPlatformFee, trySendPlatformFee, type PlatformFeeDeps } from './platform-fee';
import { LIGHTNING_CONFIG } from './config';

function fakeDeps(over: Partial<PlatformFeeDeps> = {}) {
  const calls = { pay: [] as Array<[string, number, string | undefined]>, store: [] as Array<Record<string, any>>, send: [] as string[] };
  const deps: PlatformFeeDeps = {
    storeMetadata: async (metadata) => { calls.store.push(metadata); return { desc: 'boostbox-desc', url: 'https://boostbox.example/b/1' }; },
    payLightningAddress: async (address, sats, comment) => { calls.pay.push([address, sats, comment]); return { invoice: 'lnbc-fee' }; },
    sendPayment: async (invoice) => { calls.send.push(invoice); return { preimage: 'pre' }; },
    ...over,
  };
  return { deps, calls };
}

const base = {
  podcast: 'The Show', episode: 'Song', action: 'auto', app_name: 'StableKraft',
  value_msat: 50_000, value_msat_total: 50_000, sender_name: 'Chad', uuid: 'auto-ch-1',
  remote_feed_guid: 'feed-guid', remote_item_guid: 'item-guid',
};

test('pays the platform fee to the platform Lightning Address, once', async () => {
  const { deps, calls } = fakeDeps();
  await sendPlatformFee({ trackTitle: 'Song', helipadMetadata: base }, deps);
  assert.deepEqual(calls.pay.map(([a, s]) => [a, s]), [[LIGHTNING_CONFIG.platform.lightningAddress, LIGHTNING_CONFIG.platform.fee]]);
  assert.equal(LIGHTNING_CONFIG.platform.fee, 2);
  assert.deepEqual(calls.send, ['lnbc-fee']);
});

test('the fee metadata is its own boost record: fee amount, metaboost uuid, the boost it follows', async () => {
  const { deps, calls } = fakeDeps();
  await sendPlatformFee({ trackTitle: 'Song', helipadMetadata: base, boostboxUrls: ['https://boostbox.example/b/song'] }, deps);
  assert.equal(calls.store.length, LIGHTNING_CONFIG.features.boostbox ? 1 : 0);
  if (!LIGHTNING_CONFIG.features.boostbox) return;
  const m = calls.store[0];
  assert.equal(m.value_msat, 2000);
  assert.equal(m.value_msat_total, 2000);
  assert.match(m.uuid, /^metaboost-/);
  assert.equal(m.message, 'Metaboost for Song - Platform fee');
  assert.equal(m.boost_link, 'https://boostbox.example/b/song');
  assert.equal(m.action, 'auto');
  assert.equal(m.remote_item_guid, 'item-guid');
  assert.equal(calls.pay[0][2], 'boostbox-desc');
  assert.equal(base.value_msat, 50_000, 'the caller\'s metadata is not changed');
  assert.equal(base.uuid, 'auto-ch-1');
});

test('with no BoostBox record the LNURL comment is the plain message', async () => {
  const { deps, calls } = fakeDeps({ storeMetadata: async () => null });
  await sendPlatformFee({ trackTitle: 'Song', helipadMetadata: base }, deps);
  assert.equal(calls.pay[0][2], 'Metaboost for Song - Platform fee');
});

test('a wallet that answers { error } fails the fee, and the fee is not sent again', async () => {
  // sendPayment RESOLVES with { error }; it does not throw. A retry from out here would pay a
  // fresh invoice, twice over when the first one settled but reported failure.
  const { deps, calls } = fakeDeps({ sendPayment: async (invoice) => { calls.send.push(invoice); return { error: 'insufficient balance' }; } });
  await assert.rejects(sendPlatformFee({ trackTitle: 'Song', helipadMetadata: base }, deps), /insufficient balance/);
  assert.equal(calls.send.length, 1);
});

test('an LNURL error fails the fee and pays nothing', async () => {
  const { deps, calls } = fakeDeps({ payLightningAddress: async () => { throw new Error('LNURL down'); } });
  await assert.rejects(sendPlatformFee({ trackTitle: 'Song', helipadMetadata: base }, deps), /LNURL down/);
  assert.equal(calls.send.length, 0);
});

test('trySendPlatformFee reports sent, or failed with a reason, and never throws', async () => {
  assert.deepEqual(await trySendPlatformFee({ trackTitle: 'Song', helipadMetadata: base }, fakeDeps().deps), { feeStatus: 'sent' });
  const wallet = fakeDeps({ sendPayment: async () => ({ error: 'insufficient balance' }) });
  assert.deepEqual(await trySendPlatformFee({ trackTitle: 'Song', helipadMetadata: base }, wallet.deps), { feeStatus: 'failed', feeError: 'insufficient balance' });
  // Review of #338: an error with an empty message was reported as sent.
  for (const thrown of [new Error(''), '', undefined, null]) {
    const deps = fakeDeps({ payLightningAddress: async () => { throw thrown; } }).deps;
    const out = await trySendPlatformFee({ trackTitle: 'Song', helipadMetadata: base }, deps);
    assert.equal(out.feeStatus, 'failed', `thrown ${String(thrown)}`);
    assert.ok(out.feeError && out.feeError.length > 0, `thrown ${String(thrown)} needs a reason`);
  }
});

// ── Chapter AutoBoost sends it after a paid boost, and reports how it went ──────────────────

const audio = readFileSync(join(__dirname, '..', '..', 'contexts/AudioContext.tsx'), 'utf8');
const chapter = audio.slice(audio.indexOf('const triggerChapterAutoBoost = useCallback('), audio.indexOf('const triggerChapterAutoBoostRef'));

test('chapter AutoBoost sends the fee only after a paid boost, and reports feeStatus', () => {
  assert.ok(chapter.length > 0, 'triggerChapterAutoBoost not found');
  const paid = chapter.indexOf('if (multiResult.success || multiResult.isPartialSuccess)');
  const unpaid = chapter.indexOf('} else {', paid);
  const fee = chapter.indexOf('trySendPlatformFee(');
  assert.ok(paid >= 0 && fee > paid && fee < unpaid, 'trySendPlatformFee must run inside the paid branch, and nowhere else');
  assert.equal(chapter.split(/sendPlatformFee\(/i).length - 1, 1, 'one fee per boost');
  assert.match(chapter.slice(paid, unpaid), /feeStatus/, 'the success report must carry feeStatus');
});

test('the track-end AutoBoost sends no fee (Chad, 2026-12-09: "No")', () => {
  const trackEnd = audio.slice(audio.indexOf('const triggerAutoBoost = useCallback('), audio.indexOf('const triggerChapterAutoBoost = useCallback('));
  assert.ok(trackEnd.length > 0, 'triggerAutoBoost not found');
  assert.doesNotMatch(trackEnd, /sendPlatformFee/i);
  const hook = readFileSync(join(__dirname, '..', '..', 'hooks/useAutoBoost.ts'), 'utf8');
  assert.doesNotMatch(hook, /sendPlatformFee/i);
});
