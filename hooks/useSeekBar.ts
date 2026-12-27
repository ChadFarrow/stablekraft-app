'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, MouseEvent, PointerEvent } from 'react';

const STEP = 5;
/** A touch also moves a native range by itself, up to its own `touchend`, which comes after ours. */
const AFTER_POINTER_MS = 500;

/** Where a key moves the place, or null when the key is not one of the slider's. */
export function placeForKey(key: string, currentTime: number, duration: number): number | null {
  const to =
    key === 'ArrowLeft' || key === 'ArrowDown' ? currentTime - STEP
    : key === 'ArrowRight' || key === 'ArrowUp' ? currentTime + STEP
    : key === 'PageDown' ? currentTime - duration / 10
    : key === 'PageUp' ? currentTime + duration / 10
    : key === 'Home' ? 0
    : key === 'End' ? duration
    : null;
  return to === null ? null : Math.min(duration, Math.max(0, to));
}

export function formatSeekTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = String(Math.floor(seconds % 60)).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(mins).padStart(2, '0')}:${secs}` : `${mins}:${secs}`;
}

/**
 * The seek bar of every player: the pointer, the keys and the spoken time.
 *
 * The player keeps its own look and lays `<input {...seekBar.inputProps} />` over it: a real range
 * (class `sk-seek`, globals.css) that is transparent, so assistive tech gets a native slider and a
 * keyboard gets its focus ring. Every path ends in the player's own `seek()`, once per action: that
 * function marks the jump as manual, so a jump over a time split pays nothing, the same as by mouse.
 * A seek to the very end ends the song, and an ended song can auto boost, also the same as by mouse.
 *
 *  - Pointer: ours, not the range's. A native one jumps by its thumb's width, does not follow a tap
 *    on the track on every iPhone, and takes the focus, which would take Space and the arrows from
 *    the page after a mouse seek. While a drag runs only `shownTime` follows; the seek comes on release.
 *  - Keys: the arrows move 5 s, Page Up and Page Down a tenth, Home and End go to the ends.
 *  - One key press ends one song at most. The slider keeps the focus when the next song starts, so a
 *    key held down would run through song after song, and each end can be a payment.
 *  - `onChange` is what is left: a screen reader's own "increase" and "decrease".
 *  - While the slider has the focus its spoken time holds still, or a screen reader reads out every
 *    second. It is fresh on focus, after a key and with a new song.
 */
export function useSeekBar(currentTime: number, duration: number, seek: (time: number) => void, song: string | undefined) {
  const [drag, setDrag] = useState<number | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const pointerEnded = useRef(-Infinity);
  /** The key that is down has come to the end of a song: it moves nothing more until it is released. */
  const keySpent = useRef(false);
  const keyRepeats = useRef(false);
  // React sends no blur when a focused slider is taken away (Escape closes the full player).
  const ref = useCallback((el: HTMLInputElement | null) => { if (!el) setHeld(null); }, []);
  const max = Number.isFinite(duration) && duration > 0 ? duration : 0;

  const clock = useRef(currentTime);
  clock.current = currentTime;
  useEffect(() => {
    // A new song, however the last one ended: a key that is still down has nothing to do with it.
    keySpent.current = true;
    setHeld((was) => (was === null ? null : clock.current));
  }, [max, song]);

  const placeAt = (e: PointerEvent<HTMLInputElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    return width > 0 ? Math.min(1, Math.max(0, (e.clientX - left) / width)) * max : 0;
  };
  /** A held key stops short of the end; only a fresh press goes there. */
  const mayGo = (to: number) => {
    const atEnd = to > max - 1;
    const stop = keyRepeats.current && (keySpent.current || atEnd);
    keySpent.current = stop || atEnd;
    return !stop;
  };
  const go = (time: number) => {
    setHeld((was) => (was === null ? null : time));
    seek(time);
  };

  const shownTime = drag ?? currentTime;
  const spoken = drag ?? held ?? currentTime;
  return {
    /** The place to draw: the finger's while it drags, else the song's. */
    shownTime,
    /** The same in percent, 0 to 100. */
    progress: max ? Math.min(100, Math.max(0, (shownTime / max) * 100)) : 0,
    inputProps: {
      ref,
      type: 'range' as const,
      className: 'sk-seek',
      'aria-label': 'Seek',
      'aria-valuetext': `${formatSeekTime(spoken)} of ${formatSeekTime(max)}`,
      min: 0,
      max: Math.max(1, Math.floor(max)),
      value: Math.min(Math.max(1, Math.floor(max)), Math.max(0, Math.floor(spoken || 0))),
      onPointerDown: (e: PointerEvent<HTMLInputElement>) => {
        if (!max || (e.pointerType === 'mouse' && e.button !== 0)) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        setDrag(placeAt(e));
      },
      onPointerMove: (e: PointerEvent<HTMLInputElement>) => {
        if (drag !== null) setDrag(placeAt(e));
      },
      onPointerUp: (e: PointerEvent<HTMLInputElement>) => {
        if (drag === null) return;
        pointerEnded.current = performance.now();
        setDrag(null);
        go(placeAt(e));
      },
      onPointerCancel: () => {
        pointerEnded.current = performance.now();
        setDrag(null);
      },
      // Neither the focus nor the range's own drag: see above.
      onMouseDown: (e: MouseEvent<HTMLInputElement>) => e.preventDefault(),
      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
        keyRepeats.current = e.repeat;
        if (e.metaKey || e.ctrlKey || e.altKey) return; // the browser's; what it moves comes to onChange
        const to = placeForKey(e.key, currentTime, max);
        if (to === null) return;
        e.preventDefault();
        e.stopPropagation();
        if (max && mayGo(to)) go(to);
      },
      onKeyUp: () => { keyRepeats.current = false; },
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        if (!max || drag !== null || performance.now() - pointerEnded.current < AFTER_POINTER_MS) return;
        // The range moved from the time it holds, which can be behind the song: apply the step, not the place.
        const by = Number(e.target.value) - Math.floor(spoken || 0);
        const to = Math.min(max, Math.max(0, currentTime + by));
        if (mayGo(to)) go(to);
      },
      onFocus: () => setHeld(currentTime),
      onBlur: () => setHeld(null),
    },
  };
}
