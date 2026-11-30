'use client';

import { useMemo, type KeyboardEvent, type PointerEvent } from 'react';
import {
  DAY_HOURS,
  STATIONS,
  extremes,
  formatHeight,
  formatHour,
  heightAt,
  nextExtreme,
  riverAt,
  tideHeight,
  trend,
  type Station,
} from './model';
import { useTides } from './store';
import { TidesStyles } from './TidesStyles';

// ─── Curve ───────────────────────────────────────────────────────────────────

const W = 1000;
const H = 400;
const PAD_TOP = 74;
const PAD_BOTTOM = 62;
/** One scale for every station, so a smaller tide looks smaller. */
const MAX_FT = 5;

const yAt = (feet: number) => PAD_TOP + (1 - feet / MAX_FT) * (H - PAD_TOP - PAD_BOTTOM);
const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(3)}%`;

function curvePath(station: Station): string {
  const points: string[] = [];
  for (let h = 0; h <= DAY_HOURS; h += 0.2) {
    points.push(`${((h / DAY_HOURS) * W).toFixed(1)} ${yAt(heightAt(station, h)).toFixed(1)}`);
  }
  return `M${points.join('L')}`;
}

export function TideCurve() {
  const { station, hour, unit, setHour, nextHigh, nextLow, togglePlay } = useTides();
  const path = useMemo(() => curvePath(station), [station]);
  const marks = useMemo(() => extremes(station), [station]);
  const x = (hour / DAY_HOURS) * W;
  const height = heightAt(station, hour);

  const scrub = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    setHour(((e.clientX - box.left) / box.width) * DAY_HOURS);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 1 : 0.25;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') setHour(hour + step);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') setHour(hour - step);
    else if (e.key === 'Home') setHour(0);
    else if (e.key === 'End') setHour(DAY_HOURS);
    else if (e.key === 'h') nextHigh();
    else if (e.key === 'l') nextLow();
    else if (e.key === ' ') togglePlay();
    else return;
    e.preventDefault();
  };

  return (
    <div
      className="tides-curve"
      role="slider"
      tabIndex={0}
      aria-label={`Time of day at ${station.name}`}
      aria-valuemin={0}
      aria-valuemax={DAY_HOURS}
      aria-valuenow={Number(hour.toFixed(2))}
      aria-valuetext={`${formatHour(hour)}, ${formatHeight(height, unit)} ${unit}`}
      onKeyDown={onKeyDown}
      onPointerDown={e => {
        e.currentTarget.setPointerCapture(e.pointerId);
        scrub(e);
      }}
      onPointerMove={e => e.currentTarget.hasPointerCapture(e.pointerId) && scrub(e)}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
        <path d={`${path}L${W} ${H}L0 ${H}Z`} fill="var(--t-accent)" opacity="0.09" />
        <path d={`${path}L${W} ${H}L0 ${H}Z`} fill="var(--t-accent)" opacity="0.14" style={{ clipPath: `inset(0 ${pct(W - x, W)} 0 0)` }} />
        <path d={path} fill="none" stroke="var(--t-accent)" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        <line x1={x} x2={x} y1={yAt(height)} y2={H} stroke="var(--t-accent)" strokeWidth="1" vectorEffect="non-scaling-stroke" opacity="0.6" />
      </svg>
      {marks.map(m => {
        const side = m.hour / DAY_HOURS;
        return (
          <span
            key={m.hour}
            className="tides-mark"
            data-kind={m.kind}
            style={{
              left: pct(Math.min(0.955, Math.max(0.045, side)), 1),
              top: pct(yAt(m.height), H),
              // Step aside for the dot rather than sitting under it.
              opacity: Math.abs(m.hour - hour) < 1 ? 0 : 1,
              transition: 'opacity 180ms',
            }}
          >
            <b>{formatHeight(m.height, unit)}</b>
            {formatHour(m.hour)}
          </span>
        );
      })}
      <span className="tides-dot" style={{ left: pct(x, W), top: pct(yAt(height), H) }} />
    </div>
  );
}

export function TidesContent() {
  const { station, hour, unit, playing, togglePlay } = useTides();
  return (
    <div className="tides tides-main">
      <TidesStyles />
      <div className="tides-head">
        <div>
          <div className="tides-place">{station.name}</div>
          <div className="tides-sub">
            {formatHour(hour)}, {trend(station, hour)}
          </div>
        </div>
        <button type="button" className="tides-play" aria-pressed={playing} aria-label={playing ? 'Pause' : 'Play the day'} onClick={togglePlay}>
          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden fill="currentColor">
            {playing ? <path d="M2 1h3v10H2zM7 1h3v10H7z" /> : <path d="M2.5 1v10L11 6z" />}
          </svg>
          <span>{playing ? 'Pause' : 'Play the day'}</span>
        </button>
      </div>
      <div className="tides-height">
        {formatHeight(heightAt(station, hour), unit)}
        <small>{unit}</small>
      </div>
      <TideCurve />
      <div className="tides-hours" aria-hidden>
        {['00:00', '06:00', '12:00', '18:00', '24:00'].map(h => (
          <span key={h}>{h}</span>
        ))}
      </div>
    </div>
  );
}

// ─── Panels ──────────────────────────────────────────────────────────────────

export function StationList() {
  const { stationId, hour, unit, selectStation } = useTides();
  return (
    <div className="tides tides-stations" role="group" aria-label="Stations">
      <TidesStyles />
      {[...STATIONS].reverse().map(s => (
        <button key={s.id} type="button" aria-pressed={s.id === stationId} onClick={() => selectStation(s.id)}>
          <span>{s.name}</span>
          <span>{formatHeight(heightAt(s, hour), unit)}</span>
        </button>
      ))}
    </div>
  );
}

export function Reading() {
  const { station, hour, unit, nextHigh, nextLow, toggleUnit } = useTides();
  const high = nextExtreme(station, hour, 'high');
  const low = nextExtreme(station, hour, 'low');
  const rows: [string, string][] = [
    ['Height', `${formatHeight(heightAt(station, hour), unit)} ${unit}`],
    ['Next high', `${formatHour(high.hour)}, ${formatHeight(high.height, unit)} ${unit}`],
    ['Next low', `${formatHour(low.hour)}, ${formatHeight(low.height, unit)} ${unit}`],
    ['Upriver', `${station.mile} mi`],
    ['Behind the Battery', `${station.lag.toFixed(1)} h`],
  ];
  return (
    <div className="tides tides-read">
      <TidesStyles />
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <div className="tides-acts">
        <button type="button" onClick={nextHigh}>Go to next high</button>
        <button type="button" onClick={nextLow}>Go to next low</button>
        <button type="button" onClick={toggleUnit}>Show {unit === 'ft' ? 'meters' : 'feet'}</button>
      </div>
    </div>
  );
}

// ─── River ───────────────────────────────────────────────────────────────────

const RW = 360;
const RH = 560;
const TOP = { lat: 42.72, lon: -74.12 };
const LAT_SPAN = 2.09;
const LON_SPAN = 1.5;
const SEGMENTS = 64;

function project(lat: number, lon: number): [number, number] {
  return [78 + ((lon - TOP.lon) / LON_SPAN) * 560, 26 + ((TOP.lat - lat) / LAT_SPAN) * (RH - 56)];
}

// Rounded: server and browser disagree in the last digits of cos and exp.
const PINS = STATIONS.map(s => project(s.lat, s.lon).map(v => Math.round(v * 10) / 10) as [number, number]);
const LAST_MILE = STATIONS[STATIONS.length - 1].mile;

/** Catmull-Rom through the stations, so the river bends instead of kinking. */
function riverPoint(mile: number): [number, number] {
  const i = Math.max(0, Math.min(STATIONS.length - 2, STATIONS.findIndex(s => s.mile >= mile) - 1));
  const f = (mile - STATIONS[i].mile) / (STATIONS[i + 1].mile - STATIONS[i].mile);
  const p = [PINS[Math.max(0, i - 1)], PINS[i], PINS[i + 1], PINS[Math.min(PINS.length - 1, i + 2)]];
  const at = (k: 0 | 1) =>
    0.5 *
    (2 * p[1][k] +
      (p[2][k] - p[0][k]) * f +
      (2 * p[0][k] - 5 * p[1][k] + 4 * p[2][k] - p[3][k]) * f * f +
      (3 * p[1][k] - p[0][k] - 3 * p[2][k] + p[3][k]) * f * f * f);
  return [at(0), at(1)];
}

const RIVER = Array.from({ length: SEGMENTS }, (_, i) => {
  const from = (i / SEGMENTS) * LAST_MILE;
  const to = ((i + 1.25) / SEGMENTS) * LAST_MILE;
  const [x1, y1] = riverPoint(from);
  const [x2, y2] = riverPoint(Math.min(LAST_MILE, to));
  const mid = (from + to) / 2;
  // Wide at the harbor and the Tappan Zee, narrow through the Highlands.
  const width = 7 + 11 * Math.exp(-mid / 22) + 9 * Math.exp(-((mid - 30) ** 2) / 90) + 3 * Math.exp(-((mid - 100) ** 2) / 400);
  return { d: `M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`, width: Math.round(width * 100) / 100, ...riverAt(Math.min(LAST_MILE, mid)) };
});

export function RiverChart() {
  const { stationId, hour, unit, selectStation } = useTides();
  return (
    <div className="tides river">
      <TidesStyles />
      <svg viewBox={`0 0 ${RW} ${RH}`} role="group" aria-label="Stations on the Hudson River">
        <g strokeLinecap="round" opacity="0.16">
          {RIVER.map(seg => (
            <path key={seg.d} d={seg.d} stroke="var(--t-accent)" strokeWidth={seg.width} />
          ))}
        </g>
        <g strokeLinecap="round">
          {RIVER.map(seg => {
            const level = Math.min(1, Math.max(0, tideHeight(seg.range, seg.lag, hour) / seg.range));
            return (
              <path
                key={seg.d}
                d={seg.d}
                stroke={`color-mix(in oklch, var(--t-accent) ${(24 + 76 * level).toFixed(1)}%, var(--t-bg))`}
                strokeWidth={(seg.width * (0.22 + 0.78 * level)).toFixed(2)}
              />
            );
          })}
        </g>
        {STATIONS.map((s, i) => {
          const [x, y] = PINS[i];
          const pick = () => selectStation(s.id);
          return (
            <g
              key={s.id}
              className="river-stop"
              role="button"
              tabIndex={0}
              aria-pressed={s.id === stationId}
              aria-label={`${s.name}, ${formatHeight(heightAt(s, hour), unit)} ${unit}`}
              onClick={pick}
              onKeyDown={e => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                pick();
              }}
            >
              <rect x={x - 22} y={y - 22} width={200} height={44} fill="transparent" />
              <circle className="pin" cx={x} cy={y} r="4.5" />
              <text x={x + 24} y={y}>{s.name}</text>
              <text className="h" x={x + 24} y={y + 15}>{formatHeight(heightAt(s, hour), unit)} {unit}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
