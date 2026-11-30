/**
 * Styles for the tides views. Inlined through React's <style href> so the app
 * looks the same in the Next build, the standalone embed bundle and the
 * marketing page, none of which share a stylesheet.
 */
const CSS = `
.tides { --t-ink: var(--tides-ink, oklch(var(--foreground))); --t-ink-2: var(--tides-ink-2, oklch(var(--muted-foreground))); --t-line: var(--tides-line, oklch(var(--border))); --t-bg: var(--tides-bg, oklch(var(--card))); --t-accent: var(--tides-accent, var(--hud-accent)); font-family: var(--tides-font, var(--hud-font-body, inherit)); color: var(--t-ink); font-variant-numeric: tabular-nums; }
.tides button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
.tides :focus-visible { outline: 2px solid var(--t-accent); outline-offset: 2px; border-radius: 4px; }

.tides-main { display: flex; flex-direction: column; height: 100%; min-height: 0; padding: clamp(16px, 3cqw, 28px); box-sizing: border-box; container-type: size; }
.tides-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.tides-place { font-size: 15px; font-weight: 500; line-height: 1.3; }
.tides-sub { font-size: 12.5px; color: var(--t-ink-2); line-height: 1.5; }
.tides-height { font-size: clamp(38px, 11cqmin, 76px); line-height: 1; letter-spacing: -0.035em; font-weight: 350; margin-top: clamp(8px, 2.5cqh, 20px); white-space: nowrap; }
.tides-height small { font-size: 0.34em; letter-spacing: 0; margin-left: 0.28em; color: var(--t-ink-2); }
.tides-play { display: inline-flex !important; align-items: center; gap: 8px; height: 34px; padding: 0 13px 0 11px !important; border-radius: 17px; border: 1px solid var(--t-line) !important; font-size: 13px !important; transition: border-color 160ms, background-color 160ms; flex: none; }
.tides-play:hover { border-color: var(--t-accent) !important; }
.tides-play[aria-pressed='true'] { background: color-mix(in oklch, var(--t-accent) 12%, transparent); border-color: color-mix(in oklch, var(--t-accent) 45%, transparent) !important; }
.tides-play svg { color: var(--t-accent); }

.tides-curve { position: relative; flex: 1; min-height: 110px; margin-top: 12px; touch-action: pan-y; cursor: ew-resize; user-select: none; }
.tides-curve svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.tides-curve:focus-visible { outline-offset: 6px; }
.tides-mark { position: absolute; transform: translate(-50%, -100%); font-size: 11.5px; line-height: 1.25; color: var(--t-ink-2); text-align: center; pointer-events: none; padding-bottom: 8px; white-space: nowrap; }
.tides-mark b { display: block; font-weight: 500; color: var(--t-ink); }
.tides-mark[data-kind='low'] { transform: translate(-50%, 0); padding: 8px 0 0; }
.tides-dot { position: absolute; width: 15px; height: 15px; margin: -7.5px; border-radius: 50%; background: var(--t-accent); border: 3px solid var(--t-bg); box-shadow: 0 2px 8px oklch(0.3 0.06 250 / 0.28); pointer-events: none; }
.tides-hours { display: flex; justify-content: space-between; font-size: 11.5px; color: var(--t-ink-2); padding-top: 8px; border-top: 1px solid var(--t-line); }
@container (max-height: 300px) { .tides-mark { display: none; } }
@container (max-width: 380px) { .tides-mark { display: none; } .tides-play span { display: none; } .tides-play { padding: 0 11px !important; } }

.tides-stations { display: flex; flex-direction: column; padding: 6px; gap: 1px; }
.tides-stations button { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 6px; font-size: 13px; transition: background-color 140ms; }
.tides-stations button:hover { background: color-mix(in oklch, var(--t-ink) 5%, transparent); }
.tides-stations button[aria-pressed='true'] { background: color-mix(in oklch, var(--t-accent) 13%, transparent); }
.tides-stations span:last-child { color: var(--t-ink-2); font-size: 12px; }

.tides-read { padding: 16px; display: grid; gap: 12px; font-size: 13px; }
.tides-read dl { margin: 0; display: grid; gap: 9px; }
.tides-read dl > div { display: flex; justify-content: space-between; gap: 12px; }
.tides-read dt { color: var(--t-ink-2); }
.tides-read dd { margin: 0; font-weight: 500; }
.tides-acts { display: grid; gap: 6px; padding-top: 12px; border-top: 1px solid var(--t-line); }
.tides-acts button { height: 32px; padding: 0 11px; border-radius: 6px; border: 1px solid var(--t-line); transition: border-color 140ms, background-color 140ms; }
.tides-acts button:hover { border-color: var(--t-accent); background: color-mix(in oklch, var(--t-accent) 7%, transparent); }

.river { height: 100%; position: relative; container-type: size; overflow: hidden; }
.river svg { width: 100%; height: 100%; display: block; }
.river-stop { cursor: pointer; }
.river-stop text { font-size: 12.5px; fill: var(--t-ink); transition: fill 140ms; }
.river-stop .h { fill: var(--t-ink-2); font-size: 11.5px; }
.river-stop circle.pin { fill: var(--t-bg); stroke: var(--t-ink-2); stroke-width: 1.5; transition: r 200ms cubic-bezier(.16,1,.3,1), stroke 140ms; }
.river-stop:hover circle.pin { stroke: var(--t-accent); r: 6px; }
.river-stop[aria-pressed='true'] circle.pin { stroke: var(--t-accent); stroke-width: 5; r: 6.5px; }
.river-stop[aria-pressed='true'] text:not(.h) { font-weight: 600; }
.river-stop:focus-visible { outline: none; }
.river-stop:focus-visible circle.pin { stroke: var(--t-accent); stroke-width: 5; }
`;

export function TidesStyles() {
  return (
    <style href="hudson-tides" precedence="default">
      {CSS}
    </style>
  );
}
