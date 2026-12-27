'use client';

import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, MouseEvent, PointerEvent } from 'react';

const STEP = 5;
/** A touch also moves a native range by itself, up to its own `touchend`, which comes after ours. */
const AFTER_POINTER_MS = 500;

/** Where a key moves the place, or null when the key is not one of the slider's. */
export function placeForKey(key: string, currentTime: number, duration: number): number | null {
  const to =
    key === 'ArrowLeft' || key === 'ArrowDown' ? currentTime - STEP
    : key === 'ArrowRight' || key === 'ArrowUp' ? currentTime + STEP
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
 * function marks the jump as manual, so a seek by key can start no payment, the same as by mouse.
 *
 *  - Pointer: ours, not the range's. A native one jumps by its thumb's width, does not follow a tap
 *    on the track on every iPhone, and takes the focus, which would take Space and the arrows from
 *    the page after a mouse seek. While a drag runs only `shownTime` follows; the seek comes on release.
 *  - Keys: the arrows move 5 s, Home and End go to the ends.
 *  - `onChange` is what is left: a screen reader's own "increase" and "decrease", and Page Up/Down.
 *  - While the slider has the focus its spoken time holds still, or a screen reader reads out every
 *    second. It is fresh on focus, after a key and with a new song.
 */
export function useSeekBar(currentTime: number, duration: number, seek: (time: number) => void) {
  const [drag, setDrag] = useState<number | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const pointerEnded = useRef(-Infinity);
  const max = Number.isFinite(duration) && duration > 0 ? duration : 0;

  const clock = useRef(currentTime);
  clock.current = currentTime;
  useEffect(() => {
    setHeld((was) => (was === null ? null : clock.current));
  }, [max]);

  const placeAt = (e: PointerEvent<HTMLInputElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    return width > 0 ? Math.min(1, Math.max(0, (e.clientX - left) / width)) * max : 0;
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
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const to = placeForKey(e.key, currentTime, max);
        if (to === null) return;
        e.preventDefault();
        e.stopPropagation();
        if (max) go(to);
      },
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        if (!max || drag !== null || performance.now() - pointerEnded.current < AFTER_POINTER_MS) return;
        // The range moved from the time it holds, which can be behind the song: apply the step, not the place.
        const by = Number(e.target.value) - Math.floor(spoken || 0);
        go(Math.min(max, Math.max(0, currentTime + by)));
      },
      onFocus: () => setHeld(currentTime),
      onBlur: () => setHeld(null),
    },
  };
}
