/**
 * The saved sign-in of this browser: does it still hold at page load, and what a sign-out and a
 * page load with nobody signed in remove.
 *
 * A remote-signer sign-in needs `proven` (nip46-storage.ts), which is recorded since
 * 2026-12-19. One from before that ends at the next page load and the user signs in again
 * (Chad, 2026-12-19). A `bunker://` link names its signer's key, so such a sign-in may
 * still prove itself by answering now.
 *
 * Uses the browser storage only and imports nothing, because NostrContext needs the answer
 * before the first signed-in render, and a sign-out must be done when logout() returns.
 */

export const CONNECTION_KEY = 'nostr_nip46_connection';
export const CONNECTIONS_BY_PUBKEY_KEY = 'nostr_nip46_connections_by_pubkey';
/** The account whose remote-signer sign-in was proved. A connection expires after 7 days without use; the sign-in does not. */
export const PROVED_ACCOUNT_KEY = 'nostr_signer_proved_account';

/** When this browser last asked its signer, for the renewal (takeRenewalTurn in nip46-storage.ts). */
export const ASKED_AT_KEY = 'nostr_signer_asked_at';
/** sessionStorage: the pairing that the sign-in dialog shows, for its debug panel. */
export const PENDING_PAIRING_KEY = 'nip46_pending_connection';
const USER_KEY = 'nostr_user';
const LOGIN_TYPE_KEY = 'nostr_login_type';
/** The nostr-login package (components/Nostr/NostrLoginInit.tsx) saves a signer of its own dialog itself. */
const NOSTR_LOGIN_CURRENT = '__nostrlogin_nip46';
const NOSTR_LOGIN_LISTS = ['__nostrlogin_accounts', '__nostrlogin_recent'];

/** How long a saved `bunker://` sign-in gets to prove itself at page load. */
export const PROVE_LIMIT_MS = 30_000;

export const SIGN_IN_AGAIN = 'Please sign in again with your signer app.';

/** `ask`: a bunker:// sign-in that must answer first. `old`: it cannot prove itself. */
export type SavedSignIn = 'holds' | 'ask' | 'old';

interface SavedConnection {
  signerUrl?: string;
  pubkey?: string;
  proven?: boolean;
  connectedAt?: number;
}

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}

export function savedSignIn(account: string, loginType: string | null | undefined): SavedSignIn {
  const saved = [
    ...(read<Record<string, SavedConnection[]>>(CONNECTIONS_BY_PUBKEY_KEY)?.[account] ?? []),
    read<SavedConnection>(CONNECTION_KEY),
  ].filter((c): c is SavedConnection => !!c && c.pubkey === account);
  // No recorded type is a sign-in from before types were recorded: its connection says what it was.
  const remote = loginType ? loginType === 'nip46' || loginType === 'nsecbunker' : saved.length > 0;
  if (!remote || localStorage.getItem(PROVED_ACCOUNT_KEY) === account) return 'holds';
  if (saved.some((c) => c.proven === true)) {
    localStorage.setItem(PROVED_ACCOUNT_KEY, account);
    return 'holds';
  }
  const newest = saved.sort((a, b) => (b.connectedAt ?? 0) - (a.connectedAt ?? 0))[0];
  return newest?.signerUrl?.startsWith('bunker://') ? 'ask' : 'old';
}

/**
 * A sign-out: the user and the saved signer connection leave this browser together, before anything
 * asynchronous runs. `account` is the one that this tab shows; the sign-in that ends may be another
 * tab's by now, so the one that localStorage names goes too. A row of any other account stays.
 *
 * The app's own NIP-46 key stays: it belongs to the browser, and every connection uses it
 * (nip46-app-keys.ts).
 */
export function clearSignIn(account?: string | null): void {
  const ended = [account, read<{ nostrPubkey?: string }>(USER_KEY)?.nostrPubkey];

  const byPubkey = Object.entries(read<Record<string, SavedConnection[]>>(CONNECTIONS_BY_PUBKEY_KEY) ?? {});
  keep(CONNECTIONS_BY_PUBKEY_KEY, Object.fromEntries(byPubkey.filter(([pubkey]) => !ended.includes(pubkey))));
  for (const key of NOSTR_LOGIN_LISTS) {
    const rows = read<{ pubkey?: string }[]>(key);
    keep(key, Array.isArray(rows) ? rows.filter((row) => !ended.includes(row?.pubkey)) : []);
  }

  for (const key of [USER_KEY, LOGIN_TYPE_KEY, PROVED_ACCOUNT_KEY, ASKED_AT_KEY, CONNECTION_KEY, NOSTR_LOGIN_CURRENT]) {
    localStorage.removeItem(key);
  }
  sessionStorage.removeItem(PENDING_PAIRING_KEY);
}

/** The dialog of another tab waits for the row of its pairing (Nip46Connect.tsx), and looks late when it is in the background. */
const PAIRING_MS = 10 * 60_000;

/**
 * A page load: with nobody signed in, no saved signer connection is in use, so all of them go.
 * The current one stays while it is this young: another tab may be about to sign in with it.
 */
export function clearUnusedConnections(): void {
  if (localStorage.getItem(USER_KEY)) return;
  const pairedAt = read<SavedConnection>(CONNECTION_KEY)?.connectedAt ?? 0;
  if (Math.abs(Date.now() - pairedAt) > PAIRING_MS) localStorage.removeItem(CONNECTION_KEY);
  for (const key of [CONNECTIONS_BY_PUBKEY_KEY, NOSTR_LOGIN_CURRENT, ...NOSTR_LOGIN_LISTS]) localStorage.removeItem(key);
}

/** Write back what is left of a list, or remove it when nothing is. */
function keep(key: string, rest: object): void {
  if (Object.keys(rest).length) localStorage.setItem(key, JSON.stringify(rest));
  else localStorage.removeItem(key);
}
