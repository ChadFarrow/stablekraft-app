import { useEffect, useRef } from 'react';
import { useAudio } from '@/contexts/AudioContext';
import { useRouter } from 'next/navigation';

/**
 * Global keyboard shortcuts for the application
 * 
 * Shortcuts:
 * - Space: Play/Pause
 * - Right Arrow: Next Track
 * - Left Arrow: Previous Track
 * - / (Slash): Focus Search
 * - Escape: Close modals/fullscreen
 *
 * Space and the arrows are for a person who has no control in focus. On a focused control the key
 * is the control's own: Space presses a button, the arrows move a slider or a select (WCAG 2.1.1).
 *
 * A mouse click leaves the focus on the button too (Chrome, Firefox), but that person did not go
 * there with a key: for them the shortcuts go on, or Space after a click on Next would skip again.
 * Not on a control that uses these keys itself, and not in a pop-up.
 */
export const CONTROL =
  'button, a[href], input, select, textarea, summary, [contenteditable="true"], ' +
  '[role="button"], [role="slider"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], ' +
  '[role="menuitem"], [role="option"]';
const KEEPS_ITS_KEYS =
  'input, select, textarea, [contenteditable="true"], [role="slider"], [role="tab"], [role="radio"], ' +
  '[role="menuitem"], [role="option"], [role="dialog"] *';

export function useKeyboardShortcuts() {
  const { isPlaying, pause, resume, playNextTrack, playPreviousTrack, isFullscreenMode, setFullscreenMode } = useAudio();
  const router = useRouter();
  /** The pointer moved the focus last, not Tab. */
  const byPointer = useRef(false);

  useEffect(() => {
    const onPointer = () => { byPointer.current = true; };
    const onTab = (e: KeyboardEvent) => { if (e.key === 'Tab') byPointer.current = false; };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onTab, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onTab, true);
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Don't trigger shortcuts when typing in inputs
      const target = event.target as HTMLElement;
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      ) {
        // Allow Escape even in inputs
        if (event.key !== 'Escape') {
          return;
        }
      }

      if (event.key === ' ' || event.key.startsWith('Arrow')) {
        const control = target.closest?.(CONTROL);
        if (control && (!byPointer.current || control.matches(KEEPS_ITS_KEYS))) return;
      }

      switch (event.key) {
        case ' ': // Space
          event.preventDefault();
          if (isPlaying) {
            pause();
          } else {
            resume();
          }
          break;

        case 'ArrowRight': // Next track
          event.preventDefault();
          playNextTrack();
          break;

        case 'ArrowLeft': // Previous track
          event.preventDefault();
          playPreviousTrack();
          break;

        case '/': // Focus search
          event.preventDefault();
          const searchInput = document.querySelector('input[type="search"]') as HTMLInputElement;
          if (searchInput) {
            searchInput.focus();
          }
          break;

        case 'Escape': // Close modals
          event.preventDefault();
          if (isFullscreenMode) {
            setFullscreenMode(false);
          }
          // Blur active element
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isPlaying, pause, resume, playNextTrack, playPreviousTrack, isFullscreenMode, setFullscreenMode, router]);
}
