/**
 * What the camera of the sign-in dialog may take, and what it says when it takes nothing
 * (docs/remote-signer.md, "Scan a bunker:// link"). From Boost Me Bitch, lib/nostr/bunker-scan.ts.
 *
 * THE TEXT OF A CODE IS NEVER REPEATED: no message here quotes it, and no caller may log it. A
 * bunker:// link holds a one-time secret, and a wrong code can be a private key.
 */

/**
 * The link, when a scanned code holds a `bunker://` link; else null. Only the shape is tested: the
 * connect parses the rest and has the errors for it. The scheme and the key come back in lower case,
 * because a QR code is smaller in capitals and the connect compares both exactly.
 */
export function scannedBunkerLink(text: string): string | null {
  const [, key, rest] = /^bunker:\/\/([0-9a-f]{64})(\?.*)?$/i.exec(text.trim()) ?? [];
  return key && text.length <= 2000 ? `bunker://${key.toLowerCase()}${rest ?? ''}` : null;
}

const KINDS: [RegExp, string][] = [
  [/^bunker:/, 'This bunker:// link is not valid.'],
  [/^nostrconnect:/, 'This is a nostrconnect:// link. Only a signer app can use it.'],
  [/^nostr\+walletconnect:/, 'This is a wallet connection. Keep it private.'],
  [/^(nostr:)?(nsec1|ncryptsec1)/, 'This is a private key. Do not show it to anyone.'],
  [/^(nostr:)?(npub1|nprofile1)/, 'This is a Nostr profile.'],
  [/^(lightning:|bitcoin:|lnurl|lnbc)/, 'This is a payment code.'],
  [/^https?:/, 'This is a web address.'],
];

/** What a code is that holds no usable `bunker://` link, and what to scan instead. Never its text. */
export function wrongCodeText(text: string): string {
  const start = text.trim().toLowerCase();
  const saw = KINDS.find(([kind]) => kind.test(start))?.[1] ?? 'This is some other QR code.';
  return `${saw} Scan the bunker:// code of your signer.`;
}

export const SCAN_HINT = 'Point the camera at the bunker:// QR code of your signer.';
export const SCAN_READING = 'Reading the picture…';
export const SCAN_NO_CODE_IN_PICTURE = 'There is no QR code in that picture. Choose another one, or paste the link.';
export const SCAN_READER_FAILED = 'The code reader did not load. Check your connection and tap Scan again.';
export const SCAN_CAMERA_LOST = 'The camera stopped. Tap Scan to start it again.';

/** One line for a camera that did not open, by the name of the `getUserMedia` error. */
export function cameraErrorText(name: string | undefined): string {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'No camera access. Allow the camera for this site in your browser settings, or paste the link.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera found. Paste the link instead.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera did not start. Close other apps that use it and tap Scan again, or paste the link.';
    default:
      return 'The camera does not work in this browser. Paste the link instead.';
  }
}
