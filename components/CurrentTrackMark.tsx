/**
 * Marks the current track in a list by shape, not by color alone (WCAG 1.4.1). A screen reader gets
 * the same from `aria-current` on the row.
 */
export default function CurrentTrackMark({ className = '' }: { className?: string }) {
  return (
    <svg
      data-current-mark
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="currentColor"
      className={`inline-block flex-shrink-0 w-3 h-3 ${className}`}
    >
      <path d="M1 7h2v4H1zM5 2h2v9H5zM9 5h2v6H9z" />
    </svg>
  );
}
