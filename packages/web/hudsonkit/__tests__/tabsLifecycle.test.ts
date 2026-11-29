import { describe, expect, it } from 'vitest';
import { createAwakeClock, planSleep, resolveTabLifecycle, type SleepCandidate } from '../src/workspace/tabs/lifecycle';

// ---------------------------------------------------------------------------
// HUD-016 §3–§4: the sleep policy and the awake clock, without a DOM.
// ---------------------------------------------------------------------------

const MIN = 60_000;

function tabs(n: number, over: Partial<SleepCandidate> = {}, spacing = MIN): SleepCandidate[] {
  // t0 is the oldest; each next tab was visible `spacing` later.
  return Array.from({ length: n }, (_, i) => ({ instanceId: `t${i}`, sleeps: true, held: false, lastVisible: i * spacing, ...over }));
}

describe('planSleep', () => {
  it('keeps everything while under the cap and inside idleMs', () => {
    expect(planSleep(tabs(10), 5 * MIN)).toEqual([]);
  });

  it('sleeps idle tabs outside the warm set, oldest first', () => {
    // 8 tabs last visible at 0..7 min; at 20 min all are idle (≥10 min); the newest 4 are warm.
    expect(planSleep(tabs(8), 20 * MIN)).toEqual(['t0', 't1', 't2', 't3']);
  });

  it('never idles a warm tab', () => {
    expect(planSleep(tabs(4), 600 * MIN)).toEqual([]);
  });

  it('enforces the cap even on warm tabs, least recently visible first', () => {
    const plan = planSleep(tabs(6, {}, 1), 10, { maxHiddenMounted: 3, warm: 10, maxPerRun: 10 });
    expect(plan).toEqual(['t0', 't1', 't2']);
  });

  it('sleeps at most maxPerRun tabs per run', () => {
    expect(planSleep(tabs(30), 2 * MIN)).toHaveLength(4);
    expect(planSleep(tabs(30), 2 * MIN, { maxPerRun: 20 })).toHaveLength(14); // 30 - 16
  });

  it('does not sleep held tabs or count them against the cap', () => {
    const held = tabs(20, { held: true });
    expect(planSleep(held, 600 * MIN)).toEqual([]);
    const mixed = [...tabs(16, { held: true }), ...tabs(16).map((t) => ({ ...t, instanceId: `f${t.instanceId}` }))];
    expect(planSleep(mixed, 0, { maxPerRun: 32 })).toEqual([]);
  });

  it('does not sleep tabs whose app does not opt in, but counts them against the cap', () => {
    const fixed = tabs(16, { sleeps: false });
    const sleepy = tabs(2).map((t) => ({ ...t, instanceId: `s${t.instanceId}`, lastVisible: 100 * MIN }));
    // 18 counted, cap 16: the two sleepable tabs go, even though they're newer.
    expect(planSleep([...fixed, ...sleepy], 100 * MIN)).toEqual(['st0', 'st1']);
    expect(planSleep(fixed, 600 * MIN)).toEqual([]);
  });

  it('gives warm places only to tabs that can sleep', () => {
    // Four newer non-sleeping tabs don't push the sleepable ones out of the warm set.
    const candidates = [...tabs(4), ...tabs(4, { sleeps: false }).map((t) => ({ ...t, instanceId: `n${t.instanceId}`, lastVisible: 50 * MIN }))];
    expect(planSleep(candidates, 60 * MIN)).toEqual([]);
  });

  it('meets the acceptance bound: 30 hidden tabs, no more than 16 stay mounted', () => {
    let mounted = tabs(30);
    for (let run = 0; run < 10; run += 1) {
      const out = new Set(planSleep(mounted, 30 * MIN + run * MIN));
      mounted = mounted.filter((t) => !out.has(t.instanceId));
    }
    expect(mounted.length).toBeLessThanOrEqual(16);
    expect(mounted.map((t) => t.instanceId)).toEqual(['t26', 't27', 't28', 't29']);
  });

  it('clamps bad options', () => {
    expect(resolveTabLifecycle({ warm: -2, maxPerRun: 0, sweepMs: 1 })).toMatchObject({ warm: 0, maxPerRun: 1, sweepMs: 1_000 });
    expect(resolveTabLifecycle({ idleMs: undefined }).idleMs).toBe(600_000);
  });
});

describe('createAwakeClock', () => {
  it('counts wall time while awake', () => {
    let t = 1_000;
    const clock = createAwakeClock(() => t);
    t += 30_000;
    expect(clock.now()).toBe(30_000);
  });

  it('stops while paused', () => {
    let t = 0;
    const clock = createAwakeClock(() => t);
    t = 10_000;
    clock.pause();
    t = 500_000;
    expect(clock.now()).toBe(10_000);
    clock.resume();
    t = 520_000;
    expect(clock.now()).toBe(30_000);
    expect(clock.paused).toBe(false);
  });

  it('does not count a long gap between reads, as after the machine slept', () => {
    let t = 0;
    const clock = createAwakeClock(() => t, { maxGapMs: 125_000 });
    t = 60_000;
    clock.now();
    t += 8 * 3_600_000; // lid closed overnight
    expect(clock.now()).toBe(60_000 + 125_000);
  });
});
