'use client';

import { useCallback, useState } from 'react';
import { User } from 'lucide-react';
import ArtworkImage from '@/components/ArtworkImage';

const SIZES = {
  40: { box: 'w-10 h-10', icon: 'w-5 h-5' },
  48: { box: 'w-12 h-12', icon: 'w-6 h-6' },
  64: { box: 'w-16 h-16', icon: 'w-8 h-8' },
};

/**
 * The picture of a person beside their name (so it needs no text of its own). With no picture, or a
 * dead one, the outline of a person: never a broken picture, and never an empty place.
 * The failed address is kept, not a flag: a new address gets its own try.
 */
export default function PersonAvatar({ src, size = 40 }: { src?: string | null; size?: keyof typeof SIZES }) {
  const [failed, setFailed] = useState<string>();
  const onError = useCallback(() => setFailed(src || undefined), [src]); // one identity between renders: lib/image-fallback.ts
  const { box, icon } = SIZES[size];

  if (!src || typeof src !== 'string' || src === failed) { // a profile can hold anything
    return (
      <div data-avatar="none" className={`${box} rounded-full flex-shrink-0 bg-gray-700 flex items-center justify-center`}>
        <User className={`${icon} text-gray-300`} aria-hidden />
      </div>
    );
  }
  return (
    <ArtworkImage
      src={src}
      alt=""
      width={size}
      height={size}
      className={`${box} rounded-full flex-shrink-0 object-cover`}
      unoptimized
      onError={onError}
    />
  );
}
