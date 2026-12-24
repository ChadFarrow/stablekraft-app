/**
 * Does the saved sign-in of this browser still hold at page load?
 *
 * A remote-signer sign-in needs `proven` (nip46-storage.ts), which is recorded since
 * 2026-12-19. One from before that ends at the next page load and the user signs in again
 * (Chad, 2026-12-19). A `bunker://` link names its signer's key, so such a sign-in may
 * still prove itself by answering now.
 *
 * Reads localStorage only and imports nothing, because NostrContext needs the answer
 * before the first signed-in render.
 */

export const CONNECTION_KEY = 'nostr_nip46_connection';
export const CONNECTIONS_BY_PUBKEY_KEY = 'nostr_nip46_connections_by_pubkey';
/** The account whose remote-signer sign-in was proved. A connection expires after 7 days without use; the sign-in does not. */
export const PROVED_ACCOUNT_KEY = 'nostr_signer_proved_account';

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
