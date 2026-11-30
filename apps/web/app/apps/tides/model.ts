/**
 * A small harmonic model of the tide on the Hudson River.
 *
 * The Hudson is tidal from the Battery to the dam at Troy, and high water
 * takes most of half a day to travel that far. Ranges and lags here are
 * rounded to show that shape over one sample day. Not for navigation.
 */

export interface Station {
  id: string;
  name: string;
  /** Miles upriver from the Battery. */
  mile: number;
  lat: number;
  lon: number;
  /** Mean range in feet, and hours its tide runs behind the Battery. */
  range: number;
  lag: number;
}

export const STATIONS: readonly Station[] = [
  { id: 'battery', name: 'The Battery', mile: 0, lat: 40.7, lon: -74.015, range: 4.5, lag: 0 },
  { id: 'tarrytown', name: 'Tarrytown', mile: 27, lat: 41.08, lon: -73.88, range: 3.4, lag: 1.7 },
  { id: 'west-point', name: 'West Point', mile: 51, lat: 41.39, lon: -73.955, range: 2.7, lag: 3.1 },
  { id: 'poughkeepsie', name: 'Poughkeepsie', mile: 75, lat: 41.7, lon: -73.945, range: 3.1, lag: 4.6 },
  { id: 'kingston', name: 'Kingston', mile: 91, lat: 41.92, lon: -73.965, range: 3.7, lag: 5.6 },
  { id: 'hudson', name: 'Hudson', mile: 117, lat: 42.255, lon: -73.805, range: 4.0, lag: 7.3 },
  { id: 'albany', name: 'Albany', mile: 145, lat: 42.645, lon: -73.748, range: 4.6, lag: 9.2 },
];

export const DAY_HOURS = 24;
export const FEET_TO_METERS = 0.3048;

const M2 = 12.4206;
const S2 = 12;
const K1 = 23.9345;

/** Height in feet above mean low water, for any range and lag. */
export function tideHeight(range: number, lag: number, hour: number): number {
  const t = hour - lag;
  const wave =
    0.86 * Math.cos((2 * Math.PI * (t - 2.4)) / M2) +
    0.12 * Math.cos((2 * Math.PI * (t - 1.1)) / S2) +
    0.15 * Math.cos((2 * Math.PI * (t - 7.5)) / K1);
  return range * (0.5 + 0.5 * wave);
}

export function heightAt(station: Station, hour: number): number {
  return tideHeight(station.range, station.lag, hour);
}

/** Interpolated range and lag anywhere along the river. */
export function riverAt(mile: number): { range: number; lag: number } {
  const next = STATIONS.findIndex(s => s.mile >= mile);
  if (next <= 0) return STATIONS[next === 0 ? 0 : STATIONS.length - 1];
  const a = STATIONS[next - 1];
  const b = STATIONS[next];
  const f = (mile - a.mile) / (b.mile - a.mile);
  return { range: a.range + (b.range - a.range) * f, lag: a.lag + (b.lag - a.lag) * f };
}

export interface Extreme {
  kind: 'high' | 'low';
  hour: number;
  height: number;
}

const extremesCache = new Map<string, Extreme[]>();

/** Highs and lows over the sample day, found by stepping and refining. */
export function extremes(station: Station): Extreme[] {
  const cached = extremesCache.get(station.id);
  if (cached) return cached;
  const step = 0.05;
  const out: Extreme[] = [];
  for (let h = step; h < DAY_HOURS - step; h += step) {
    const prev = heightAt(station, h - step);
    const here = heightAt(station, h);
    const next = heightAt(station, h + step);
    if (here > prev && here >= next) out.push({ kind: 'high', hour: h, height: here });
    if (here < prev && here <= next) out.push({ kind: 'low', hour: h, height: here });
  }
  extremesCache.set(station.id, out);
  return out;
}

/** The next high or low after `hour`, wrapping to the first of the day. */
export function nextExtreme(station: Station, hour: number, kind?: Extreme['kind']): Extreme {
  const all = extremes(station).filter(e => !kind || e.kind === kind);
  return all.find(e => e.hour > hour + 0.02) ?? all[0];
}

export function trend(station: Station, hour: number): 'rising' | 'falling' {
  return heightAt(station, hour + 0.05) >= heightAt(station, hour - 0.05) ? 'rising' : 'falling';
}

export function formatHour(hour: number): string {
  const total = Math.round(hour * 60) % (DAY_HOURS * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export type Unit = 'ft' | 'm';

export function formatHeight(feet: number, unit: Unit): string {
  const value = unit === 'm' ? feet * FEET_TO_METERS : feet;
  return value.toFixed(unit === 'm' ? 2 : 1);
}
