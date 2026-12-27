import { toast } from '@/components/Toast';

/** Share: the address of this page, with its search part, to the clipboard. */
export async function copyPageLink(): Promise<void> {
  try {
    await navigator.clipboard.writeText(window.location.href);
    toast.success('Link copied!');
  } catch (error) {
    console.error('Error copying the page link:', error);
    toast.error('Failed to copy link. Please try again.');
  }
}
