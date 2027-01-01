/**
 * The words under a boost that is PAID and whose Nostr note did not go out.
 *
 * The reason can come from a signer, a relay or the server and ask for a retry. Somebody who follows that sends the boost
 * again and pays twice. So PAID_NOTE_PROBLEM stands before every reason and noteFailureText prepares it: in the boost
 * sheet, and in the message that shows when the sheet is closed.
 *
 * Tests: lib/nostr/note-failure.test.ts, and the lane `note` of `npm run e2e:sign-out`.
 */
/** True for a note that failed, and for one that may be on Nostr already. */
export const PAID_NOTE_PROBLEM = 'Your boost is paid. Do not send it again. Problem with the Nostr note:';

/**
 * A reason in whole sentences, without one that says "(Please) try ...": that is advice for a sign-in. What helps after a
 * boost stands in the tip under it. 600 characters at most: a signer app can send any text.
 */
export function noteFailureText(reason: string): string {
  const sentences = reason.slice(0, 600).replace(/\s+/g, ' ').trim().match(/\S.*?(?:[.!?]+(?= |$)|$)/g) ?? [];
  const kept = sentences.filter((s) => !/^(please )?try\b/i.test(s)).map((s) => (/[!?]$/.test(s) ? s : s.replace(/\.*$/, '.')));
  return kept.join(' ') || 'Unknown error.';
}

/** Who has the button "Reconnect signer" in the settings. */
export function canReconnectSigner(loginType: string | null | undefined): boolean {
  return loginType === 'nip46' || loginType === 'nsecbunker';
}
