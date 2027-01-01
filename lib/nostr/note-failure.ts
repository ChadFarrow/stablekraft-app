/**
 * The words under a boost that is PAID and whose Nostr note did not go out.
 *
 * The reason can come from a signer, a relay or the server and ask for a retry. Somebody who follows that sends the boost
 * again and pays twice, so PAID_NOTE_PROBLEM always stands before it: in the boost sheet, and in the message that shows
 * when the sheet is closed.
 *
 * Tests: lib/nostr/note-failure.test.ts, and the lane `note` of `npm run e2e:sign-out`.
 */
/** True for a note that failed, and for one that may be on Nostr already. */
export const PAID_NOTE_PROBLEM = 'Your boost is paid. Do not send it again. Problem with the Nostr note:';

/** The reason that a step threw, as one sentence or more. What helps stands in the tip under it. */
export function noteFailureText(reason: string): string {
  return reason.trim().replace(/\.*$/, '.');
}

/** Who has the button "Reconnect signer" in the settings. */
export function canReconnectSigner(loginType: string | null | undefined): boolean {
  return loginType === 'nip46' || loginType === 'nsecbunker';
}
