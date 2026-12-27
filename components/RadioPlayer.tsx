'use client';

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { useAudio, useAudioTime } from '@/contexts/AudioContext';
import { SkipBack, SkipForward, Play, Pause } from 'lucide-react';
import { adjustColorBrightness, ensureGoodContrast } from '@/lib/color-utils';
import { generateAlbumHref } from '@/lib/url-utils';
import SignalLine from '@/components/SignalLine';
import { useSeekBar } from '@/hooks/useSeekBar';
import { isDataSaverOn, fallbackArtworkSrc } from '@/lib/data-saver';
import { showPlaceholder } from '@/lib/image-fallback';

export default function RadioPlayer() {
  const {
    currentPlayingAlbum,
    isPlaying,
    signalState,
    currentTrackIndex,
    playNextTrack,
    playPreviousTrack,
    pause,
    resume,
    seek,
  } = useAudio();
  // The clock lives in its own context so a 4Hz tick does not re-render
  // every useAudio() consumer. Only components that DISPLAY a position
  // subscribe here. See contexts/AudioContext.tsx.
  const { currentTime, duration } = useAudioTime();

  const [dominantColor, setDominantColor] = useState('#1A252F');
  const [contrastColors, setContrastColors] = useState({
    backgroundColor: '#1A252F',
    textColor: '#ffffff'
  });
  const [titleOverflows, setTitleOverflows] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);

  // Get current track info
  const currentTrack = currentPlayingAlbum?.tracks?.[currentTrackIndex];

  // Helper function to proxy external image URLs
  const getProxiedImageUrl = (imageUrl: string): string => {
    if (!imageUrl) return '';
    if (imageUrl.startsWith('/') || imageUrl.includes('/api/proxy-image')) {
      return imageUrl;
    }
    return `/api/proxy-image?url=${encodeURIComponent(imageUrl)}`;
  };

  // Get album artwork
  const originalImageUrl = currentTrack?.image || currentPlayingAlbum?.coverArt || '';
  const albumArt = originalImageUrl
    ? getProxiedImageUrl(originalImageUrl)
    : fallbackArtworkSrc(isDataSaverOn(), '/stablekraft-rocket.png');

  // Check if title overflows
  useEffect(() => {
    if (titleRef.current) {
      const overflows = titleRef.current.scrollWidth > titleRef.current.clientWidth;
      setTitleOverflows(overflows);
    }
  }, [currentTrack?.title]);

  // Extract colors from album art
  useEffect(() => {
    if (albumArt && !albumArt.includes('/stablekraft-rocket.png')) {
      const fetchColors = async () => {
        try {
          // First try to get from database
          const response = await fetch(`/api/artwork-colors?imageUrl=${encodeURIComponent(originalImageUrl)}`);

          if (response.ok) {
            const { data } = await response.json();
            setDominantColor(data.enhancedColor);
            setContrastColors({
              backgroundColor: data.backgroundColor,
              textColor: data.textColor
            });
            return;
          }

          // If not in database, process and store it
          const processResponse = await fetch('/api/artwork-colors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ imageUrl: originalImageUrl })
          });

          if (processResponse.ok) {
            const { data } = await processResponse.json();
            setDominantColor(data.enhancedColor);
            setContrastColors({
              backgroundColor: data.backgroundColor,
              textColor: data.textColor
            });
          }
        } catch (error) {
          console.warn('Color extraction failed:', error);
          // Use fallback colors
          setDominantColor('#1A252F');
          setContrastColors({ backgroundColor: '#1A252F', textColor: '#ffffff' });
        }
      };

      fetchColors();
    } else {
      // Default colors for placeholder
      setDominantColor('#1A252F');
      setContrastColors({ backgroundColor: '#1A252F', textColor: '#ffffff' });
    }
  }, [albumArt, originalImageUrl]);

  const seekBar = useSeekBar(currentTime, duration, seek, currentTrack?.id ?? currentTrack?.title);

  const formatTime = (seconds: number) => {
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hours > 0) {
      return `${hours}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  if (!currentPlayingAlbum || !currentTrack) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden"
      style={{ height: '100dvh', minHeight: '100vh' }}
    >
      {/* Dynamic Background */}
      <div
        className="absolute inset-0 transition-all duration-1000"
        style={{
          backgroundColor: contrastColors.backgroundColor,
          background: `linear-gradient(180deg, ${contrastColors.backgroundColor} 0%, ${adjustColorBrightness(contrastColors.backgroundColor, -20)} 100%)`
        }}
      />

      {/* Content */}
      <div
        className="relative flex flex-col h-full items-center px-8"
        style={{
          color: contrastColors.textColor,
          paddingTop: 'max(var(--sk-safe-top), 24px)',
          // The player bar shows the song of the last visit here too, and lies on top.
          paddingBottom: 'max(var(--sk-safe-bottom), calc(var(--sk-player-reserve) + 24px))',
        }}
      >
        {/* Radio Badge: a row of its own, so it lies on nothing and clears the status bar. */}
        <div
          className="flex-shrink-0 mt-2 px-4 py-2 rounded-full text-sm font-medium"
          style={{
            backgroundColor: `${contrastColors.textColor}20`,
            color: contrastColors.textColor
          }}
        >
          StableKraft Radio
        </div>

        {/* The rest stands in the middle of the room that is left. Of its rows only the cover gives way:
            this screen does not scroll, so in a low window a fixed cover pushes the buttons out of it.
            A phone on its side (up to 500px) has no room for a cover: it goes, and the gaps get small. */}
        <div className="flex-1 min-h-0 w-full max-w-sm flex flex-col justify-center pt-4 [@media(max-height:500px)]:pt-1">
        {/* Album Art */}
        <div
          className="w-full min-h-0 mb-8 flex items-center justify-center [@media(max-height:500px)]:hidden"
          style={{ flex: '0 1 min(24rem, 100vw - 4rem)', containerType: 'size' }}
        >
          <img
            src={albumArt}
            alt={currentPlayingAlbum.title}
            className="object-cover rounded-2xl shadow-2xl"
            onError={showPlaceholder.large}
            style={{
              width: 'min(100cqw, 100cqh)',
              height: 'min(100cqw, 100cqh)',
              boxShadow: `0 25px 50px ${dominantColor}30`
            }}
          />
        </div>

        {/* Track Info */}
        <div className="flex-shrink-0 w-full text-center mb-8 [@media(max-height:500px)]:mb-2">
          <div className="overflow-hidden">
            <Link href={generateAlbumHref(currentPlayingAlbum)} className="underline decoration-1 underline-offset-4 hover:decoration-2">
              <h1
                ref={titleRef}
                className={`text-2xl font-bold mb-2 [@media(max-height:500px)]:mb-0 whitespace-nowrap ${titleOverflows ? 'animate-marquee' : ''}`}
              >
                {currentTrack.title || 'Unknown Track'}
                {titleOverflows && (
                  <>
                    <span className="px-8" />
                    {currentTrack.title || 'Unknown Track'}
                  </>
                )}
              </h1>
            </Link>
          </div>
          <p className="text-lg opacity-80 truncate">
            {currentTrack.artist || currentPlayingAlbum.artist || 'Unknown Artist'}
          </p>
        </div>

        {/* Progress Bar */}
        <div className="flex-shrink-0 w-full mb-8 [@media(max-height:500px)]:mb-2">
          <div
            className="relative h-1 rounded-full"
            style={{ backgroundColor: `${contrastColors.textColor}30` }}
          >
            <div
              className="absolute h-full rounded-full transition-all duration-100"
              style={{
                width: `${seekBar.progress}%`,
                backgroundColor: contrastColors.textColor
              }}
            />
            <div
              className="absolute w-3 h-3 rounded-full shadow-lg"
              style={{
                left: `${seekBar.progress}%`,
                transform: 'translateX(-50%) translateY(-50%)',
                top: '50%',
                backgroundColor: contrastColors.textColor,
              }}
            />
            {/* The tap area is 44px high, the line stays 4px. */}
            <div className="absolute inset-x-0 -inset-y-5">
              <input {...seekBar.inputProps} />
            </div>
          </div>

          {/* Time Labels */}
          <div className="flex justify-between gap-3 text-sm mt-2">
            <span className="opacity-60">{formatTime(seekBar.shownTime)}</span>
            <SignalLine state={signalState} className="text-center" />
            <span className="opacity-60">{formatTime(duration)}</span>
          </div>
        </div>

        {/* Controls - Simplified */}
        <div className="flex-shrink-0 flex items-center justify-center gap-8">
          {/* Previous Button */}
          <button
            aria-label="Previous track"
            onClick={playPreviousTrack}
            className="p-4 rounded-full transition-all duration-200 hover:scale-105 active:scale-95"
            style={{
              backgroundColor: `${contrastColors.textColor}20`,
              color: contrastColors.textColor
            }}
          >
            <SkipBack className="w-8 h-8" />
          </button>

          {/* Play/Pause Button - Large */}
          <button
            aria-label={isPlaying ? 'Pause' : 'Play'}
            onClick={isPlaying ? pause : resume}
            className="p-6 [@media(max-height:500px)]:p-3 rounded-full transition-all duration-200 hover:scale-105 active:scale-95 shadow-lg"
            style={{
              backgroundColor: contrastColors.textColor,
              boxShadow: `0 8px 25px rgba(0,0,0,0.3)`
            }}
          >
            {isPlaying ? (
              <Pause className="w-12 h-12" style={{ color: contrastColors.backgroundColor }} />
            ) : (
              <Play className="w-12 h-12 ml-1" style={{ color: contrastColors.backgroundColor }} />
            )}
          </button>

          {/* Next Button */}
          <button
            aria-label="Next track"
            onClick={playNextTrack}
            className="p-4 rounded-full transition-all duration-200 hover:scale-105 active:scale-95"
            style={{
              backgroundColor: `${contrastColors.textColor}20`,
              color: contrastColors.textColor
            }}
          >
            <SkipForward className="w-8 h-8" />
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}
