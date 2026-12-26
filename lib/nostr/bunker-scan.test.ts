/**
 * What the camera of the sign-in dialog may take, what it says, and the settings that a small edit can
 * break with no error on a computer. The camera itself, one code = one connect and every way out are
 * `npm run e2e:bunker-scan`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeQR } from 'qr';
import { decodeQR } from 'qr/decode.js';
import * as scan from './bunker-scan';
import { NIP46Client } from './nip46-client';

const source = (path: string) => readFileSync(path, 'utf8');
/** `nsec1…` and the like are put together here: a whole one in a file looks like a leaked key. */
const bech = (prefix: string) => `${prefix}1${'q'.repeat(58)}`;
const HEX = 'a3'.repeat(32);
const LINK_WITH_SECRET = `bunker://${HEX}?relay=wss%3A%2F%2F127.0.0.1%3A1&secret=oncesecret`;
const LINK = `bunker://${HEX}?relay=wss%3A%2F%2Frelay.example.com&relay=wss%3A%2F%2Frelay2.example.com&secret=AbC${'0f'.repeat(14)}`;

test('a scan takes a bunker:// link, as a paste would connect it', () => {
  const bare = `bunker://${HEX}`;
  for (const [text, link] of [
    [LINK, LINK],
    [`${LINK}\r\n`, LINK],
    [bare, bare], // No relay: the connect has the error for it
    // A code in capitals is smaller. The connect compares the scheme and the key exactly, and the
    // secret keeps its case.
    [`BUNKER://${HEX.toUpperCase()}?relay=wss://r.example&secret=AbC`, `${bare}?relay=wss://r.example&secret=AbC`],
  ]) assert.equal(scan.scannedBunkerLink(text), link);
});

test('and nothing else, with a line that says what it saw and never quotes it', () => {
  for (const [text, saw] of [
    [`nostrconnect://${HEX}?relay=wss://r.example&secret=abcdef`, /nostrconnect:\/\/ link\. Only a signer app/],
    [bech('nsec'), /private key/],
    [`nostr:${bech('nsec')}`, /private key/],
    [bech('ncryptsec'), /private key/],
    [`nostr+walletconnect://${HEX}?relay=wss://r.example&secret=abcdef`, /wallet connection/],
    [bech('npub'), /Nostr profile/],
    ['lnbc10u1pabcdef', /payment code/],
    ['LIGHTNING:LNURL1ABCDEF', /payment code/],
    [`https://evil.example/?u=${LINK}`, /web address/],
    ['bunker://npub1qqqqqq?relay=wss://r.example', /not valid/],
    [`bunker://${HEX.slice(1)}?relay=wss://r.example`, /not valid/],
    [`bunker://${HEX}a?relay=wss://r.example`, /not valid/],
    [`${LINK}&x=${'y'.repeat(2000)}`, /not valid/],
    ['javascript:alert(1)//bunker://', /some other QR code/],
    ['name@example.com', /some other QR code/],
    ['', /some other QR code/],
  ] as const) {
    assert.equal(scan.scannedBunkerLink(text), null, text);
    const line = scan.wrongCodeText(text);
    assert.match(line, saw, text);
    assert.match(line, /Scan the bunker:\/\/ code of your signer\.$/);
    for (const part of text.split(/[/?&=:]+/).filter((p) => p.length > 5 && !/^(bunker|nostrconnect)$/.test(p))) {
      assert.ok(!line.includes(part), `the line quotes ${part}`);
    }
  }
});

test('each camera error has its line, and names the field as the way on', () => {
  const errors = ['NotAllowedError', 'SecurityError', 'NotFoundError', 'OverconstrainedError', 'NotReadableError', 'AbortError', 'TypeError', undefined];
  for (const name of errors) assert.match(scan.cameraErrorText(name), /paste the link/i);
  assert.match(scan.cameraErrorText('NotAllowedError'), /allow the camera/i);
  assert.equal(new Set(errors.map(scan.cameraErrorText)).size, 4);
});

/** The code as RGBA pixels, as a web bunker draws it: 256 px wide, a margin of 2. */
function picture(text: string, invert = false) {
  const bits = encodeQR(text, 'raw', { ecc: 'medium', border: 2 });
  const side = 256;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const dark = bits[Math.floor((y * bits.length) / side)][Math.floor((x * bits.length) / side)];
      data.fill(dark !== invert ? 0 : 255, (y * side + x) * 4, (y * side + x) * 4 + 3);
    }
  }
  return { width: side, height: side, data };
}

test('the reader reads that code, dark on light and light on dark, and is an exact pin', () => {
  assert.equal(decodeQR(picture(LINK)), LINK);
  assert.equal(decodeQR(picture(LINK, true)), LINK);
  assert.throws(() => decodeQR({ width: 256, height: 256, data: new Uint8ClampedArray(256 * 256 * 4).fill(255) }));
  // An update that no longer reads it shows only as "the scan does nothing".
  assert.match(JSON.parse(source('package.json')).dependencies.qr, /^\d+\.\d+\.\d+$/);
});

test('the camera is allowed for this site only, and the microphone for nobody', () => {
  const policy = /'Permissions-Policy',\s*value: \[([^\]]*)\]/.exec(source('next.config.js'))?.[1].match(/[\w-]+=\([^)]*\)/g);
  assert.deepEqual(policy?.filter((p) => !p.endsWith('=()')), ['camera=(self)']);
  assert.ok(policy?.includes('microphone=()'));
});

test('the scanner asks for the camera once, with no audio track, and logs, stores and sends nothing', () => {
  const scanner = source('components/Nostr/BunkerScanner.tsx');
  // An audio track moves iOS to its recording session, which stops the song.
  assert.match(scanner, /getUserMedia\(\{\s*audio: false,/);
  assert.equal(scanner.match(/getUserMedia\(/g)?.length, 1);
  const code = [scanner, source('lib/nostr/bunker-qr.ts'), source('lib/nostr/bunker-scan.ts')]
    .map((s) => s.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, ''))
    .join('\n');
  assert.equal(code.match(/console\.|monitoring|localStorage|sessionStorage|\bfetch\(|sendBeacon|XMLHttpRequest|WebSocket|history\.|\blocation\b/), null);
});

test('no error and no debug line of the client quotes the link or its secret', async () => {
  const lines: string[] = [];
  const kept = { ...console };
  const say = (...args: unknown[]) => void lines.push(args.map((a) => (a instanceof Error ? a.message : JSON.stringify(a))).join(' '));
  Object.assign(console, { log: say, warn: say, error: say });
  try {
    for (const signerUrl of [`bunker://${HEX}?secret=oncesecret`, `bunker://${HEX}?relay=nowhere&secret=oncesecret`, `Bunker://${HEX}?secret=oncesecret`]) {
      const client = new NIP46Client() as any;
      client.connection = { signerUrl, token: 'oncesecret' };
      assert.throws(() => client.getRelayUrl(), (e: Error) => (say(e), true));
    }
    // With the debug lines on: a connect as far as the relay, then one that the signer answers with the secret.
    (NIP46Client as any).DEBUG = true;
    const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    Object.assign(globalThis, { window: globalThis, localStorage: storage, sessionStorage: storage });
    const client = new NIP46Client() as any;
    client.connection = { signerUrl: LINK_WITH_SECRET, token: 'oncesecret', relayUrl: 'wss://127.0.0.1:1', signerAppPubkey: HEX };
    client.relayClient = { relayManager: {}, publishTo: async () => [{ status: 'rejected', reason: new Error('no relay') }] };
    client.signerRelays = { alive: true, urls: ['wss://127.0.0.1:1'], listen: async () => {} };
    await assert.rejects(client.sendRelayRequest('connect', [HEX, 'oncesecret'], HEX));
    assert.ok(lines.some((l) => l.includes('Creating relay request')), 'the request was described');
    client.sendRequest = async (method: string) => (method === 'connect' ? 'oncesecret' : HEX);
    await client.authenticate();
    assert.ok(lines.some((l) => l.includes('Connect request acknowledged')), 'and its answer');
  } finally {
    Object.assign(console, kept);
    (NIP46Client as any).DEBUG = false;
    for (const name of ['window', 'localStorage', 'sessionStorage']) delete (globalThis as any)[name];
  }
  assert.ok(lines.length >= 3);
  assert.ok(!lines.join('\n').includes('oncesecret'), lines.find((l) => l.includes('oncesecret')));
  // The debug lines run only inside a live connection: no whole link as a value or in a text.
  const client = source('lib/nostr/nip46-client.ts');
  assert.equal(client.match(/\$\{[^}]*signerUrl[^}]*\}|(signerUrl|relayUrl): this\.connection\??\.signerUrl,/), null);
});
