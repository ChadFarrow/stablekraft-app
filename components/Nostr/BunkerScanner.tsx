'use client';

import { useEffect, useRef, useState } from 'react';
import { loadQrReader, readQrFromPicture, readQrFromVideo } from '@/lib/nostr/bunker-qr';
import {
  cameraErrorText,
  scannedBunkerLink,
  wrongCodeText,
  SCAN_CAMERA_LOST,
  SCAN_HINT,
  SCAN_NO_CODE_IN_PICTURE,
  SCAN_READER_FAILED,
  SCAN_READING,
} from '@/lib/nostr/bunker-scan';

/** How often a frame is read. A read takes some 10 ms, and one good frame is enough. */
const READ_EVERY_MS = 120;

const BUTTON =
  'flex-1 min-h-11 px-3 py-2 bg-gray-800 border border-gray-600 text-gray-200 rounded-lg text-sm hover:bg-gray-700 active:bg-gray-700 transition-colors';

interface BunkerScannerProps {
  /** The camera is on, or on its way. The dialog owns it: Back turns it off. */
  open: boolean;
  /** A connect is running, from here or from the paste field. */
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called ONCE for each scan, with the camera already off. */
  onLink: (link: string) => void;
}

/**
 * The camera half of the "Bunker URI" view, on phones only: it reads a `bunker://` QR code off
 * another screen and hands the link to the same connect as a paste (docs/remote-signer.md, "Scan a
 * bunker:// link"). From Boost Me Bitch, components/nostr-auth/bunker-scanner.tsx.
 *
 * It stays mounted while that view shows, with the camera off, because the picture chooser can hide
 * the page, which stops the camera, and its answer must still find its `<input>`.
 */
export default function BunkerScanner({ open, busy, onOpenChange, onLink }: BunkerScannerProps) {
  // The one line under the camera: what the code in view is, why the last scan ended, or that a
  // picture is being read.
  const [note, setNote] = useState<string | null>(null);
  const [was, setWas] = useState({ open, busy });
  const boxRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  if (open !== was.open || busy !== was.busy) {
    setWas({ open, busy });
    // A new scan and a connect both make the line old. It must not come back under the error of a
    // link that was pasted after it.
    if ((open && !was.open) || (busy && !was.busy)) setNote(null);
  }
  const shown = open || note !== null;

  // Each switch takes the pressed button away, and focus on a control that is gone falls to <body>,
  // outside the Escape and the Tab trap of the dialog (useDialogFocus). So the dialog takes it.
  useEffect(() => {
    const box = boxRef.current;
    const card = box?.closest<HTMLElement>('[role="dialog"]');
    if (!shown || !box || !card) return;
    if (open) card.focus({ preventScroll: true });
    return () => {
      const at = document.activeElement;
      if (!at || at === document.body || box.contains(at)) card.focus({ preventScroll: true });
    };
  }, [open, shown]);

  // A picture takes a moment to read. Back, a new scan or a connect that started in that moment
  // makes its answer too late: it may not start another connect.
  const turn = useRef(0);
  useEffect(() => () => { turn.current++; }, [open, busy]);

  const close = (why: string | null) => { setNote(why); onOpenChange(false); };
  const take = (link: string) => { setNote(null); onLink(link); };

  async function onPicture(file: File | undefined) {
    if (!file) return;
    const mine = ++turn.current;
    setNote(SCAN_READING);
    let text: string | null = null;
    let failed = false;
    try {
      const decode = await loadQrReader();
      // The read holds the page for up to two seconds: let the line show first.
      await new Promise((r) => setTimeout(r, 50));
      text = await readQrFromPicture(decode, file);
    } catch {
      failed = true;
    }
    if (mine !== turn.current) return;
    if (failed) return setNote(SCAN_READER_FAILED);
    if (text === null) return setNote(SCAN_NO_CODE_IN_PICTURE);
    const link = scannedBunkerLink(text);
    if (link) take(link);
    else setNote(wrongCodeText(text));
  }

  return (
    // `sr-only`, not `hidden`, with nothing to show: a screen reader speaks a status line only when
    // it was there, empty, before its text.
    <div ref={boxRef} data-bunker-scan={open ? 'on' : 'off'} className={shown ? 'flex flex-col gap-3 mb-3' : 'sr-only'}>
      {open && <Camera onLink={take} onWrongCode={(text) => setNote(wrongCodeText(text))} onEnd={close} />}
      <p role="status" className={`text-sm ${note && note !== SCAN_READING ? 'text-yellow-200' : 'text-gray-300'}`}>
        {note ?? (open ? SCAN_HINT : '')}
      </p>
      {shown && (
        <div className="flex gap-3">
          <button
            type="button"
            // The camera goes off first: the phone's own chooser offers "Take Photo". With the camera
            // off this block shows a message only: that stays, or the button would hide itself with
            // the focus on it.
            onClick={() => { if (open) close(null); fileRef.current?.click(); }}
            className={BUTTON}
          >
            Choose a picture
          </button>
          {open && (
            <button type="button" onClick={() => close(null)} className={BUTTON}>
              Stop camera
            </button>
          )}
        </div>
      )}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        aria-label="A picture of the bunker:// QR code"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ''; // The same picture may be chosen again
          void onPicture(file);
        }}
      />
    </div>
  );
}

interface CameraProps {
  onLink: (link: string) => void;
  onWrongCode: (text: string) => void;
  onEnd: (why: string | null) => void;
}

/**
 * The live camera. MOUNTED IS ON, UNMOUNTED IS OFF: every way out of the scan (Back, ✕, Escape, a
 * link that was read) unmounts it, and the cleanup of the effect stops the track, so the green dot of
 * the phone goes out. A page that goes to the background ends the scan too.
 */
function Camera({ onLink, onWrongCode, onEnd }: CameraProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [live, setLive] = useState(false);
  const on = useRef({ onLink, onWrongCode, onEnd });
  useEffect(() => { on.current = { onLink, onWrongCode, onEnd }; });

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    // `over` is the latch: nothing below may report, read or connect after it.
    let over = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    const canvas = document.createElement('canvas');

    const stop = () => {
      over = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onHide);
      stream?.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
      canvas.width = 0; // The last frame goes now, not at the next collection
    };
    const end = (why: string | null) => {
      if (over) return;
      stop();
      on.current.onEnd(why);
    };
    // Only once the camera runs: a permission prompt that hides the page must not cancel the
    // question it asks. `start` looks again when it is answered.
    const onHide = () => { if (document.hidden && stream) end(SCAN_CAMERA_LOST); };
    document.addEventListener('visibilitychange', onHide);

    async function start(videoEl: HTMLVideoElement) {
      const reader = loadQrReader();
      reader.catch(() => { /* Reported below, once the camera answered */ });
      try {
        // NO AUDIO TRACK, EVER: asking for one moves iOS to its recording audio session, which stops
        // the song that is playing.
        const got = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        });
        stream = got;
        if (over) return got.getTracks().forEach((t) => t.stop());
        if (document.hidden) return end(SCAN_CAMERA_LOST);
        // The phone took the camera away (a call, another app).
        got.getTracks().forEach((t) => { t.onended = () => end(SCAN_CAMERA_LOST); });
      } catch (e) {
        // With no secure page there is no `mediaDevices` at all: a TypeError, which cameraErrorText
        // answers as "this browser".
        return end(cameraErrorText((e as { name?: string } | null)?.name));
      }
      videoEl.srcObject = stream;
      videoEl.play().catch(() => { /* Stopped while it started */ });
      try {
        const decode = await reader;
        if (over) return;
        setLive(true);
        timer = setInterval(() => {
          const text = readQrFromVideo(decode, canvas, videoEl);
          if (text === null) return;
          const link = scannedBunkerLink(text);
          if (!link) return on.current.onWrongCode(text);
          // ONE CODE, ONE ATTEMPT. The code stays in view and a bunker link works once, so the
          // camera is off before the connect starts.
          stop();
          on.current.onLink(link);
        }, READ_EVERY_MS);
      } catch {
        end(SCAN_READER_FAILED);
      }
    }
    void start(video);
    return stop;
  }, []);

  return (
    <div className="relative mx-auto aspect-square w-full max-w-[50dvh] overflow-hidden rounded-lg border border-gray-700 bg-black">
      {/* `muted` and `playsInline`, or iOS opens its own full-screen player. */}
      <video ref={videoRef} muted playsInline aria-label="Camera picture" className="h-full w-full object-cover" />
      <div aria-hidden className="absolute inset-[12%] rounded-lg border-2 border-stablekraft-teal" />
      {!live && <p className="absolute inset-0 flex items-center justify-center text-sm text-gray-300">Starting the camera…</p>}
    </div>
  );
}
