'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useAudio } from '@/contexts/AudioContext';
import type { Toast } from './Toast';

const KEEP_MS = 10_000;

/**
 * The one live region of a page (WCAG 4.1.3): a new song, once, when it starts to play, and every
 * toast, which is how a playback error is shown. Polite: it waits until the reader has finished.
 *
 * More than one is mounted, but only one speaks:
 *  - the root layout's, in the page;
 *  - Now Playing's own (`where="dialog"`), because a screen reader may skip what is outside an
 *    `aria-modal` sheet;
 *  - `/radio`'s own (`where="radio"`): that page is nested in the root layout, with a player of its own.
 *
 * A song's own start is told by its key, never by the clock, so nothing is said each second. A song
 * that is only restored from the last visit is not said until it plays.
 */
export default function PlayerAnnouncer({ where = 'page' }: { where?: 'page' | 'dialog' | 'radio' }) {
  const { currentPlayingAlbum, currentTrackIndex, isPlaying, isFullscreenMode } = useAudio();
  const onRadio = usePathname()?.startsWith('/radio') ?? false;
  const silent = where === 'page' && (isFullscreenMode || onRadio);

  const [lines, setLines] = useState<{ id: number; text: string }[]>([]);
  const nextId = useRef(0);
  const say = useCallback((text: string) => {
    const id = nextId.current++;
    setLines((was) => [...was.slice(-2), { id, text }]);
    // Out again, or a person who reads the page finds old news at its end.
    setTimeout(() => setLines((was) => was.filter((line) => line.id !== id)), KEEP_MS);
  }, []);

  const track = currentPlayingAlbum?.tracks?.[currentTrackIndex];
  const key = track ? `${currentPlayingAlbum?.id || currentPlayingAlbum?.title}#${currentTrackIndex}#${track.guid || track.url || track.title}` : '';
  const artist = track?.artist || currentPlayingAlbum?.artist;
  const text = track ? `Now playing: ${track.title || `Track ${currentTrackIndex + 1}`}${artist ? `, ${artist}` : ''}` : '';
  // Mounted while a song plays (Now Playing just opened): that song is not new.
  const said = useRef(isPlaying ? key : '');
  useEffect(() => {
    if (!isPlaying || !key || said.current === key) return;
    said.current = key;
    if (!silent) say(text);
  }, [isPlaying, key, silent, say, text]);

  useEffect(() => {
    if (silent) return;
    const onToast = (event: Event) => say((event as CustomEvent<Toast>).detail.message);
    window.addEventListener('toast', onToast);
    return () => window.removeEventListener('toast', onToast);
  }, [silent, say]);

  return (
    <div aria-live="polite" data-announcer={where} className="sr-only" style={{ position: 'fixed', top: 0, left: 0 }}>
      {lines.map((line) => (
        <p key={line.id}>{line.text}</p>
      ))}
    </div>
  );
}
