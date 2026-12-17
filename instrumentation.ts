/**
 * Runs once when the Next server starts (Next 15: `register()` in `instrumentation.ts`).
 *
 * Puts every server request to a Wavlake host behind one gate: one at a time, at least
 * 1.5 s apart, a cool-off after a 429/503, and a 429 answered locally instead of a long
 * wait (lib/wavlake-gate.ts). Node runtime only: the edge middleware sends nothing to
 * Wavlake.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { installWavlakeGate } = await import('./lib/wavlake-gate');
  if (installWavlakeGate()) console.warn('Wavlake gate installed: one request at a time, at least 1.5 s apart');
}
