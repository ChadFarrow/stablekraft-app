import type { ButtonHTMLAttributes } from 'react';

/**
 * Makes a block that opens or plays on a click usable by keyboard and screen reader, without a new
 * look: one named button that lies over the block. The block needs `relative` and keeps its own
 * `onClick`; the button's click bubbles to it. A second control in the block needs `relative` too,
 * after this one in the DOM, so that it lies on top.
 *
 * A mouse click does not focus it: the block was never focusable, and with the focus on it Space
 * would press it again in place of play and pause (hooks/useKeyboardShortcuts.ts).
 */
export default function StretchedButton({ className = 'rounded-lg', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      {...props}
      className={`absolute inset-0 w-full h-full ${className}`}
    />
  );
}
