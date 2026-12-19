/**
 * `promise`, or a rejection with `message` after `ms`. The work itself is not stopped: use it only
 * where a late answer does no harm. A payment also needs a stop signal (lib/lightning/wallet-call.ts).
 */
export async function withTimeLimit<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
