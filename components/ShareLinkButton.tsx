'use client';

import React, { useState } from 'react';
import { usePathname } from 'next/navigation';
import { Share2 } from 'lucide-react';
import { isAlbumDetailRoute } from '@/lib/album-detail-routes';
import { toast } from './Toast';
import { useAudio } from '@/contexts/AudioContext';

export default function ShareLinkButton() {
  const [isCopying, setIsCopying] = useState(false);
  const pathname = usePathname();
  const { currentPlayingAlbum } = useAudio();
  const isPlayerVisible = !!currentPlayingAlbum;
  // Album and podcast pages carry their own share control in the header action row,
  // and this floating button lands on top of the track list. Skip it there.
  const hasOwnShare = isAlbumDetailRoute(pathname);

  const handleShare = async () => {
    try {
      setIsCopying(true);

      // Get full URL including search params
      const url = window.location.href;

      // Copy to clipboard
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        toast.success('Link copied to clipboard!');
      } else {
        // Fallback for older browsers
        const textArea = document.createElement('textarea');
        textArea.value = url;
        textArea.style.position = 'fixed';
        textArea.style.left = '-999999px';
        document.body.appendChild(textArea);
        textArea.focus();
        textArea.select();
        try {
          document.execCommand('copy');
          toast.success('Link copied to clipboard!');
        } catch (err) {
          console.error('Failed to copy link');
        }
        document.body.removeChild(textArea);
      }
    } catch (error) {
      console.error('Error copying to clipboard:', error);
      toast.error('Failed to copy link. Please try again.');
    } finally {
      setIsCopying(false);
    }
  };

  // Hide when player bar is visible (share button is in the player bar), and on
  // pages that already expose share in their own header.
  if (isPlayerVisible || hasOwnShare) {
    return null;
  }

  return (
    <button
      onClick={handleShare}
      disabled={isCopying}
      className="fixed left-4 bottom-4 z-[60] bg-stablekraft-teal/90 hover:bg-stablekraft-teal text-gray-900 p-3 rounded-full shadow-2xl hover:shadow-2xl transition-all duration-200 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed border-2 border-white/20"
      title="Share this page"
      aria-label="Copy page link to clipboard"
      style={{
        marginBottom: 'calc(var(--sk-safe-bottom) + 0px)',
        minWidth: '48px',
        minHeight: '48px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 60
      }}
    >
      <Share2 className="w-5 h-5" />
    </button>
  );
}

