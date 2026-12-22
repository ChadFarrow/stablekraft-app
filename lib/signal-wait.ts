/**
 * A song that loses the signal waits a little, then goes on from the same place by itself.
 *
 * Chad, 2026-12-22: "Wait a little but don't let it stop the app from working". This file holds
 * the decisions and the clock of one wait; `contexts/AudioContext.tsx` holds the media element.
 * It has no import and no browser API, so `lib/signal-wait.test.ts` runs it on a fake clock.
 * The reasons and the traps are in docs/signal-wait.md.
 *
 * What starts a wait, and what a signal that IS there means for it:
 *
 * | cause         | what happened                              | the server answers               |
 * |---------------|--------------------------------------------|----------------------------------|
 * | `load`        | the song never started, or does not decode | the file is dead: told at once   |
 * | `media-error` | it played, then the network failed         | load it again, then judge        |
 * | `stall`       | it wants to play and has no data           | leave it alone while data comes  |
 * | `resume`      | Play was pressed after a wait              | load first, inside the tap       |
 */

/** How long a song waits for the signal. ONE number, the same in Boost Me Bitch. */
export const SIGNAL_WAIT_MS = 45_000;

/** The pauses between tries; the last one repeats. A weak connection is the reason for the wait,
 *  so to ask it for more, faster, is the one thing that must not happen. */
const TRY_DELAYS_MS = [2_000, 4_000, 8_000];
/** A hint (`online`, a return to the screen) is ignored this soon after a try. */
const HINT_GAP_MS = 1_000;
/** A server that answers slower than this gets the line on the screen while we wait for it. */
const SHOW_AFTER_MS = 1_000;
/** Loads that must fail while the server answers before the FILE is called dead. */
const FAILED_LOADS = 2;
/** Breaking again within this many seconds of the last recovery is no progress. */
const SAME_PLACE_SEC = 10;
/** A seek lands on a packet, not on the exact second. */
const LANDED_SEC = 2;
/** Seconds of sound that end a wait: at the place, and anywhere else (a host with no ranges). */
const SOUND_SEC = 0.25;
const SOUND_ELSEWHERE_SEC = 3;

export type LossCause = 'load' | 'media-error' | 'stall' | 'resume';
export type ReloadResult = 'playing' | 'failed' | 'blocked' | 'slow';
/** What the listener sees. `lost`: the wait ended. `ready`: the browser wants a tap. */
export type SignalState = 'none' | 'waiting' | 'lost' | 'ready';

export interface SignalWaitDeps {
  /** Does our own server answer? Never `navigator.onLine`: it stays true on a dead cell link. */
  probe(): Promise<boolean>;
  /** Load the song again and play it from `position`. */
  reload(position: number): Promise<ReloadResult>;
  /** Did the element get bytes a moment ago (or was it just loaded)? */
  gettingData(): boolean;
  onShow(): void;
  /** It plays again. `moved`: not at the place it waited for. */
  onResumed(info: { moved: boolean; position: number }): void;
  onDead(cause: LossCause): void;
  onBlocked(position: number): void;
  onGiveUp(info: { position: number; reachable: boolean }): void;
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(id: unknown): void;
}

interface Run {
  cause: LossCause;
  key: string;
  position: number;
  startedAt: number;
  lastTryAt: number;
  tries: number;
  busy: boolean;
  shown: boolean;
  /** A probe failed in this wait, so the signal really was gone. */
  signalWasLost: boolean;
  reachable: boolean;
  /** The element has an error, so it cannot go on by itself. */
  broken: boolean;
  reloads: number;
  failedLoads: number;
  lastClock: number | null;
  sound: number;
  timers: { end?: unknown; next?: unknown; show?: unknown };
  tell: (v: 'waiting' | 'dead' | 'ended') => void;
}

export class SignalWait {
  private run: Run | null = null;
  private recovered: { key: string; position: number; count: number } | null = null;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (id: unknown) => void;

  constructor(private readonly deps: SignalWaitDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  }

  get active(): boolean {
    return this.run !== null;
  }

  /** Resolves on the first verdict: it waits, the file is dead, or it ended before either. */
  start(cause: LossCause, at: { key: string; position: number }): Promise<'waiting' | 'dead' | 'ended'> {
    if (this.run) return Promise.resolve('waiting');
    let tell: Run['tell'] = () => {};
    const verdict = new Promise<'waiting' | 'dead' | 'ended'>((resolve) => { tell = resolve; });
    // Broke again where it just recovered, twice: the file breaks there, not the signal.
    const last = this.recovered;
    const stuck =
      cause === 'media-error' && !!last && last.key === at.key && last.count >= FAILED_LOADS &&
      Math.abs(at.position - last.position) < SAME_PLACE_SEC;
    const run: Run = {
      cause: stuck ? 'load' : cause,
      key: at.key,
      position: at.position,
      startedAt: this.now(),
      lastTryAt: this.now(),
      tries: 0,
      busy: false,
      shown: false,
      signalWasLost: false,
      reachable: false,
      broken: cause !== 'stall',
      reloads: 0,
      failedLoads: 0,
      lastClock: null,
      sound: 0,
      timers: {},
      tell,
    };
    this.run = run;
    run.timers.end = this.setTimer(() => this.giveUp(run), SIGNAL_WAIT_MS);
    if (cause === 'stall') this.show(run); // it is already silent for seconds
    else run.timers.show = this.setTimer(() => this.show(run), SHOW_AFTER_MS);
    void this.step(run, cause === 'resume');
    return verdict;
  }

  /** The signal may be back: try now. Only a hint, so it never makes the tries denser. */
  hint(): void {
    const run = this.run;
    if (run && !run.busy && this.now() - run.lastTryAt >= HINT_GAP_MS) void this.step(run, false);
  }

  /** The element failed during the wait. The next try sees it; it does not come sooner. */
  mediaError(): void {
    if (this.run) this.run.broken = true;
  }

  /** The listener chose another place in the song. */
  moveTo(position: number): void {
    if (!this.run) return;
    this.run.position = position;
    this.run.lastClock = null;
    this.run.sound = 0;
  }

  /** The element's clock moved. True when the song plays again and the wait is over. */
  clock(t: number): boolean {
    const run = this.run;
    if (!run) return false;
    const step = run.lastClock === null ? 0 : t - run.lastClock;
    run.lastClock = t;
    // A jump is a seek or a load, not sound.
    run.sound = step >= 0 && step < 3 ? run.sound + step : 0;
    const moved = Math.abs(t - run.sound - run.position) > LANDED_SEC;
    if (run.sound < (moved ? SOUND_ELSEWHERE_SEC : SOUND_SEC)) return false;
    if (run.reloads > 0) {
      const last = this.recovered;
      const same = !!last && last.key === run.key && Math.abs(run.position - last.position) < SAME_PLACE_SEC;
      this.recovered = { key: run.key, position: run.position, count: same ? last.count + 1 : 1 };
    }
    this.end(run, 'ended');
    this.deps.onResumed({ moved, position: run.position });
    return true;
  }

  /** Pause, another song, Stop. Gives the place, or null when nothing waited. */
  cancel(): number | null {
    const run = this.run;
    if (!run) return null;
    this.end(run, 'ended');
    return run.position;
  }

  private async step(run: Run, loadFirst: boolean): Promise<void> {
    if (this.run !== run || run.busy) return;
    this.clearTimer(run.timers.next);
    // By the wall clock: a phone freezes the page, and a wait that ended while it slept must not
    // start music when it wakes.
    if (this.now() - run.startedAt >= SIGNAL_WAIT_MS) return this.giveUp(run);
    run.busy = true;
    run.lastTryAt = this.now();
    try {
      if (!loadFirst && !(await this.serverAnswers(run))) return;
      if (this.run !== run) return;
      if (!loadFirst && run.cause === 'load' && !run.signalWasLost) return this.dead(run);
      if (!run.broken && this.deps.gettingData()) return;
      run.broken = false;
      run.reloads++;
      const result = await this.deps.reload(run.position);
      if (this.run !== run) return;
      if (result === 'blocked') {
        this.end(run, 'ended');
        this.deps.onBlocked(run.position);
      } else if (result === 'failed') {
        run.broken = true;
        if (!(await this.serverAnswers(run)) || this.run !== run) return;
        if (++run.failedLoads >= FAILED_LOADS) return this.dead(run);
        run.tries = 0;
      }
      // 'playing' and 'slow' say nothing yet: clock() ends the wait when there is sound.
    } finally {
      if (this.run === run) {
        run.busy = false;
        const delay = TRY_DELAYS_MS[Math.min(run.tries++, TRY_DELAYS_MS.length - 1)];
        run.timers.next = this.setTimer(() => void this.step(run, false), delay);
      }
    }
  }

  private async serverAnswers(run: Run): Promise<boolean> {
    const up = await this.deps.probe();
    if (this.run !== run) return false;
    run.reachable = up;
    if (!up) {
      run.signalWasLost = true;
      this.show(run);
    }
    return up;
  }

  private show(run: Run): void {
    if (this.run !== run || run.shown) return;
    run.shown = true;
    this.deps.onShow();
    run.tell('waiting');
  }

  private dead(run: Run): void {
    this.end(run, 'dead');
    this.deps.onDead(run.cause);
  }

  private giveUp(run: Run): void {
    if (this.run !== run) return;
    this.end(run, 'ended');
    this.deps.onGiveUp({ position: run.position, reachable: run.reachable });
  }

  private end(run: Run, verdict: 'dead' | 'ended'): void {
    this.run = null;
    this.clearTimer(run.timers.end);
    this.clearTimer(run.timers.next);
    this.clearTimer(run.timers.show);
    run.tell(verdict); // a no-op after 'waiting'
  }
}

/** The cause of a wait that a media `error` starts. Code 3 is a file that does not decode. */
export function causeOfMediaError(code: number | undefined, played: boolean): LossCause {
  return code !== 3 && (played || code === 2) ? 'media-error' : 'load';
}

/**
 * The wait ended with no sound. Never through the album: with no signal every next song fails too.
 * One song may be skipped, when the server answers and the song's host never sent a byte.
 */
export function afterSignalWait(s: {
  reachable: boolean;
  gotData: boolean;
  downloadedLater: boolean;
  skippedBefore: boolean;
}): 'downloaded' | 'skip' | 'stop' {
  if (s.downloadedLater) return 'downloaded';
  return s.reachable && !s.gotData && !s.skippedBefore ? 'skip' : 'stop';
}

/** The next available song of the list that `accept` takes, or -1. `wrap`: repeat all is on. */
export function laterTrackIndex<T extends { status?: string }>(
  tracks: readonly T[],
  current: number,
  accept: (track: T) => boolean,
  wrap = false
): number {
  const order = tracks.map((_, i) => i).slice(current + 1);
  if (wrap) order.push(...tracks.map((_, i) => i).slice(0, current));
  return order.find((i) => (!tracks[i].status || tracks[i].status === 'active') && accept(tracks[i])) ?? -1;
}
