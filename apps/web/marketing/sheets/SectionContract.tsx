'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Command, Search } from 'hudsonkit/icons';
import { HudsonKitMark } from 'hudsonkit';
import { useTidesCommands } from '@/app/apps/tides/hooks';
import { formatHeight, formatHour, heightAt } from '@/app/apps/tides/model';
import { TidesStoreContext, createTidesStore, useTides } from '@/app/apps/tides/store';
import { Reading, StationList, TidesContent } from '@/app/apps/tides/views';
import { rove } from './_components/rove';
import { CodeText } from './_components/CodeText';

type Part = 'left' | 'inspector' | 'commands' | 'status';
type Surface = 'web' | 'macos' | 'ios';

const PARTS: { id: Part; code: string; note: string }[] = [
  { id: 'left', code: 'LeftPanel: StationList,', note: 'Navigation, on the left' },
  { id: 'inspector', code: 'Inspector: Reading,', note: 'Details, on the right' },
  { id: 'commands', code: 'useCommands: useTidesCommands,', note: 'Palette and agent actions' },
  { id: 'status', code: 'useStatus: useTidesStatus,', note: 'The line along the bottom' },
];

const SURFACES: { id: Surface; label: string; stack: string }[] = [
  { id: 'web', label: 'Web', stack: 'React' },
  { id: 'macos', label: 'macOS', stack: 'SwiftUI' },
  { id: 'ios', label: 'iOS', stack: 'SwiftUI' },
];

const REQUESTS: { say: string; run: string[] }[] = [
  { say: 'When is high water in Albany?', run: ['tides:station-albany', 'tides:next-high'] },
  { say: 'Show me the Battery in meters', run: ['tides:station-battery', 'tides:units'] },
  { say: 'Play the day at West Point', run: ['tides:station-west-point', 'tides:play'] },
];

export function SectionContract() {
  const [store] = useState(() => createTidesStore({ hour: 6.5 }));
  return (
    <TidesStoreContext.Provider value={store}>
      <Contract />
    </TidesStoreContext.Provider>
  );
}

function Contract() {
  const [on, setOn] = useState<Record<Part, boolean>>({ left: true, inspector: true, commands: true, status: true });
  const [hot, setHot] = useState<Part | null>(null);
  const [surface, setSurface] = useState<Surface>('web');
  const [palette, setPalette] = useState(false);
  const [log, setLog] = useState<{ said: string | null; calls: string[] }>({ said: null, calls: [] });
  const commands = useTidesCommands();
  const timers = useRef<number[]>([]);
  const { unit, stop, stationId } = useTides();
  const unitRef = useRef(unit);
  const commandsRef = useRef(commands);
  useEffect(() => {
    unitRef.current = unit;
    commandsRef.current = commands;
  });
  useEffect(
    () => () => {
      timers.current.forEach(id => window.clearTimeout(id));
      stop();
    },
    [stop],
  );

  // The page owns scroll; a demo that nobody can see should hold still.
  const frameRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => !entry.isIntersecting && stop());
    io.observe(el);
    return () => io.disconnect();
  }, [stop]);

  // The station list scrolls sideways in narrow shells; keep the choice in view.
  useEffect(() => {
    const list = frameRef.current?.querySelector<HTMLElement>('.hk-shell__left');
    const item = list?.querySelector<HTMLElement>("[aria-pressed='true']");
    if (!list || !item || list.scrollWidth <= list.clientWidth) return;
    const shift = item.getBoundingClientRect().left - list.getBoundingClientRect().left;
    list.scrollTo({ left: list.scrollLeft + shift - (list.clientWidth - item.offsetWidth) / 2 });
  }, [stationId, surface]);

  const cmdRef = useRef<HTMLButtonElement>(null);
  const closeAndReturn = () => {
    setPalette(false);
    cmdRef.current?.focus({ preventScroll: true });
  };

  const run = (id: string) => {
    setLog(l => ({ ...l, calls: [...l.calls, id] }));
    commandsRef.current.find(c => c.id === id)?.action();
  };

  const runOne = (id: string) => {
    setLog({ said: null, calls: [] });
    run(id);
  };

  const ask = (request: (typeof REQUESTS)[number]) => {
    timers.current.forEach(id => window.clearTimeout(id));
    stop();
    setPalette(false);
    setOn(o => ({ ...o, commands: true }));
    setLog({ said: request.say, calls: [] });
    // Asking for meters twice should not flip back to feet.
    const calls = request.run.filter(id => id !== 'tides:units' || unitRef.current === 'ft');
    timers.current = calls.map((id, i) => window.setTimeout(() => run(id), 450 + i * 700));
  };

  const stack = SURFACES.find(s => s.id === surface)?.stack;

  return (
    <section id="contract" className="hk-section hk-contract">
      <div className="hk-wrap">
        <div className="hk-split">
          <h2 className="hk-title">
            Apps own the work. <em>Hudson owns the workspace.</em>
          </h2>
          <p className="hk-lede">
            An app keeps its state and hands the shell a few parts. Switch a part off and the shell closes up around it. Everything in the app still works.
          </p>
        </div>

        <div className="hk-contract__grid">
          <div className="hk-code hk-contract__code">
            <div className="hk-code__head"><span>tides/index.tsx</span></div>
            <div className="hk-lines">
              <code><CodeText code="export const tidesApp: HudsonApp = {" /></code>
              <code className="in1">Provider: <CodeText code="TidesProvider," /></code>
              <code className="in1">slots: {'{'}</code>
              <code className="in2">Content: <CodeText code="TidesContent," /></code>
              {PARTS.slice(0, 2).map(p => <Line key={p.id} part={p} on={on[p.id]} onToggle={() => setOn(o => ({ ...o, [p.id]: !o[p.id] }))} onHot={setHot} />)}
              <code className="in1">{'}'},</code>
              <code className="in1">hooks: {'{'}</code>
              {PARTS.slice(2).map(p => (
                <Line
                  key={p.id}
                  part={p}
                  on={on[p.id]}
                  onToggle={() => {
                    setOn(o => ({ ...o, [p.id]: !o[p.id] }));
                    if (p.id === 'commands') setPalette(false);
                  }}
                  onHot={setHot}
                />
              ))}
              <code className="in1">{'}'},</code>
              <code>{'}'};</code>
            </div>
          </div>

          <div className="hk-contract__demo" ref={frameRef}>
            <div className="hk-demo" data-surface={surface}>
              <div
                className="hk-shell"
                data-surface={surface}
                data-hot={hot ?? undefined}
                data-left={on.left || undefined}
                data-inspector={on.inspector || undefined}
                data-status={on.status || undefined}
              >
                <div className="hk-shell__nav">
                  {surface === 'macos' && <span className="hk-lights" aria-hidden><i /><i /><i /></span>}
                  <span className="hk-shell__app">{surface !== 'macos' && <HudsonKitMark size={15} />}Tides</span>
                  <button
                    type="button"
                    ref={cmdRef}
                    className="hk-shell__cmd"
                    data-off={!on.commands || undefined}
                    disabled={!on.commands}
                    tabIndex={on.commands ? 0 : -1}
                    aria-expanded={palette}
                    onClick={() => setPalette(v => !v)}
                  >
                    <Command size={13} />
                    <span>Commands</span>
                  </button>
                </div>
                <div className="hk-shell__body">
                  <div className="hk-shell__left" inert={!on.left}><StationList /></div>
                  <div className="hk-shell__main"><TidesContent /></div>
                  <div className="hk-shell__right" inert={!on.inspector}><Reading /></div>
                  {palette && on.commands && (
                    <Palette
                      commands={commands}
                      onClose={() => setPalette(false)}
                      onEscape={closeAndReturn}
                      onRun={id => {
                        closeAndReturn();
                        runOne(id);
                      }}
                    />
                  )}
                </div>
                <div className="hk-shell__status"><Status /></div>
              </div>
            </div>

            <div className="hk-surfaces">
              <div className="hk-seg" role="radiogroup" aria-label="Platform">
                {SURFACES.map((s, i) => (
                  <button
                    key={s.id}
                    type="button"
                    role="radio"
                    aria-checked={s.id === surface}
                    tabIndex={s.id === surface ? 0 : -1}
                    onClick={() => setSurface(s.id)}
                    onKeyDown={e => {
                      const next = rove(e, i, SURFACES.length);
                      if (next !== null) setSurface(SURFACES[next].id);
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              <p>
                {surface === 'web'
                  ? 'Hudson on the web is React. These are the app’s real views.'
                  : `Hudson on ${surface === 'ios' ? 'iOS' : 'macOS'} is ${stack}. This preview is drawn in the browser.`}
              </p>
            </div>
          </div>

          <div className="hk-ask">
            <h3>Commands are actions, so agents can use them</h3>
            <div className="hk-ask__list">
              {REQUESTS.map(r => (
                <button key={r.say} type="button" onClick={() => ask(r)} aria-pressed={log.said === r.say}>
                  {r.say}
                </button>
              ))}
            </div>
            <p className="hk-ask__log" aria-live="polite">
              {log.calls.length > 0
                ? log.calls.map((id, i) => <code key={`${id}-${i}`}>{id}</code>)
                : log.said
                  ? 'Choosing a command'
                  : 'Pick a request to see which commands it calls. The requests are scripted; the commands are real.'}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function Line({ part, on, onToggle, onHot }: { part: (typeof PARTS)[number]; on: boolean; onToggle: () => void; onHot: (p: Part | null) => void }) {
  const [key, value] = part.code.split(': ');
  return (
    <button
      type="button"
      className="hk-line in2"
      role="switch"
      aria-checked={on}
      aria-label={`${key}: ${part.note}`}
      title={part.note}
      onClick={onToggle}
      onPointerEnter={() => onHot(part.id)}
      onPointerLeave={() => onHot(null)}
      onFocus={() => onHot(part.id)}
      onBlur={() => onHot(null)}
    >
      <code>{key}: <CodeText code={value} /></code>
      <span className="hk-switch" aria-hidden />
    </button>
  );
}

function Status() {
  const { station, hour, unit } = useTides();
  return (
    <>
      <span className="hk-live" aria-hidden />
      <span>{station.name}</span>
      <span>{formatHeight(heightAt(station, hour), unit)} {unit}</span>
      <span>{formatHour(hour)}</span>
    </>
  );
}

function Palette({ commands, onRun, onEscape, onClose }: { commands: { id: string; label: string }[]; onRun: (id: string) => void; onEscape: () => void; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => commands.filter(c => c.label.toLowerCase().includes(query.trim().toLowerCase())), [commands, query]);
  const active = Math.min(index, Math.max(0, matches.length - 1));

  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Once per opening. Playback re-renders this every frame and must not pull focus back.
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element;
      if (!root.current?.contains(target) && !target.closest('.hk-shell__cmd')) onCloseRef.current();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') setIndex(Math.min(matches.length - 1, active + 1));
    else if (e.key === 'ArrowUp') setIndex(Math.max(0, active - 1));
    else if (e.key === 'Enter' && matches[active]) onRun(matches[active].id);
    else if (e.key === 'Escape') onEscape();
    else return;
    e.preventDefault();
  };

  return (
    <div className="hk-palette" ref={root} role="dialog" aria-label="Commands">
      <label>
        <Search size={15} />
        <input
          ref={input}
          value={query}
          placeholder="Type a command"
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={matches[active] ? `${listId}-${active}` : undefined}
          onChange={e => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={onKeyDown}
        />
      </label>
      <ul id={listId} role="listbox" aria-label="Commands">
        {matches.map((c, i) => (
          <li
            key={c.id}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === active}
            onPointerMove={() => setIndex(i)}
            onClick={() => onRun(c.id)}
            ref={el => {
              if (i === active && el?.parentElement) {
                const list = el.parentElement;
                if (el.offsetTop < list.scrollTop) list.scrollTop = el.offsetTop;
                else if (el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = el.offsetTop + el.offsetHeight - list.clientHeight;
              }
            }}
          >
            {c.label}
            <code>{c.id}</code>
          </li>
        ))}
        {matches.length === 0 && <li className="hk-palette__none">No command matches “{query}”</li>}
      </ul>
    </div>
  );
}
