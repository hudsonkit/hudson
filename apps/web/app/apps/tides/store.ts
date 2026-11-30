'use client';

import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import { DAY_HOURS, STATIONS, nextExtreme, type Station, type Unit } from './model';

export interface TidesState {
  stationId: string;
  /** Hour of the sample day, 0 to 24. */
  hour: number;
  unit: Unit;
  playing: boolean;
}

export interface TidesActions {
  selectStation: (id: string) => void;
  setHour: (hour: number) => void;
  nextHigh: () => void;
  nextLow: () => void;
  toggleUnit: () => void;
  togglePlay: () => void;
  /** Starts playback, or leaves it running. */
  play: () => void;
  stop: () => void;
}

export interface TidesStore {
  get: () => TidesState;
  subscribe: (fn: () => void) => () => void;
  actions: TidesActions;
}

/** Hours of river time per second of playback. */
const PLAY_SPEED = 1.5;
const GLIDE_MS = 520;

const clampHour = (h: number) => Math.min(DAY_HOURS, Math.max(0, h));
export const stationById = (id: string): Station => STATIONS.find(s => s.id === id) ?? STATIONS[0];

export function createTidesStore(initial: Partial<TidesState> = {}): TidesStore {
  let state: TidesState = { stationId: 'kingston', hour: 9.25, unit: 'ft', playing: false, ...initial };
  const listeners = new Set<() => void>();
  let frame = 0;

  const set = (patch: Partial<TidesState>) => {
    state = { ...state, ...patch };
    listeners.forEach(fn => fn());
  };
  const halt = () => {
    cancelAnimationFrame(frame);
    frame = 0;
  };

  /** Move to an hour the way a hand would, easing out. */
  const glideTo = (target: number) => {
    halt();
    const from = state.hour;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      set({ hour: target, playing: false });
      return;
    }
    const start = performance.now();
    set({ playing: false });
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / GLIDE_MS);
      set({ hour: from + (target - from) * (1 - Math.pow(1 - p, 4)) });
      frame = p < 1 ? requestAnimationFrame(tick) : 0;
    };
    frame = requestAnimationFrame(tick);
  };

  const run = () => {
    let last = performance.now();
    const tick = (now: number) => {
      if (listeners.size === 0) {
        // Nobody is looking any more; don't spend frames on it.
        state = { ...state, playing: false };
        frame = 0;
        return;
      }
      const hour = state.hour + ((now - last) / 1000) * PLAY_SPEED;
      last = now;
      set({ hour: hour % DAY_HOURS });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  };

  const stop = () => {
    halt();
    if (state.playing) set({ playing: false });
  };

  const play = () => {
    if (state.playing) return;
    halt();
    set({ playing: true });
    run();
  };

  return {
    get: () => state,
    subscribe: fn => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    actions: {
      selectStation: id => set({ stationId: stationById(id).id }),
      setHour: hour => {
        halt();
        set({ hour: clampHour(hour), playing: false });
      },
      nextHigh: () => glideTo(nextExtreme(stationById(state.stationId), state.hour, 'high').hour),
      nextLow: () => glideTo(nextExtreme(stationById(state.stationId), state.hour, 'low').hour),
      toggleUnit: () => set({ unit: state.unit === 'ft' ? 'm' : 'ft' }),
      togglePlay: () => (state.playing ? stop() : play()),
      play,
      stop,
    },
  };
}

/** Tides and River Chart read the same river, so they share one store. */
export const sharedTidesStore = createTidesStore();

export const TidesStoreContext = createContext<TidesStore>(sharedTidesStore);

export function useTides() {
  const store = useContext(TidesStoreContext);
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  return useMemo(
    () => ({ ...state, station: stationById(state.stationId), ...store.actions }),
    [state, store.actions],
  );
}
