'use client';

import React, { useState } from 'react';
import { getPlaceholderImageUrl } from '@/lib/cdn-utils';
import { Share2 } from 'lucide-react';
import StretchedButton from './StretchedButton';
import SignalLine from './SignalLine';
import { formatSeekTime, useSeekBar } from '@/hooks/useSeekBar';
import type { SignalState } from '@/lib/signal-wait';

interface Track {
  id?: string;
  title: string;
  artist: string;
  chapterTitle?: string;
  albumTitle: string;
  duration: number;
  albumArt?: string;
}

interface NowPlayingProps {
  track: Track;
  isPlaying: boolean;
  isLoading?: boolean; // True when playback is starting
  signalState?: SignalState; // The song lost the signal
  currentTime: number;
  isShuffleMode?: boolean;
  repeatMode?: 'none' | 'one' | 'all';
  onPlayPause: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSeek: (time: number) => void;
  onClose: () => void;
  onToggleShuffle?: () => void;
  onToggleRepeat?: () => void;
  /** `byKey`: a key or a screen reader opened it, not a pointer. */
  onOpenFullscreen?: (byKey: boolean) => void;
  onShare?: () => void;
}

const NowPlaying: React.FC<NowPlayingProps> = ({
  track,
  isPlaying,
  isLoading = false,
  signalState = 'none',
  currentTime,
  isShuffleMode = false,
  repeatMode = 'none',
  onPlayPause,
  onPrevious,
  onNext,
  onSeek,
  onClose,
  onToggleShuffle,
  onToggleRepeat,
  onOpenFullscreen,
  onShare
}) => {
  const [hoverPosition, setHoverPosition] = useState<number | null>(null);

  const seekBar = useSeekBar(currentTime, track.duration, onSeek, track.id ?? track.title);

  // The art and the title open the full player.
  const openPlayer = onOpenFullscreen && {
    onClick: (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      onOpenFullscreen(e.detail === 0);
    },
  };
  const openButton = onOpenFullscreen && (
    <StretchedButton
      data-open-player
      aria-label={`${track.title} - ${track.artist}${track.chapterTitle ? ` — ${track.chapterTitle}` : ''}. Open the full player`}
    />
  );

  const handleProgressHover = (event: React.MouseEvent<HTMLDivElement>) => {
    const progressBar = event.currentTarget;
    const rect = progressBar.getBoundingClientRect();
    const hoverX = event.clientX - rect.left;
    const percentage = Math.max(0, Math.min(1, hoverX / rect.width));
    setHoverPosition(percentage);
  };

  const handleProgressLeave = () => {
    setHoverPosition(null);
  };

  return (
    <div className="container mx-auto">
      {/* Mobile Layout - Three columns: Art | Info | Controls */}
      <div className="md:hidden flex gap-3 items-center">
        <div className="group relative flex-1 min-w-0 flex gap-3 items-center cursor-pointer" {...openPlayer}>
          {/* LEFT: Album Art */}
          <div className="flex-shrink-0">
            <img
              key={`${track.id || track.title}-${track.artist}-${track.albumArt || 'no-art'}-mobile`}
              src={track.albumArt || getPlaceholderImageUrl('thumbnail')}
              alt=""
              className="rounded-lg object-cover"
              style={{ width: '56px', height: '56px' }}
              onError={(e) => {
                const target = e.target as HTMLImageElement;
                if (!target.src.includes('data:image/svg+xml')) {
                  target.src = getPlaceholderImageUrl('thumbnail');
                }
              }}
            />
          </div>

          {/* MIDDLE: Title/Artist + Time */}
          <div className="flex-1 flex flex-col gap-0.5 min-w-0">
            {/* Written twice for the marquee; the button's name says it once. */}
            <div className="overflow-hidden" aria-hidden="true">
              <p className="text-sm whitespace-nowrap animate-marquee group-hover:animate-none">
                <span className="font-bold text-white">{track.title}</span>
                <span className="text-gray-400"> - {track.artist}</span>
                {track.chapterTitle && <span className="text-gray-500"> — {track.chapterTitle}</span>}
                <span className="px-8" />
                <span className="font-bold text-white">{track.title}</span>
                <span className="text-gray-400"> - {track.artist}</span>
                {track.chapterTitle && <span className="text-gray-500"> — {track.chapterTitle}</span>}
              </p>
            </div>
            {/* One line high either way, so the bar does not jump. */}
            <span className="text-xs text-gray-400 truncate">
              <SignalLine state={signalState} className="text-orange-300" />
              {signalState === 'none' && <>{formatSeekTime(currentTime)} / {formatSeekTime(track.duration)}</>}
            </span>
          </div>
          {openButton}
        </div>

        {/* RIGHT: Playback controls - Prev, Play, Next */}
        {/* Sizes are px, not rem (mobile-layout skill, "Touch targets are px"):
            at a 200% text setting the rem padding grew prev/next to 80px and
            squeezed the play glyph inside its fixed 52px circle to a 4px sliver. */}
        <div className="flex-shrink-0 flex items-center" style={{ gap: 2 }}>
          <button
            onClick={onPrevious}
            aria-label="Previous track"
            className="bg-gray-600 hover:bg-gray-500 text-white rounded-full transition-colors flex items-center justify-center flex-shrink-0"
            style={{ width: 40, height: 40 }}
          >
            <svg width={20} height={20} fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/>
            </svg>
          </button>
          <button
            onClick={onPlayPause}
            aria-label={isLoading ? 'Loading' : isPlaying ? 'Pause' : 'Play'}
            className="bg-gradient-to-r from-orange-500 to-red-500 hover:from-orange-600 hover:to-red-600 text-white rounded-full transition-all flex items-center justify-center flex-shrink-0"
            style={{ width: 52, height: 52 }}
            disabled={isLoading}
          >
            {isLoading ? (
              <svg width={28} height={28} className="animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"/>
              </svg>
            ) : isPlaying ? (
              <svg width={28} height={28} fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z"/>
              </svg>
            ) : (
              <svg width={28} height={28} fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8 5v14l11-7z"/>
              </svg>
            )}
          </button>
          <button
            onClick={onNext}
            aria-label="Next track"
            className="bg-gray-600 hover:bg-gray-500 text-white rounded-full transition-colors flex items-center justify-center flex-shrink-0"
            style={{ width: 40, height: 40 }}
          >
            <svg width={20} height={20} fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/>
            </svg>
          </button>
        </div>
      </div>

      {/* Desktop Layout - Horizontal */}
      <div className="hidden md:flex items-center gap-4">
        {/* In the row, not over it: it lay on the cover while it was positioned by itself. */}
        {onShare && (
          <button
            onClick={onShare}
            className="flex-shrink-0 bg-stablekraft-teal/90 hover:bg-stablekraft-teal text-gray-900 p-2 rounded-full transition-all duration-200 active:scale-95"
            title="Share this page"
            aria-label="Copy page link to clipboard"
          >
            <Share2 className="w-4 h-4" />
          </button>
        )}

        {/* Album Info - Left Side */}
        <div
          className="relative flex items-center gap-3 min-w-0 flex-1 hover:bg-gray-700 rounded-lg p-2 -m-2 transition-colors cursor-pointer"
          {...openPlayer}
        >
          <img
            key={`${track.id || track.title}-${track.artist}-${track.albumArt || 'no-art'}`}
            src={track.albumArt || getPlaceholderImageUrl('thumbnail')}
            alt=""
            className="rounded-lg object-cover w-12 h-12 flex-shrink-0"
            onError={(e) => {
              const target = e.target as HTMLImageElement;
              if (!target.src.includes('data:image/svg+xml')) {
                target.src = getPlaceholderImageUrl('thumbnail');
              }
            }}
          />
          <div className="min-w-0">
            <p className="font-bold truncate text-white" aria-hidden="true">
              {track.title}
            </p>
            <p className="text-sm text-gray-400 truncate">
              <SignalLine state={signalState} className="text-orange-300" />
              {signalState === 'none' && (
                <span aria-hidden="true">{track.artist}{track.chapterTitle && <span className="text-gray-500"> — {track.chapterTitle}</span>}</span>
              )}
            </p>
          </div>
          {openButton}
        </div>

        {/* Playback Controls - Perfectly Centered */}
        <div className="flex items-center justify-center gap-3 flex-1">
          {/* Shuffle Button */}
          {onToggleShuffle && (
            <button
              onClick={onToggleShuffle}
              className={`rounded-full p-2 transition-colors ${
                isShuffleMode
                  ? 'bg-orange-500 hover:bg-orange-600 text-white'
                  : 'bg-gray-600 hover:bg-gray-500 text-white'
              }`}
              title={isShuffleMode ? 'Disable shuffle' : 'Enable shuffle'}
              aria-label={isShuffleMode ? 'Turn shuffle off' : 'Turn shuffle on'}
              aria-pressed={isShuffleMode}
            >
              <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
                <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
              </svg>
            </button>
          )}

          <button
            onClick={onPrevious}
            aria-label="Previous track"
            className="bg-gray-600 hover:bg-gray-500 text-white rounded-full p-2 transition-colors"
          >
            <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
              <path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/>
            </svg>
          </button>

          <button
            onClick={onPlayPause}
            className="bg-gradient-to-r from-orange-500 to-red-500 hover:from-orange-600 hover:to-red-600 text-white rounded-full p-3 transition-all flex items-center justify-center"
            style={{ width: '48px', height: '48px' }}
            aria-label={isLoading ? 'Loading' : isPlaying ? 'Pause' : 'Play'}
            disabled={isLoading}
          >
            {isLoading ? (
              <svg className="w-6 h-6 animate-spin" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"/>
              </svg>
            ) : isPlaying ? (
              <svg className="w-6 h-6" fill="currentColor" viewBox="0 0 24 24">
                <path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z"/>
              </svg>
            ) : (
              <svg className="w-6 h-6" fill="currentColor" viewBox="0 0 24 24">
                <path d="M8 5v14l11-7z"/>
              </svg>
            )}
          </button>

          <button
            onClick={onNext}
            aria-label="Next track"
            className="bg-gray-600 hover:bg-gray-500 text-white rounded-full p-2 transition-colors"
          >
            <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
              <path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/>
            </svg>
          </button>

          {/* Repeat Button */}
          {onToggleRepeat && (
            <button
              onClick={onToggleRepeat}
              className={`rounded-full p-2 transition-colors relative ${
                repeatMode !== 'none'
                  ? 'bg-orange-500 hover:bg-orange-600 text-white'
                  : 'bg-gray-600 hover:bg-gray-500 text-white'
              }`}
              title={
                repeatMode === 'none' ? 'Enable repeat' :
                repeatMode === 'one' ? 'Repeat one' :
                'Repeat all'
              }
              aria-label={`Repeat: ${repeatMode === 'none' ? 'off' : repeatMode}`}
            >
              <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
                <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/>
              </svg>
              {repeatMode === 'one' && (
                <span className="absolute -top-1 -right-1 bg-orange-600 text-white text-xs rounded-full w-4 h-4 flex items-center justify-center font-bold">
                  1
                </span>
              )}
            </button>
          )}
        </div>

        {/* Progress Bar - Right Side (Desktop only) */}
        <div className="flex items-center gap-3 flex-1 max-w-md">
          <span className="text-xs text-white whitespace-nowrap">
            {formatSeekTime(seekBar.shownTime)} / {formatSeekTime(track.duration)}
          </span>
          <div
            className="flex-1 h-2 bg-gray-600 rounded-full relative group"
            onMouseMove={handleProgressHover}
            onMouseLeave={handleProgressLeave}
          >
            {/* Current progress */}
            <div
              className="h-full bg-orange-500 rounded-full transition-all duration-100"
              style={{ width: `${seekBar.progress}%` }}
            />

            {/* Hover preview */}
            {hoverPosition !== null && (
              <div
                className="absolute top-0 left-0 h-full bg-orange-400/60 rounded-full pointer-events-none transition-all duration-75"
                style={{ width: `${hoverPosition * 100}%` }}
              />
            )}

            {/* Hover time tooltip */}
            {hoverPosition !== null && (
              <div
                className="absolute -top-8 bg-gray-900 text-white text-xs px-2 py-1 rounded pointer-events-none"
                style={{
                  left: `${hoverPosition * 100}%`,
                  transform: 'translateX(-50%)',
                  minWidth: 'max-content'
                }}
              >
                {formatSeekTime(hoverPosition * track.duration)}
              </div>
            )}

            {/* The bar stays 8px high, its tap area is 24px. */}
            <div className="absolute inset-x-0 -inset-y-2 text-white">
              <input {...seekBar.inputProps} />
            </div>
          </div>
        </div>

        {/* Close Button */}
        <button
          onClick={onClose}
          aria-label="Stop and close player"
          className="text-white hover:text-gray-300 transition-colors"
        >
          <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
          </svg>
        </button>
      </div>
    </div>
  );
};

export default NowPlaying;
