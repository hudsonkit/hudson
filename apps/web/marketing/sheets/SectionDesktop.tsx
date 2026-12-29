'use client';

import { useState } from 'react';
import { activateTab, createLayout, locateTab, moveTab, type LayoutPlacement } from 'hudsonkit/workspace';
import { BookOpen, Pencil } from 'hudsonkit/icons';
import { heightAt, STATIONS } from '@/app/apps/tides/model';
import { REPOSITORY_URL } from '@/site/seo';
import { rove } from './_components/rove';

const placements = [
  { label: 'Tabs', target: { kind: 'group', group: 'home' } },
  { label: 'Split', target: { kind: 'split', group: 'home', edge: 'right' } },
  { label: 'Dock below', target: { kind: 'dock', dock: 'bottom' } },
] as const satisfies ReadonlyArray<{ label: string; target: LayoutPlacement }>;

function place(layout: ReturnType<typeof createLayout>, index: number) {
  // The two panes have stable IDs. Only a split needs a second ID for its parent.
  let id = 0;
  return moveTab(layout, 'draft', placements[index].target, () => 'pane-' + ++id);
}

const kingston = STATIONS.find(s => s.id === 'kingston')!;
const curve = Array.from({ length: 97 }, (_, i) =>
  (i ? 'L' : 'M') + i * 4 + ' ' + (66 - 14 * heightAt(kingston, i / 4)).toFixed(2),
).join(' ');

export function SectionDesktop() {
  const [layout, setLayout] = useState(() => place(createLayout(() => 'home', ['preview', 'draft']), 1));
  const [draft, setDraft] = useState('The tide is coming in. A heron waits at the edge of the reeds.');
  const editor = locateTab(layout, 'draft')!;
  const selected = editor.dock ? 2 : editor.group.id === 'home' ? 0 : 1;
  const tabs = selected === 0;
  const edit = editor.group.active === 'draft';

  return (
    <section id="desktop" className="hk-section">
      <div className="hk-wrap hk-desktop">
        <div className="hk-desktop__intro">
          <h2 className="hk-title">Move the tab.<br />Keep the <em>draft.</em></h2>
          <p className="hk-lede">
            Edit the field note, then move it beside the preview or dock it below.
            HudsonKit moves the tab without restarting the editor.
          </p>
          <p className="hk-desktop__detail">
            On Mac, Scout Daily can reopen the same workspace in Rune or Electron.
            When you switch, Scout restores your layout and drafts and reconnects
            to running terminals.
          </p>
          <a href={REPOSITORY_URL + '/tree/main/packages/web/hudsonkit#moving-tabs'}>Build with tabs and docks ↗</a>
        </div>

        <div className="hk-notebook" data-layout={placements[selected].target.kind}>
          <div className="hk-notebook__bar">
            <span>Field notes</span>
            <div className="hk-seg" role="radiogroup" aria-label="Note layout">
              {placements.map(({ label }, i) => (
                <button
                  key={label} type="button" role="radio" aria-checked={i === selected}
                  tabIndex={i === selected ? 0 : -1}
                  onClick={() => setLayout(current => place(current, i))}
                  onKeyDown={e => {
                    const next = rove(e, i, placements.length);
                    if (next !== null) setLayout(current => place(current, next));
                  }}
                >{label}</button>
              ))}
            </div>
          </div>
          <div className="hk-notebook__panes">
            <div className="hk-notebook__label">
              {tabs
                ? <button type="button" aria-pressed={!edit} onClick={() => setLayout(activateTab(layout, 'preview'))}><BookOpen size={15} />Preview</button>
                : <span><BookOpen size={15} />Preview</span>}
            </div>
            <div className="hk-notebook__label">
              {tabs
                ? <button type="button" aria-pressed={edit} onClick={() => setLayout(activateTab(layout, 'draft'))}><Pencil size={15} />Draft</button>
                : <span><Pencil size={15} />Draft</span>}
            </div>
            <article className="hk-notebook__page" hidden={tabs && edit} aria-label="Field note preview">
              <div>Hudson River · Mile&nbsp;{kingston.mile}</div>
              <h3>{kingston.name}</h3>
              <p>{draft}</p>
              <svg viewBox="0 0 384 76" preserveAspectRatio="none" aria-hidden>
                <path d={curve + ' L384 76 H0Z'} fill="currentColor" opacity=".12" />
                <path d={curve} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
              </svg>
            </article>
            <textarea
              aria-label="Field note draft" hidden={tabs && !edit}
              value={draft} onChange={e => setDraft(e.target.value)}
              placeholder="Write a field note…" spellCheck={false}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
