'use client';

import { useState } from 'react';
import { Check, Copy } from 'hudsonkit/icons';
import { rove } from './_components/rove';
import { CodeText } from './_components/CodeText';

const STEPS = [
  {
    id: 'install',
    label: 'Install',
    caption: 'Add the workspace layer without replacing the product code your team owns.',
    file: 'Terminal',
    code: `bun add hudsonkit`,
  },
  {
    id: 'define',
    label: 'Define',
    caption: 'Write the app contract: a provider, slots, and hooks around components you already have.',
    file: 'app/counter/index.tsx',
    code: `import type { HudsonApp } from 'hudsonkit';
import { CounterProvider, CounterContent } from './counter';
import { useCommands, useStatus } from './hooks';

export const counterApp: HudsonApp = {
  id: 'counter',
  name: 'Counter',
  mode: 'panel',
  Provider: CounterProvider,
  slots: { Content: CounterContent },
  hooks: { useCommands, useStatus },
};`,
  },
  {
    id: 'mount',
    label: 'Mount',
    caption: 'Hand the app to the shell. Navigation, panels, palette, and status arrive around it.',
    file: 'app/page.tsx',
    code: `'use client';

import { AppShell } from 'hudsonkit/app-shell';
import { counterApp } from './counter';

export default function Page() {
  return <AppShell app={counterApp} />;
}`,
  },
] as const;

export function SectionStart() {
  const [active, setActive] = useState(1);
  const [copied, setCopied] = useState(false);
  const step = STEPS[active];

  const select = (i: number) => {
    setActive(i);
    setCopied(false);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(step.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard blocked: the code stays selectable.
    }
  };

  return (
    <section id="start" className="hk-section hk-start">
      <div className="hk-wrap hk-start__grid">
        <div>
          <h2 className="hk-title">
            From product <em>spec</em> to working workspace.
          </h2>
          <p className="hk-lede">
            Your team owns the domain model, renderer, and interactions. Hudson provides the canvas, rails, commands, persistence, logging, and agent context around them.
          </p>
          <div className="hk-steps" role="tablist" aria-label="Getting started" aria-orientation="vertical">
            {STEPS.map((s, i) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                id={`start-tab-${s.id}`}
                aria-controls="start-panel"
                aria-selected={i === active}
                tabIndex={i === active ? 0 : -1}
                onClick={() => select(i)}
                onKeyDown={e => {
                  const next = rove(e, i, STEPS.length, 'vertical');
                  if (next !== null) select(next);
                }}
              >
                <strong>{s.label}</strong>
                <span>{s.caption}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="hk-code" role="tabpanel" id="start-panel" aria-labelledby={`start-tab-${step.id}`}>
          <div className="hk-code__head">
            <span>{step.file}</span>
            <button type="button" onClick={copy}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre key={step.id}>
            <code><CodeText code={step.code} /></code>
          </pre>
        </div>
      </div>
    </section>
  );
}
