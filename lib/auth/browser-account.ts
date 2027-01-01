/**
 * Whose wallet and boost settings this browser holds: those of the account that signed in here last.
 *
 * Another account starts with no wallet connected and with the default settings (Chad, 2026-12-31). The same account
 * finds everything as it was, and a sign-out alone changes nothing. Every sign-in loads the page again, so the change is
 * made in one place, at the start of a page load (NostrContext.tsx), before anything reads a wallet or a setting.
 *
 * A wallet that was connected before anybody signed in goes to the first account that does. One that is connected after
 * a sign-out counts as the last account's. Other tabs load again too, and until then they pay nothing.
 *
 * Tests: lib/auth/browser-account.test.ts, and the lanes wallet, tabs, frozen, first, older, remote and nip05 of `npm run e2e:sign-out`.
 */
import { forgetWallet, LEGACY_BC_CONFIG_KEY, WALLET_META_KEY } from '../lightning/wallet-store';
import { normalizePubkey } from '../nostr/normalize';

export const LAST_ACCOUNT_KEY = 'sk_last_account';

/** What goes with the account. A new boost setting or wallet flag belongs in here too. */
const OF_THE_ACCOUNT = [
  'user_settings', 'boostSenderName', 'boostPostToNostr',
  WALLET_META_KEY, LEGACY_BC_CONFIG_KEY, 'wallet_manually_disconnected', 'wallet_restore_after_login', 'coinos_username',
];

/** The answer of a payment that a tab did not start, because the browser is another account's by now. */
export const ACCOUNT_CHANGED_ERROR = 'Not sent: another account signed in on this browser.';

/** The account of this page load. */
let ours: string | null = null;

const read = (key: string) => {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
};

/**
 * For a browser from before the last account was kept. Somebody who is signed in for longer is the last account. Right
 * after a sign-in, or with nobody signed in, it is the other account whose signer signed in here last (nip46-storage.ts).
 */
function lastOfOldBrowser(signedIn: string | null): string | null {
  // Both marks are written by a sign-in, and the first page load after it takes them away.
  const justNow = localStorage.getItem('wallet_restore_after_login') === 'true' || !!localStorage.getItem('nostr_pending_favorites_sync');
  if (signedIn && !justNow) return signedIn;
  const signers = Object.values(read('nostr_preferred_signer') ?? {}) as { userPubkey: string; lastUsed: number }[];
  return signers.filter((s) => s.userPubkey !== signedIn).sort((a, b) => b.lastUsed - a.lastUsed)[0]?.userPubkey ?? null;
}

/** Once per page load, before the first render. */
export function settleAccount(): void {
  try {
    const saved: string | undefined = read('nostr_user')?.nostrPubkey;
    const signedIn = normalizePubkey(saved) ?? saved ?? null;
    const last = localStorage.getItem(LAST_ACCOUNT_KEY) ?? lastOfOldBrowser(signedIn);
    if (signedIn && last && signedIn !== last) {
      for (const key of OF_THE_ACCOUNT) localStorage.removeItem(key);
      void forgetWallet();
    }
    ours = signedIn ?? last;
    if (ours) localStorage.setItem(LAST_ACCOUNT_KEY, ours);
  } catch {
    // The browser gives this page no storage, so it keeps no wallet and no settings either.
  }
}

/**
 * False when another account has signed in since this page loaded, in another tab. Such a page pays nothing. The first
 * sign-in of the browser is no other account: the page becomes its own.
 */
export function isStillOurAccount(): boolean {
  try {
    const now = localStorage.getItem(LAST_ACCOUNT_KEY);
    return now === null || now === (ours ??= now);
  } catch {
    return true;
  }
}
