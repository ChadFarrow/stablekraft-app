import { notFound } from 'next/navigation';
import BoostModalFixture from './BoostModalFixture';
import { BOOST_MODAL_CASES, type BoostModalCase } from './cases';

// Dev harness for the boost dialog's LAYOUT, measured by
// lib/boost-modal-layout.browser-probe.mjs. It renders the real BoostButton with
// fixed recipients, so the dialog can be measured at a phone width without a
// database, a feed or a wallet. Every address is under `.invalid`, which no
// resolver answers, the fixture swallows the Send button's click, and the probe
// never connects a wallet.
export default async function SandboxBoostModalPage({
  searchParams,
}: {
  searchParams: Promise<{ case?: string }>;
}) {
  if (process.env.NODE_ENV === 'production') notFound();

  const requested = (await searchParams).case;
  const variant: BoostModalCase = (BOOST_MODAL_CASES as readonly string[]).includes(requested ?? '')
    ? (requested as BoostModalCase)
    : 'splits';

  return <BoostModalFixture variant={variant} />;
}
