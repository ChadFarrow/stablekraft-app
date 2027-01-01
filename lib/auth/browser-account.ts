/**
 * Whose wallet and boost settings this browser holds: those of the account that signed in here last.
 *
 * Another account starts with no wallet connected and with the default settings (Chad, 2026-12-31). Every sign-in loads
 * the page again, so that change is made in one place, at the start of a page load (NostrContext.tsx), before anything
 * reads a wallet or a setting. The same account finds its settings as they were.
 *
 * A sign-out disconnects the wallet (`endWallet`; Chad, 2026-12-31). A sign-in that the app ends itself, because its
 * session is over, disconnects nothing: nobody left the browser.
 *
 * A wallet that was connected before anybody signed in goes to the first account that does. One that is connected after
 * a sign-out counts as the last account's. Other tabs load again in both cases, and until then they pay nothing.
 *
 * Tests: lib/auth/browser-account.test.ts, and the lanes wallet to nip05 of `npm run e2e:sign-out`.
 */
import { forgetWallet, LEGACY_BC_CONFIG_KEY, WALLET_META_KEY } from '../lightning/wallet-store';
import { normalizePubkey } from '../nostr/normalize';

export const LAST_ACCOUNT_KEY = 'sk_last_account';

/** When somebody last signed out here. A tab that knows an older one has a wallet that is disconnected by now. */
export const LAST_SIGN_OUT_KEY = 'sk_last_sign_out';

/** To the page that signs out: let go of the wallet in use (BitcoinConnectProvider.tsx). */
export const WALLET_ENDED_EVENT = 'sk:wallet-ended';

/** What a sign-out takes: all that says which wallet is connected. */
const OF_THE_WALLET = [WALLET_META_KEY, LEGACY_BC_CONFIG_KEY, 'wallet_restore_after_login', 'coinos_username'];

/** What goes with the account. A new boost setting or wallet flag belongs in here too. */
const OF_THE_ACCOUNT = [...OF_THE_WALLET, 'wallet_manually_disconnected', 'user_settings', 'boostSenderName', 'boostPostToNostr'];

/** The answer of a payment that a tab did not start, because of a sign-out or another account in another tab. */
export const ACCOUNT_CHANGED_ERROR = 'Not sent: somebody signed out, or another account signed in, on this browser.';

/** Ends each text that sends a person to the log-out. First name what helps without one: a retry, or "Reconnect signer". */
export const LOG_OUT_COST = 'A log-out also disconnects your wallet, so connect it again if it does not come back.';

/** The account of this page load, and the sign-out before it. */
let ours: string | null = null;
let signOut: string | null = null;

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
    signOut = localStorage.getItem(LAST_SIGN_OUT_KEY);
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

/** A person signs out: the wallet is disconnected, in every tab. Its Nostr backup stays, and so do the boost settings. */
export function endWallet(): void {
  try {
    for (const key of OF_THE_WALLET) localStorage.removeItem(key);
    const now = String(Date.now());
    localStorage.setItem(LAST_SIGN_OUT_KEY, now);
    signOut = now;
  } catch {
    // No storage: this page holds the only copy, and lets go of it below.
  }
  void forgetWallet();
  window.dispatchEvent(new Event(WALLET_ENDED_EVENT));
}

/**
 * False when somebody signed out, or another account signed in, in another tab since this page loaded. Such a page pays
 * nothing. The first sign-in of the browser is no other account: the page becomes its own.
 */
export function isStillOurAccount(): boolean {
  try {
    if ((localStorage.getItem(LAST_SIGN_OUT_KEY) ?? signOut) !== signOut) return false;
    const now = localStorage.getItem(LAST_ACCOUNT_KEY);
    return now === null || now === (ours ??= now);
  } catch {
    return true;
  }
}
