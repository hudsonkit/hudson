'use client';

// ---------------------------------------------------------------------------
// Runs the HUD-016 sleep policy for one TabArea: tracks when each tab was
// last visible on the awake clock, and puts hidden tabs to sleep when a tab
// is hidden, when a hold is released, and once per sweep.
// ---------------------------------------------------------------------------
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { TabsController } from './controller';
import { visibleGroups } from './layout';
import { createAwakeClock, planSleep, resolveTabLifecycle, type AwakeClock, type SleepCandidate, type TabLifecycleOptions } from './lifecycle';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export interface UseTabLifecycleInput {
  controller: TabsController;
  /** Tabs on screen right now. */
  visibleIds: ReadonlySet<string>;
  options?: TabLifecycleOptions;
  /** The tab that contains the focused element, if any. */
  focusedTab?: () => string | null;
  /** Injected for tests. */
  clock?: AwakeClock;
}

export function useTabLifecycle({ controller, visibleIds, options, focusedTab, clock: injected }: UseTabLifecycleInput): void {
  const clock = useMemo(() => injected ?? createAwakeClock(), [injected]);
  const opts = useMemo(
    () => resolveTabLifecycle(options),
    // Options usually arrive as an inline object; compare by value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [options?.warm, options?.idleMs, options?.maxHiddenMounted, options?.sweepMs, options?.maxPerRun],
  );
  const lastVisible = useRef(new Map<string, number>());
  const prevVisible = useRef<ReadonlySet<string>>(new Set());
  const latest = useRef({ controller, visibleIds, opts, focusedTab });
  const run = useRef(() => {});
  useIsomorphicLayoutEffect(() => {
    latest.current = { controller, visibleIds, opts, focusedTab };
  });

  useIsomorphicLayoutEffect(() => {
    run.current = () => {
      const { controller: c, visibleIds: shown, opts: o, focusedTab: focused } = latest.current;
      if (!c.ready) return;
      const now = clock.now();
      for (const id of shown) lastVisible.current.set(id, now);
      // Group actives that remount on their own (withMounted) can't sleep.
      const pinned = new Set(visibleGroups(c.state.ws.layout).map((g) => g.active).filter(Boolean) as string[]);
      const focusedId = focused?.() ?? null;
      const candidates: SleepCandidate[] = [];
      for (const id of c.state.mounted) {
        if (shown.has(id) || pinned.has(id)) continue;
        const instance = c.tab.instance(id);
        if (!instance) continue;
        if (!lastVisible.current.has(id)) lastVisible.current.set(id, now);
        candidates.push({
          instanceId: id,
          sleeps: c.apps.get(instance.appId)?.tab?.sleeps === true,
          held: id === focusedId || c.tab.holds(id).length > 0 || c.tab.awakeHolds(id).length > 0,
          lastVisible: lastVisible.current.get(id)!,
        });
      }
      for (const id of lastVisible.current.keys()) {
        if (!c.state.mounted.has(id)) lastVisible.current.delete(id);
      }
      const picked = planSleep(candidates, now, o);
      if (picked.length > 0) c.ops.sleep(picked);
    };
  }, [clock]);

  // A tab that just left the screen was visible until now.
  const visibleKey = [...visibleIds].sort().join('\n');
  useEffect(() => {
    const now = clock.now();
    for (const id of prevVisible.current) if (!visibleIds.has(id)) lastVisible.current.set(id, now);
    prevVisible.current = visibleIds;
    run.current();
    // visibleKey stands in for visibleIds by value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleKey, controller.holdsVersion, controller.ready, clock]);

  useEffect(() => {
    const timer = setInterval(() => run.current(), opts.sweepMs);
    return () => clearInterval(timer);
  }, [opts.sweepMs]);

  // The clock counts awake time only: it stops while the page is hidden.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => {
      if (document.visibilityState === 'hidden') clock.pause();
      else {
        clock.resume();
        run.current();
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [clock]);
}
