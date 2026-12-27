/**
 * Runs once when the Next server starts (Next 15: `register()` in `instrumentation.ts`).
 *
 * Stops a local server that would use the real database by accident (lib/database-guard.ts).
 *
 * Puts every server request to a Wavlake host behind one gate: one at a time, at least
 * 1.5 s apart, a cool-off after a 429/503, and a 429 answered locally instead of a long
 * wait (lib/wavlake-gate.ts). Node runtime only: the edge middleware sends nothing to
 * Wavlake.
 */
export async function register() {
  // Inside an `if` on NEXT_RUNTIME, so webpack leaves the file (node:fs) out of the edge bundle.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // First: a local server must not open the real database by accident. Does nothing in production.
    const { stopOnRealDatabase } = await import('./lib/database-guard');
    stopOnRealDatabase();
  }
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { installWavlakeGate } = await import('./lib/wavlake-gate');
  if (installWavlakeGate()) console.warn('Wavlake gate installed: one request at a time, at least 1.5 s apart');
}
