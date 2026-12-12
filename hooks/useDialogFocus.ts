'use client';

import { useEffect, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** The visible, focusable elements inside `root`, in DOM order. */
export function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.getClientRects().length > 0
  );
}

interface DialogFocusOptions {
  onClose: () => void;
  /** The element to focus on open. Without it the dialog box itself gets focus (give it tabIndex={-1}). */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** False while a task runs that must not be cut off (the close paths are then off). */
  canClose?: boolean;
}

/**
 * Modal focus for a dialog made of divs (HIG: sheets, modality; MDN <dialog>):
 *
 *  - on open, focus moves into the dialog, with `preventScroll` so nothing behind it moves;
 *  - Tab and Shift+Tab stay inside it;
 *  - Escape closes it, and does not reach the global shortcuts
 *    (`hooks/useKeyboardShortcuts.ts` would also close Now Playing and blur);
 *  - on close, focus goes back to the element that had it before, if that is still on the page.
 *
 * Spread the returned `onKeyDown` on the dialog box. The box needs `role="dialog"`,
 * `aria-modal="true"`, a name (`aria-labelledby` or `aria-label`) and `tabIndex={-1}`.
 */
export function useDialogFocus(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  { onClose, initialFocusRef, canClose = true }: DialogFocusOptions
) {
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => {
      const target = initialFocusRef?.current ?? dialogRef.current;
      target?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      if (
        previous &&
        previous !== document.body &&
        previous.isConnected &&
        typeof previous.focus === 'function'
      ) {
        previous.focus({ preventScroll: true });
      }
    };
    // The refs are stable; only opening and closing matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (canClose) onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const root = dialogRef.current;
    if (!root) return;
    const items = focusableIn(root);
    if (items.length === 0) {
      e.preventDefault();
      root.focus({ preventScroll: true });
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === root)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return { onKeyDown };
}
