'use client';

import type { MouseEvent } from 'react';
import { BoostButton } from '@/components/Lightning/BoostButton';
import type { BoostModalCase } from './cases';

type Split = {
  name?: string;
  address: string;
  split: number;
  type: 'node' | 'lnaddress';
  isHost?: boolean;
};

// The four recipients of the report (2026-12-04, a Pixel 4 with Android's font
// size turned up), each address one character longer than the real one. Keep
// them at 30 characters or fewer: the dialog renders a longer address as a
// shortened node link, which is not what the report showed. `.invalid` is
// reserved (RFC 2606): no Lightning Address there resolves.
const REPORTED: Split[] = [
  { name: 'Doerfels', address: 'sirtjthewrathful@xmpl.invalid', split: 94, type: 'lnaddress' },
  { name: 'MSP 2.0', address: 'musicsideproject@xmpl.invalid', split: 4, type: 'lnaddress' },
  { name: 'Podcastindex.org', address: 'podcastindex@xmpl.invalid', split: 1, type: 'lnaddress' },
  { name: 'BoostrBot', address: 'boostr@xmpl.invalid', split: 1, type: 'lnaddress' },
];

// The worst cases the row has to hold: a name with no break opportunity, an
// address far wider than a phone, a node pubkey (rendered shortened, as a link),
// and both the Song and the Show group headers.
const LONG: Split[] = [
  { name: 'TheArtistWhoseNameNeverEndsAndHasNoSpaces', address: 'an-extremely-long-wallet-name-for-layout-tests@example.invalid', split: 80, type: 'lnaddress' },
  // Not a valid point on the curve, so no node can be found for it.
  { name: 'A Node Recipient', address: '02' + '0'.repeat(64), split: 10, type: 'node' },
  { name: 'Show Host With A Long Display Name', address: 'show-host-wallet@example.invalid', split: 7, type: 'lnaddress', isHost: true },
  { name: 'Podcastindex.org', address: 'podcastindex@example.invalid', split: 3, type: 'lnaddress', isHost: true },
];

const SINGLE: Split[] = [
  { name: 'TheArtistWhoseNameNeverEndsAndHasNoSpaces', address: 'an-extremely-long-wallet-name-for-layout-tests@example.invalid', split: 100, type: 'lnaddress' },
];

// The report of 2026-12-24 (an iPhone 11): one recipient, and Cancel and Send cut off at the bottom.
const REPORT_ONE: Split[] = [{ name: 'Abi Muir', address: 'abimuir@xmpl.invalid', split: 100, type: 'lnaddress' }];

const MANY: Split[] = Array.from({ length: 12 }, (_, i) => ({
  name: `Recipient ${i + 1}`,
  address: `recipient${i + 1}@xmpl.invalid`,
  split: i === 0 ? 45 : 5,
  type: 'lnaddress',
}));

const SPLITS: Record<BoostModalCase, Split[]> = {
  splits: REPORTED,
  long: LONG,
  single: SINGLE,
  lnaddress: [],
  report: REPORT_ONE,
  many: MANY,
};

// The dialog is portaled to <body>, but React events still bubble through the
// React tree, so a capture handler here sees its clicks first. It swallows the
// Send button's: with a wallet connected on this origin the dialog opens without
// the picker, and Send would try the `.invalid` recipients and store metadata at
// BoostBox on the way. Nothing in this fixture may reach a payment path.
function blockSend(e: MouseEvent) {
  const button = (e.target as HTMLElement).closest('button');
  if (button && /^Send\b/.test(button.textContent?.trim() ?? '')) {
    e.preventDefault();
    e.stopPropagation();
  }
}

export default function BoostModalFixture({ variant }: { variant: BoostModalCase }) {
  // A feed id shows the "Post this boost to Nostr" row, as every real page does. No request is made for it.
  const isReport = variant === 'report' || variant === 'many';

  return (
    <div className="min-h-screen p-4 text-white" data-boost-fixture={variant} onClickCapture={blockSend}>
      <p className="text-sm text-gray-400">Boost dialog layout fixture: {variant}. Send is disabled here.</p>
      {/* autoOpen with no wallet opens the wallet picker first; closing the picker
          opens the boost dialog. */}
      <BoostButton
        autoOpen
        trackTitle={isReport ? 'Abi Muir' : 'Kulture Collection (Live at the Lodge)'}
        artistName={isReport ? 'Abi Muir' : 'The Doerfels'}
        feedId={isReport ? 'sandbox-feed' : undefined}
        valueSplits={SPLITS[variant]}
        lightningAddress={
          variant === 'lnaddress'
            ? 'averyveryverylongwalletnamewithoutanybreaksatall@example.invalid'
            : undefined
        }
      />
    </div>
  );
}
