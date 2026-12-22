'use client';

import React from 'react';
import type { SignalState } from '@/lib/signal-wait';

/** Short on purpose: the phone bar has about 140px for it. */
const TEXT: Record<SignalState, string> = {
  none: '',
  waiting: 'Waiting for signal',
  lost: 'No signal. Press Play.',
  ready: 'Press Play to go on.',
};

/**
 * What a song that lost the signal does, in one line (docs/signal-wait.md). Rendered also when it
 * is empty: a screen reader announces a change in a status region, not a new region.
 */
export default function SignalLine({ state, className }: { state: SignalState; className?: string }) {
  return (
    <span role="status" data-signal={state} className={className}>
      {TEXT[state]}
    </span>
  );
}
