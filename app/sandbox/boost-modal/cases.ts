// Plain module, not 'use client': the server page reads this array, and an
// export of a client module reaches a server component only as a reference.
export const BOOST_MODAL_CASES = ['splits', 'long', 'single', 'lnaddress', 'report', 'many'] as const;
export type BoostModalCase = (typeof BOOST_MODAL_CASES)[number];
