// ---------------------------------------------------------------------------
// Tab lifecycle (HUD-016 §1, §3, §4): the sleep policy and the awake clock.
//
// Both are pure, so they can be tested without a DOM. TabArea feeds the
// policy its hidden, mounted tabs and unmounts the ones it returns.
// ---------------------------------------------------------------------------

/** HUD-016 §1. `useTab().state` only ever sees the two mounted states. */
export type TabContentState = 'unloaded' | 'visible' | 'hidden' | 'sleeping';

/** Sleep policy settings for `<TabArea lifecycle={…}>` (HUD-016 §3). */
export interface TabLifecycleOptions {
  /** How many of the most recently visible hidden tabs are kept from idle sleep. Default 4. */
  warm?: number;
  /** Awake time a tab may stay hidden before it sleeps, if it is not warm. Default 10 minutes. */
  idleMs?: number;
  /** The most hidden, mounted tabs without a hold. Default 16. */
  maxHiddenMounted?: number;
  /** How often the policy runs on its own, in ms. Default 60 s. */
  sweepMs?: number;
  /** The most tabs one run puts to sleep. Default 4. */
  maxPerRun?: number;
}

export const DEFAULT_TAB_LIFECYCLE: Readonly<Required<TabLifecycleOptions>> = {
  warm: 4,
  idleMs: 10 * 60_000,
  maxHiddenMounted: 16,
  sweepMs: 60_000,
  maxPerRun: 4,
};

export function resolveTabLifecycle(options?: TabLifecycleOptions): Required<TabLifecycleOptions> {
  const o = { ...DEFAULT_TAB_LIFECYCLE, ...stripUndefined(options ?? {}) };
  return {
    warm: Math.max(0, Math.floor(o.warm)),
    idleMs: Math.max(0, o.idleMs),
    maxHiddenMounted: Math.max(0, Math.floor(o.maxHiddenMounted)),
    sweepMs: Math.max(1_000, o.sweepMs),
    maxPerRun: Math.max(1, Math.floor(o.maxPerRun)),
  };
}

/** One hidden, mounted tab, as the policy sees it. */
export interface SleepCandidate {
  instanceId: string;
  /** The tab's app declares `tab.sleeps: true`. */
  sleeps: boolean;
  /** The tab has a sleep hold (§4): work, holdAwake, focus. */
  held: boolean;
  /** Awake-clock time when the tab was last visible. */
  lastVisible: number;
}

/**
 * Which hidden tabs to put to sleep now (HUD-016 §3), least recently visible
 * first.
 *
 * - Held tabs never sleep and do not count against the cap.
 * - Idle: a sleepable tab hidden for `idleMs`, outside the warm set.
 * - Cap: while more than `maxHiddenMounted` tabs are hidden and mounted,
 *   the least recently visible sleepable tab sleeps, warm or not.
 * - At most `maxPerRun` tabs per run.
 *
 * The warm set is the `warm` most recently visible sleepable tabs. Tabs that
 * cannot sleep don't take a warm place they would not use.
 */
export function planSleep(
  candidates: readonly SleepCandidate[],
  now: number,
  options?: TabLifecycleOptions,
): string[] {
  const o = resolveTabLifecycle(options);
  const counted = candidates.filter((c) => !c.held);
  const sleepable = counted.filter((c) => c.sleeps).sort((a, b) => a.lastVisible - b.lastVisible);
  const warm = new Set(sleepable.slice(Math.max(0, sleepable.length - o.warm)).map((c) => c.instanceId));

  const picked = new Set<string>();
  // Cap first: oldest sleepable tabs until the count fits.
  let over = counted.length - o.maxHiddenMounted;
  for (const c of sleepable) {
    if (over <= 0) break;
    picked.add(c.instanceId);
    over -= 1;
  }
  // Then idle tabs outside the warm set.
  for (const c of sleepable) {
    if (!warm.has(c.instanceId) && now - c.lastVisible >= o.idleMs) picked.add(c.instanceId);
  }
  return sleepable.filter((c) => picked.has(c.instanceId)).slice(0, o.maxPerRun).map((c) => c.instanceId);
}

// --- awake clock --------------------------------------------------------------

/**
 * A clock that counts awake time only (HUD-016 §3). It stops while paused
 * (the page is hidden) and does not count a gap longer than `maxGapMs`
 * between two reads, which is what a machine that slept looks like.
 */
export interface AwakeClock {
  now(): number;
  pause(): void;
  resume(): void;
  readonly paused: boolean;
}

export function createAwakeClock(
  wall: () => number = Date.now,
  { maxGapMs = 2 * DEFAULT_TAB_LIFECYCLE.sweepMs + 5_000 }: { maxGapMs?: number } = {},
): AwakeClock {
  let awake = 0;
  let last = wall();
  let paused = false;
  const advance = () => {
    const t = wall();
    const delta = t - last;
    last = t;
    if (!paused && delta > 0) awake += Math.min(delta, maxGapMs);
  };
  return {
    now() {
      advance();
      return awake;
    },
    pause() {
      advance();
      paused = true;
    },
    resume() {
      advance();
      paused = false;
    },
    get paused() {
      return paused;
    },
  };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
