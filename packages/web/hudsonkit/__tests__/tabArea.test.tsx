import React, { createRef, useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformProvider } from '../src/platform/PlatformContext';
import { WEB_ADAPTER } from '../src/platform/defaults';
import { createElectronAdapter } from '../src/platform/electron';
import type { PlatformActivityBridge } from '../src/types/activity';
import type { HudsonApp } from '../src/types/app';
import type { TabWorkspaceState } from '../src/types/tabs';
import { useTab, type TabsHandle } from '../src/workspace/tabs/controller';
import { createLayout } from '../src/workspace/tabs/layout';
import { createMemoryTabStore } from '../src/workspace/tabs/store';
import { TabArea } from '../src/workspace/tabs/TabArea';
import { TabShell } from '../src/workspace/tabs/TabShell';

// ---------------------------------------------------------------------------
// TabArea + controller (HUD-015 step 4): lazy mount, stable content across
// moves, held work, onClose, reopen, reuse, restore, commands, keyboard.
// ---------------------------------------------------------------------------

const mounts: string[] = [];
const closes: string[] = [];

function CounterContent() {
  const tab = useTab();
  const [count, setCount] = useState(0);
  const label = (tab.params as { label?: string } | undefined)?.label ?? 'counter';
  const { setTitle, onClose, instanceId } = tab;
  useEffect(() => {
    mounts.push(instanceId);
  }, [instanceId]);
  useEffect(() => setTitle(label), [label, setTitle]);
  useEffect(() => onClose(() => closes.push(instanceId)), [instanceId, onClose]);
  return (
    <button type="button" onClick={() => setCount((c) => c + 1)}>
      {label}:{count}:{tab.visible ? 'visible' : 'hidden'}
    </button>
  );
}

function HoldContent() {
  const { holdWork } = useTab();
  useEffect(() => holdWork('The recording'), [holdWork]);
  return <div>holding</div>;
}

function makeApp(id: string, Content: React.FC, tab?: HudsonApp['tab']): HudsonApp {
  return {
    id,
    name: id,
    mode: 'panel',
    multiInstance: 'spawnable',
    tab,
    Provider: ({ children }) => <>{children}</>,
    slots: { Content },
    hooks: { useCommands: () => [], useStatus: () => ({ label: 'READY', color: 'emerald' }) },
  };
}

const counterApp = makeApp('counter', CounterContent, {
  reuseKey: (p) => (p as { label?: string } | undefined)?.label ?? null,
  activityRef: (p) => ((p as { rec?: string } | undefined)?.rec ? { kind: 'recording', id: (p as { rec: string }).rec } : null),
});
const holdApp = makeApp('hold', HoldContent);
const apps = [counterApp, holdApp];

let seq = 0;
const newInstanceId = (appId: string) => `${appId}-${++seq}`;

function renderArea(props: Partial<React.ComponentProps<typeof TabArea>> = {}) {
  const ref = createRef<TabsHandle>();
  const utils = render(
    <div style={{ width: 1200, height: 800 }}>
      <TabArea
        ref={ref}
        apps={apps}
        newInstanceId={newInstanceId}
        initialTabs={[
          { appId: 'counter', params: { label: 'one' } },
          { appId: 'counter', params: { label: 'two' } },
          { appId: 'counter', params: { label: 'three' } },
        ]}
        {...props}
      />
    </div>,
  );
  return { ref, ...utils };
}

const tabNames = () => screen.queryAllByRole('tab').map((t) => t.getAttribute('aria-label')!.split(',')[0]);

function dragData() {
  const data = new Map<string, string>();
  return {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    get types() { return [...data.keys()]; },
    setData: (type: string, value: string) => { data.set(type, value); },
    getData: (type: string) => data.get(type) ?? '',
  };
}

function dragEvent(type: string, target: Element, dataTransfer: ReturnType<typeof dragData>, clientX = 390, clientY = 150) {
  return fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY }), { dataTransfer }));
}

function tabButton(container: HTMLElement, id: string) {
  return container.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
}

async function startDrag(button: HTMLElement, dataTransfer = dragData()) {
  dragEvent('dragstart', button, dataTransfer);
  await waitFor(() => expect(button.closest('[data-tab-area]')?.querySelector('[data-tab-drop-group]')).toBeInTheDocument());
  return dataTransfer;
}

function clickClose(title: string) {
  const close = screen.getByRole('button', { name: `Close ${title}` });
  fireEvent.pointerDown(close, { button: 0 });
  // A mouse press normally focuses the button before dispatching click.
  if (fireEvent.mouseDown(close)) close.focus();
  fireEvent.click(close);
}

beforeEach(() => {
  mounts.length = 0;
  closes.length = 0;
  seq = 0;
  // jsdom has no layout; give every element a box so tab content gets placed.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, toJSON: () => ({}),
  } as DOMRect);
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1200 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('TabArea', () => {
  it('opens the seed tabs and mounts only the active one (lazy restore)', () => {
    renderArea();
    expect(tabNames()).toEqual(['one', 'counter', 'counter']);
    expect(mounts).toEqual(['counter-1']);
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', 'one');
  });

  it('mounts a tab on first focus and keeps the previous one mounted but hidden', () => {
    renderArea();
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    expect(mounts).toEqual(['counter-1', 'counter-2']);
    expect(screen.getByText('one:0:hidden')).toBeInTheDocument();
    expect(screen.getByText('two:0:visible')).toBeInTheDocument();
  });

  it('keeps tab state when a tab moves to a split or a dock (no remount)', () => {
    const { ref } = renderArea();
    fireEvent.click(screen.getByText('one:0:visible'));
    fireEvent.click(screen.getByText('one:1:visible'));
    act(() => ref.current!.move('counter-1', 'right'));
    act(() => ref.current!.move('counter-1', { dock: 'bottom' }));
    expect(screen.getByText('one:2:visible')).toBeInTheDocument();
    expect(mounts.filter((id) => id === 'counter-1')).toHaveLength(1);
    expect(closes).toEqual([]);
  });

  it('moves to a final group index and inserts newly opened tabs at that index', () => {
    const { ref } = renderArea();
    const tabs = () => ref.current!.tabs.map(tab => tab.instanceId);
    const group = ref.current!.tabs[0]!.group;
    act(() => ref.current!.move('counter-1', { group, index: 1 }));
    expect(tabs()).toEqual(['counter-2', 'counter-1', 'counter-3']);
    expect(ref.current!.tabs.find(tab => tab.active)?.instanceId).toBe('counter-1');

    act(() => { ref.current!.open({ appId: 'counter' }, { placement: { group, index: 0 } }); });
    expect(tabs()).toEqual(['counter-4', 'counter-2', 'counter-1', 'counter-3']);
  });

  it('moves immediately after a peer regardless of which side the source starts on', () => {
    const { ref } = renderArea();
    const tabs = () => ref.current!.tabs.map(tab => tab.instanceId);
    act(() => ref.current!.move('counter-1', { beside: 'counter-2' }));
    expect(tabs()).toEqual(['counter-2', 'counter-1', 'counter-3']);
    act(() => ref.current!.move('counter-3', { beside: 'counter-2' }));
    expect(tabs()).toEqual(['counter-2', 'counter-3', 'counter-1']);
    act(() => ref.current!.move('counter-3', { beside: 'counter-2' }));
    expect(tabs()).toEqual(['counter-2', 'counter-3', 'counter-1']);
  });

  it('ignores stale explicit move targets while fresh opens retain the focused-group fallback', () => {
    const { ref } = renderArea();
    const group = ref.current!.tabs[0]!.group;
    act(() => ref.current!.move('counter-2', { dock: 'bottom' }));
    act(() => ref.current!.focus('counter-1'));
    const untouched = ref.current!.tabs;
    act(() => {
      ref.current!.move('counter-2', { group: 'removed-group', index: 0 });
      ref.current!.move('counter-2', { beside: 'closed-tab', split: 'right' });
      ref.current!.move('counter-2', { beside: 'closed-tab' });
      ref.current!.move('counter-1', { beside: 'counter-2', split: 'right' });
    });
    expect(ref.current!.tabs).toBe(untouched);

    act(() => {
      ref.current!.open({ appId: 'counter' }, { placement: { group: 'removed-group', index: 0 } });
      ref.current!.open({ appId: 'counter' }, { placement: { beside: 'closed-tab' } });
    });
    expect(ref.current!.tabs.filter(tab => tab.group === group).map(tab => tab.instanceId))
      .toEqual(['counter-1', 'counter-3', 'counter-4', 'counter-5']);
  });

  it('reorders through the strip and only previews the current valid destination', async () => {
    const { container, ref } = renderArea();
    const source = tabButton(container, 'counter-1');
    const strip = within(container).getByRole('tablist');
    const data = await startDrag(source);
    const edge = container.querySelector('[data-tab-dock-target="right"]')!;
    dragEvent('dragover', edge, data);
    expect(edge).toHaveAttribute('data-drop-active');

    dragEvent('dragover', strip, data, 5);
    expect(container.querySelector('[data-tab-insert-marker]')).toBeNull();
    expect(edge).not.toHaveAttribute('data-drop-active');
    const body = container.querySelector('[data-tab-drop-group]')!;
    dragEvent('dragover', body, data, 200);
    expect(container.querySelector('[data-tab-drop-preview]')).toBeNull();

    source.focus();
    dragEvent('dragover', strip, data);
    expect(container.querySelectorAll('[data-tab-insert-marker]')).toHaveLength(1);
    dragEvent('drop', strip, data);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter-2', 'counter-3', 'counter-1']);
    expect(source).toHaveFocus();
    expect(source).toHaveAttribute('aria-selected', 'true');
    expect(container.querySelector('[data-tab-insert-marker]')).toBeNull();

    dragEvent('drop', strip, data, 5);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter-2', 'counter-3', 'counter-1']);
  });

  it.each(['stationary', 'moved', 'fresh hover'] as const)('handles a %s strip drop after the hovered peer closes', async (release) => {
    const { container, ref } = renderArea();
    const strip = within(container).getByRole('tablist');
    const sibling = tabButton(container, 'counter-2');
    const source = tabButton(container, 'counter-3');
    act(() => ref.current!.focus('counter-2'));
    sibling.focus();
    const data = await startDrag(source);
    dragEvent('dragover', strip, data, 5);
    expect(container.querySelector('[data-tab-insert-marker]')).toBeInTheDocument();

    act(() => ref.current!.close('counter-1'));
    expect(container.querySelector('[data-tab-insert-marker]')).toBeNull();
    if (release === 'fresh hover') {
      dragEvent('dragover', strip, data, 5);
      expect(container.querySelector('[data-tab-insert-marker]')).toBeInTheDocument();
    }
    dragEvent('drop', strip, data, release === 'moved' ? 6 : 5);

    const stayed = release === 'stationary';
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(stayed
      ? ['counter-2', 'counter-3'] : ['counter-3', 'counter-2']);
    expect(stayed ? sibling : source).toHaveAttribute('aria-selected', 'true');
    if (stayed) expect(sibling).toHaveFocus();
    expect(container.querySelector('[data-tab-insert-marker], [data-tab-drop-preview], [data-tab-dock-target]')).toBeNull();
  });

  it.each(['right', 'bottom'] as const)('drags to the %s dock and back without losing editor focus or state', async (dock) => {
    const editor = makeApp('editor', () => <textarea aria-label="Editor" defaultValue="draft" />);
    const { container, ref } = renderArea({ apps: [...apps, editor], initialTabs: [{ appId: 'editor' }, { appId: 'counter' }] });
    const source = tabButton(container, 'editor-1');
    const input = within(container).getByRole<HTMLTextAreaElement>('textbox');
    input.focus();
    input.setSelectionRange(1, 4);
    fireEvent.mouseDown(source, { button: 0 });
    source.focus(); // Native pointer-down focuses the tab before dragstart.
    const data = await startDrag(source);
    const target = container.querySelector(`[data-tab-dock-target="${dock}"]`)!;
    dragEvent('drop', target, data);

    const dockPane = container.querySelector<HTMLElement>(`[data-dock="${dock}"]`)!;
    const dockTab = tabButton(dockPane, 'editor-1');
    expect(dockTab).toHaveAttribute('aria-selected', 'true');
    expect(within(container).getByRole('textbox')).toBe(input);
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4]);

    const mainTab = tabButton(container, 'counter-2');
    const strip = mainTab.closest('[role="tablist"]')!;
    const back = await startDrag(dockTab);
    dragEvent('drop', strip, back, 5);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['editor-1', 'counter-2']);
    expect(container.querySelector(`[data-dock="${dock}"]`)).toBeNull();
    expect(within(container).getByRole('textbox')).toBe(input);
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4]);
  });

  it('splits at a group edge and rejoins at the center without previewing a lone tab’s own edge', async () => {
    const { container, ref } = renderArea();
    const source = tabButton(container, 'counter-1');
    const main = source.closest<HTMLElement>('[data-tab-group]')!.dataset.tabGroup!;
    const groupBody = (group: string) => container.querySelector(`[data-tab-drop-group="${group}"]`)!;
    const outward = await startDrag(source);
    dragEvent('dragover', groupBody(main), outward, 3);
    expect(container.querySelector('[data-tab-drop-preview="left"]')).toBeInTheDocument();
    dragEvent('drop', groupBody(main), outward, 3);
    const split = ref.current!.tabs.find(tab => tab.instanceId === 'counter-1')!.group;
    expect(split).not.toBe(main);

    const inward = await startDrag(tabButton(container, 'counter-1'));
    dragEvent('dragover', groupBody(split), inward, 3);
    expect(container.querySelector('[data-tab-drop-preview]')).toBeNull();
    dragEvent('dragover', groupBody(main), inward, 200);
    expect(container.querySelector('[data-tab-drop-preview="center"]')).toBeInTheDocument();
    dragEvent('drop', groupBody(main), inward, 200);
    expect(ref.current!.tabs.map(tab => tab.group)).toEqual([main, main, main]);
    expect(mounts.filter(id => id === 'counter-1')).toHaveLength(1);
  });

  it('rejects foreign drags even when both workspaces contain the same tab IDs', async () => {
    const options = { newInstanceId: (appId: string) => appId, initialTabs: [{ appId: 'counter' }, { appId: 'hold' }] };
    const first = renderArea(options);
    const second = renderArea(options);
    const foreign = await startDrag(tabButton(first.container, 'counter'));
    const local = await startDrag(tabButton(second.container, 'counter'));
    const strip = within(second.container).getByRole('tablist');
    expect(dragEvent('dragover', strip, foreign)).toBe(true);
    expect(second.container.querySelector('[data-tab-insert-marker]')).toBeNull();
    dragEvent('drop', strip, foreign);
    expect(second.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter', 'hold']);
    dragEvent('drop', strip, local);
    expect(second.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['hold', 'counter']);
    expect(first.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter', 'hold']);
  });

  it('invalidates a drag when the controller changes window with the same group and tab IDs', async () => {
    const ref = createRef<TabsHandle>();
    const initialTabs = [{ appId: 'counter' }, { appId: 'hold' }];
    const area = (windowId: string) => (
      <TabArea ref={ref} apps={apps} storeKey={{ windowId }} initialTabs={initialTabs}
        newGroupId={() => 'same-group'} newInstanceId={appId => appId} />
    );
    const { container, rerender } = render(area('one'));
    const data = await startDrag(tabButton(container, 'counter'));
    rerender(area('two'));
    const strip = within(container).getByRole('tablist');
    expect(container.querySelector('[data-tab-drop-group]')).toBeNull();
    dragEvent('drop', strip, data);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter', 'hold']);
  });

  it('clears the gesture on Escape, including before the delayed drop targets mount', async () => {
    const { container, ref } = renderArea();
    const source = tabButton(container, 'counter-1');
    const strip = within(container).getByRole('tablist');
    const early = dragData();
    dragEvent('dragstart', source, early);
    fireEvent.keyDown(source, { key: 'Escape' });
    const next = await startDrag(source);
    dragEvent('drop', strip, early);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter-1', 'counter-2', 'counter-3']);

    dragEvent('dragover', strip, next);
    expect(container.querySelector('[data-tab-insert-marker]')).toBeInTheDocument();
    fireEvent.keyDown(source, { key: 'Escape' });
    expect(container.querySelector('[data-tab-drop-group]')).toBeNull();
    expect(container.querySelector('[data-tab-insert-marker]')).toBeNull();
    dragEvent('drop', strip, next);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter-1', 'counter-2', 'counter-3']);
  });

  it('allows a neighboring tab to close during a drag and rejects a closed and reopened source', async () => {
    const { container, ref } = renderArea();
    const source = tabButton(container, 'counter-2');
    const strip = within(container).getByRole('tablist');
    const data = await startDrag(source);
    act(() => ref.current!.close('counter-1'));
    dragEvent('drop', strip, data);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter-3', 'counter-2']);

    const stale = await startDrag(source);
    act(() => {
      ref.current!.close('counter-2');
      ref.current!.reopen();
    });
    expect(container.querySelector('[data-tab-drop-group]')).toBeNull();
    dragEvent('drop', strip, stale, 5);
    expect(ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['counter-3', 'counter-2']);
  });

  it('closes, focuses the right neighbour, and runs onClose once', () => {
    renderArea();
    clickClose('one');
    expect(tabNames()).toEqual(['two', 'counter']);
    expect(screen.getByRole('tab', { selected: true, name: 'two' })).toHaveFocus();
    expect(closes).toEqual(['counter-1']);
  });

  it('leaves a composer focused when a background tab closes', () => {
    const composer = makeApp('composer', () => <input defaultValue="draft" />);
    renderArea({ apps: [...apps, composer], initialTabs: [{ appId: 'composer' }, { appId: 'counter' }] });
    const input = screen.getByRole('textbox');
    input.focus();
    clickClose('counter');
    expect(tabNames()).toEqual(['composer']);
    expect(input).toHaveFocus();
    expect(input).toHaveValue('draft');
  });

  it('returns to the strip when the editor that held focus closes', () => {
    const editor = makeApp('editor', () => <input />);
    renderArea({ apps: [...apps, editor], initialTabs: [{ appId: 'editor' }, { appId: 'counter' }] });
    screen.getByRole('textbox').focus();
    clickClose('editor');
    expect(screen.getByRole('tab', { selected: true })).toHaveFocus();
  });

  it('returns to the main strip when the focused split closes', () => {
    const { ref } = renderArea();
    act(() => ref.current!.move('counter-1', 'right'));
    const tab = screen.getByRole('tab', { name: 'one' });
    tab.focus();
    act(() => ref.current!.close('counter-1'));
    expect(screen.getByRole('tab', { selected: true, name: 'two' })).toHaveFocus();
  });

  it('respects a newly mounted pane that takes focus', () => {
    const editor = makeApp('editor', () => <input autoFocus />);
    renderArea({ apps: [...apps, editor], initialTabs: [{ appId: 'counter' }, { appId: 'editor' }] });
    const tab = screen.getByRole('tab', { selected: true });
    tab.focus();
    fireEvent.keyDown(tab, { key: 'Delete' });
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('does not run onClose on unmount', () => {
    const { unmount } = renderArea();
    unmount();
    expect(closes).toEqual([]);
  });

  it('asks before closing a tab that holds work', () => {
    const { ref } = renderArea({ initialTabs: [{ appId: 'hold' }, { appId: 'counter' }] });
    const tab = screen.getByRole('tab', { selected: true });
    tab.focus();
    act(() => ref.current!.close('hold-1'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('The recording will stop.');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(tabNames()).toContain('hold');
    expect(tab).toHaveFocus();
    act(() => ref.current!.close('hold-1'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Close tab' }));
    expect(tabNames()).not.toContain('hold');
    expect(screen.getByRole('tab', { selected: true })).toHaveFocus();
    expect(ref.current!.heldWork()).toEqual([]);
  });

  it('reports held work for a native quit prompt', () => {
    const { ref } = renderArea({ initialTabs: [{ appId: 'hold', title: 'Mic' }] });
    expect(ref.current!.heldWork()).toEqual([{ instanceId: 'hold-1', title: 'Mic', label: 'The recording' }]);
  });

  it('returns to the editing target on Escape from a held-work prompt', () => {
    const editor = makeApp('editor', () => <><HoldContent /><input /></>);
    render(
      <React.StrictMode>
        <TabArea apps={[editor]} initialTabs={[{ appId: 'editor' }]} />
      </React.StrictMode>,
    );
    const input = screen.getByRole('textbox');
    input.focus();
    clickClose('editor');
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(input).toHaveFocus();
    expect(screen.getByRole('tab')).toHaveAttribute('aria-label', 'editor, has running work');
  });

  it('reopens the last closed tab where it was', () => {
    const { ref } = renderArea();
    fireEvent.click(screen.getByRole('button', { name: 'Close one' }));
    act(() => ref.current!.reopen());
    expect(tabNames()).toEqual(['one', 'two', 'counter']);
  });

  it('reuses a tab by its reuse key', () => {
    const { ref } = renderArea();
    let id = '';
    act(() => {
      id = ref.current!.open({ appId: 'counter', params: { label: 'three' } }, { reuse: true });
    });
    expect(id).toBe('counter-3');
    expect(tabNames()).toHaveLength(3);
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', 'three');
    expect(ref.current!.find('counter', 'two')?.instanceId).toBe('counter-2');
  });

  it('opens inactive without moving focus', () => {
    const { ref } = renderArea();
    act(() => {
      ref.current!.open({ appId: 'counter', params: { label: 'bg' } }, { inactive: true, placement: { dock: 'right' } });
    });
    expect(screen.getByRole('tab', { selected: true, name: 'one' })).toBeInTheDocument();
    expect(document.querySelector('[data-dock="right"]')).not.toBeNull();
  });

  it('runs tab commands: select by number, cycle, open with args', () => {
    const { ref } = renderArea();
    act(() => void ref.current!.runCommand('tabs.select.3'));
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', 'three');
    act(() => void ref.current!.runCommand('tabs.next'));
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', 'one');
    act(() => void ref.current!.runCommand('tabs.open', { request: { appId: 'counter', params: { label: 'four' } } }));
    expect(tabNames()).toContain('four');
    expect(ref.current!.runCommand('tabs.open', { request: { appId: 'nope' } })).toBe(false);
    expect(ref.current!.runCommand('unknown.command')).toBe(false);
  });

  it('moves the focused tab through the palette and hides unavailable movement commands', () => {
    const ref = createRef<TabsHandle>();
    const app = {
      ...counterApp,
      hooks: {
        ...counterApp.hooks,
        useCommands: () => [{ id: 'tabs.move-right', label: 'App Move Right', action: () => {} }],
      },
    };
    const { container } = render(
      <TabShell ref={ref} workspace={{ id: 'movements', name: 'Movements', mode: 'panel', apps: [{ app }] }}
        store={null} managedTheme={false}
        initialTabs={['one', 'two', 'three'].map(label => ({ appId: 'counter', title: label, params: { label } }))} />,
    );
    const palette = () => fireEvent.click(screen.getByRole('button', { name: /Command palette/ }));
    const option = (name: string) => screen.queryByRole('option', { name });
    const choose = (name: string) => fireEvent.click(screen.getByRole('option', { name }));

    expect(ref.current!.runCommand('tabs.move-left')).toBe(false);
    palette();
    expect(option('Move Tab Left')).toBeNull();
    expect(option('Move Tab to Main Area')).toBeNull();
    expect(option('App Move Right')).toBeNull();
    choose('Move Tab Right');
    expect(tabNames()).toEqual(['two', 'one', 'three']);
    expect(screen.getByRole('tab', { name: 'one', selected: true })).toHaveFocus();

    palette();
    choose('Move Tab Left');
    expect(tabNames()).toEqual(['one', 'two', 'three']);

    palette();
    choose('Move Tab to Right Dock');
    const right = container.querySelector<HTMLElement>('[data-dock="right"]')!;
    expect(within(right).getByRole('tab', { name: 'one', selected: true })).toBeInTheDocument();
    expect(ref.current!.runCommand('tabs.move-to-right-dock')).toBe(false);
    palette();
    expect(option('Move Tab to Right Dock')).toBeNull();
    expect(option('Hide Right Dock')).toBeInTheDocument();
    choose('Move Tab to Bottom Dock');
    expect(container.querySelector('[data-dock="right"]')).toBeNull();
    const bottom = container.querySelector<HTMLElement>('[data-dock="bottom"]')!;
    expect(within(bottom).getByRole('tab', { name: 'one', selected: true })).toHaveFocus();

    palette();
    expect(option('Move Tab to Bottom Dock')).toBeNull();
    expect(option('Move Tab Right')).toBeNull();
    expect(option('Hide Bottom Dock')).toBeInTheDocument();
    choose('Move Tab to Main Area');
    expect(container.querySelector('[data-dock="bottom"]')).toBeNull();
    expect(tabNames()).toEqual(['two', 'three', 'one']);
    expect(screen.getByRole('tab', { name: 'one', selected: true })).toHaveFocus();
    expect(ref.current!.runCommand('tabs.move-to-main')).toBe(false);
    expect(ref.current!.tabs).toHaveLength(3);
  });

  it('follows the native command bridge and binds no page keys', () => {
    let emit: (command: string, args?: unknown) => void = () => {};
    const adapter = {
      ...WEB_ADAPTER,
      commands: {
        subscribe: (listener: typeof emit) => {
          emit = listener;
          return () => {};
        },
      },
    };
    render(
      <PlatformProvider adapter={adapter}>
        <TabArea apps={apps} newInstanceId={newInstanceId} keyBindings initialTabs={[{ appId: 'counter', params: { label: 'a' } }, { appId: 'counter', params: { label: 'b' } }]} />
      </PlatformProvider>,
    );
    act(() => emit('tabs.close'));
    expect(tabNames()).toEqual(['b']);
    fireEvent.keyDown(window, { key: 'w', metaKey: true });
    expect(tabNames()).toEqual(['b']);
  });

  it('follows commands from the Electron preload bridge', async () => {
    // A fake @hudsonkit/electron preload: events go to every subscriber.
    const subscribers = new Set<(event: unknown, at: number) => void>();
    const win = {
      __hudsonHost: {
        version: 1,
        request: async () => [],
        subscribe: (fn: (event: unknown, at: number) => void) => {
          subscribers.add(fn);
          return () => subscribers.delete(fn);
        },
      },
    } as unknown as Window;
    const adapter = createElectronAdapter({ window: win });
    render(
      <PlatformProvider adapter={adapter}>
        <TabArea apps={apps} newInstanceId={newInstanceId} initialTabs={[{ appId: 'counter', params: { label: 'a' } }, { appId: 'counter', params: { label: 'b' } }]} />
      </PlatformProvider>,
    );
    // The adapter also serves activities, so the area lists them once; let that settle.
    await act(async () => {});
    const send = (command: string) => act(() => subscribers.forEach((fn) => fn({ type: 'command', command }, Date.now())));
    const selected = () => screen.getByRole('tab', { selected: true }).getAttribute('aria-label')!.split(',')[0];
    const first = selected();
    send('tabs.next');
    expect(selected()).not.toBe(first);
    send('tabs.select.1');
    expect(selected()).toBe('a');
    send('tabs.close');
    expect(tabNames()).toEqual(['b']);
  });

  it('binds page keys only when asked', () => {
    renderArea({ keyBindings: { 'tabs.close': 'Alt+W' } });
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW', altKey: true });
    expect(tabNames()).toEqual(['two', 'counter']);
  });

  it('supports the keyboard: arrows move, Enter selects, Delete closes', () => {
    renderArea();
    const [first, second] = screen.getAllByRole('tab');
    first!.focus();
    fireEvent.keyDown(first!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second!, { key: 'Enter' });
    expect(second).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(second!, { key: 'Delete' });
    // Focus moves to the right neighbour, which mounts and titles itself.
    expect(tabNames()).toEqual(['one', 'three']);
    expect(screen.getByRole('tab', { selected: true, name: 'three' })).toHaveFocus();
  });

  it('closes on middle-click', () => {
    renderArea();
    fireEvent(screen.getAllByRole('tab')[0]!, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(tabNames()).toEqual(['two', 'counter']);
  });

  it('shows activity state from the bridge on unmounted tabs', async () => {
    const bridge: PlatformActivityBridge = {
      list: async () => [{ ref: { kind: 'recording', id: 'r1' }, state: 'running', lifetime: 'host', controls: ['stop'] }],
      subscribe: () => () => {},
      send: async () => {},
    };
    renderArea({
      activities: bridge,
      initialTabs: [{ appId: 'counter', params: { label: 'a' } }, { appId: 'counter', params: { label: 'rec', rec: 'r1' } }],
    });
    await waitFor(() => expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-label', 'counter, live'));
    expect(mounts).toEqual(['counter-1']);
  });
});

describe('TabArea persistence', () => {
  it('restores focus inside the selected split once and leaves later edits alone', async () => {
    function Editor() {
      return <input data-hudson-restore-focus="" aria-label={useTab().instanceId} />;
    }
    const store = createMemoryTabStore({
      'hudson.tabs:ws:main': {
        instances: ['a', 'b'].map(instanceId => ({ instanceId, appId: 'editor' })),
        layout: {
          version: 1, focusedGroup: 'right', docks: {},
          root: {
            type: 'split', id: 'split', direction: 'row', sizes: [0.6, 0.4],
            children: [
              { type: 'group', id: 'left', tabs: ['a'], active: 'a' },
              { type: 'group', id: 'right', tabs: ['b'], active: 'b' },
            ],
          },
        },
        recentlyClosed: [],
      },
    });
    const { ref } = renderArea({ store, storeKey: { workspaceId: 'ws' }, apps: [makeApp('editor', Editor)] });
    const right = await screen.findByRole('textbox', { name: 'b' });
    await waitFor(() => expect(right).toHaveFocus());
    const left = screen.getByRole('textbox', { name: 'a' });
    act(() => left.focus());
    act(() => void ref.current!.open({ appId: 'editor' }, { inactive: true }));
    expect(left).toHaveFocus();
  });

  it('preserves an existing search selection while a workspace loads', async () => {
    render(<input aria-label="Search" />);
    const search = screen.getByRole('textbox', { name: 'Search' });
    search.focus();
    const store = createMemoryTabStore({
      'hudson.tabs:ws:main': {
        layout: createLayout(() => 'group', ['x']),
        instances: [{ instanceId: 'x', appId: 'counter' }],
        recentlyClosed: [],
      },
    });
    renderArea({ store, storeKey: { workspaceId: 'ws' } });
    await screen.findByText('counter:0:visible');
    expect(search).toHaveFocus();
  });

  it('restores a saved workspace, with tombstones for unknown apps', async () => {
    const newId = (() => {
      let n = 0;
      return () => `g${++n}`;
    })();
    const savedState: TabWorkspaceState = {
      instances: [
        { instanceId: 'x1', appId: 'counter', title: 'saved one', params: { label: 'restored' } },
        { instanceId: 'x2', appId: 'retired-app', title: 'Old tool' },
      ],
      layout: createLayout(newId, ['x2', 'x1']),
      recentlyClosed: [],
    };
    const store = createMemoryTabStore({ 'hudson.tabs:ws:main': savedState });
    renderArea({ store, storeKey: { workspaceId: 'ws' }, initialTabs: [] });
    await waitFor(() => expect(tabNames()).toEqual(['Old tool', 'saved one']));
    expect(screen.getByText('The app for this tab isn’t available here.')).toBeInTheDocument();
    expect(mounts).toEqual([]);
    expect(screen.getAllByRole('tab')[0]).toHaveFocus();
  });

  it('keeps a tab opened before the saved workspace loads', async () => {
    const newId = (() => {
      let n = 0;
      return () => `g${++n}`;
    })();
    const savedState: TabWorkspaceState = {
      instances: [{ instanceId: 'x1', appId: 'counter', title: 'saved one', params: { label: 'restored' } }],
      layout: createLayout(newId, ['x1']),
      recentlyClosed: [],
    };
    const store = createMemoryTabStore({ 'hudson.tabs:ws:main': savedState });
    const { ref } = renderArea({ store, storeKey: { workspaceId: 'ws' } });
    // The load hasn't landed yet: this open would be lost under it.
    act(() => void ref.current!.open({ appId: 'counter', title: 'early', params: { label: 'early' } }));
    await waitFor(() => expect(tabNames()).toEqual(['saved one', 'early']));
  });

  it('opens an early tab instead of the seed tabs when nothing was saved', async () => {
    const store = createMemoryTabStore();
    const { ref } = renderArea({ store, storeKey: { workspaceId: 'ws' } });
    act(() => void ref.current!.open({ appId: 'counter', title: 'early', params: { label: 'early' } }));
    await waitFor(() => expect(tabNames()).toEqual(['early']));
  });

  it('saves after changes, debounced, without non-persisting tabs', async () => {
    const store = createMemoryTabStore();
    const transient = makeApp('transient', () => <div>t</div>, { persists: false });
    const { ref } = renderArea({ store, storeKey: { workspaceId: 'ws' }, apps: [...apps, transient] });
    await waitFor(() => expect(tabNames()).toHaveLength(3));
    act(() => void ref.current!.open({ appId: 'transient' }));
    await waitFor(() => expect(store.snapshot({ workspaceId: 'ws', windowId: 'main' })?.instances).toHaveLength(3), { timeout: 2000 });
    expect(store.snapshot({ workspaceId: 'ws', windowId: 'main' })!.instances.map((i) => i.appId)).not.toContain('transient');
  });
});

describe('useTab outside a TabArea', () => {
  it('sets the window title and makes the strip calls no-ops', () => {
    function Solo() {
      const tab = useTab();
      useEffect(() => {
        tab.setTitle('Solo window');
        tab.setBadge(3);
        expect(tab.holdWork('x')).toBeTypeOf('function');
      }, [tab]);
      return null;
    }
    render(<Solo />);
    expect(document.title).toBe('Solo window');
  });
});

// ---------------------------------------------------------------------------
// HUD-016 step 1: content states, sleep, holdAwake, onSleep.
// ---------------------------------------------------------------------------

const sleeps: string[] = [];

function SleepyContent() {
  const tab = useTab();
  const p = (tab.params ?? {}) as { label?: string; n?: number; hold?: boolean };
  const [n, setN] = useState(p.n ?? 0);
  const latest = React.useRef({ n, p });
  useEffect(() => {
    latest.current = { n, p };
  });
  const { instanceId, onSleep, onClose, setParams, setTitle, holdAwake } = tab;
  useEffect(() => {
    mounts.push(instanceId);
  }, [instanceId]);
  useEffect(() => setTitle(p.label ?? 'sleepy'), [p.label, setTitle]);
  useEffect(
    () =>
      onSleep(() => {
        sleeps.push(instanceId);
        setParams({ ...latest.current.p, n: latest.current.n });
      }),
    [instanceId, onSleep, setParams],
  );
  useEffect(() => onClose(() => closes.push(instanceId)), [instanceId, onClose]);
  useEffect(() => (p.hold ? holdAwake('typed text') : undefined), [holdAwake, p.hold]);
  return (
    <>
      <button type="button" onClick={() => setN((c) => c + 1)}>
        {p.label}:{n}:{tab.state}
      </button>
      {p.hold && (
        <button type="button" onClick={() => setParams({ ...p, hold: false })}>
          release-{p.label}
        </button>
      )}
    </>
  );
}

const sleepyApp = makeApp('sleepy', SleepyContent, { sleeps: true });
const sleepyHoldApp = makeApp('sleepy-hold', HoldContent, { sleeps: true });

function manualClock() {
  const c = { t: 0, paused: false, now: () => c.t, pause: () => {}, resume: () => {} };
  return c;
}

function renderSleepy(seed: Array<{ appId: string; params?: unknown }>, lifecycle = { warm: 0, idleMs: 1_000, sweepMs: 1_000 }) {
  const clock = manualClock();
  const ref = createRef<TabsHandle>();
  render(
    <div style={{ width: 1200, height: 800 }}>
      <TabArea
        ref={ref}
        apps={[sleepyApp, sleepyHoldApp, counterApp]}
        newInstanceId={newInstanceId}
        initialTabs={seed}
        lifecycle={lifecycle}
        lifecycleClock={clock}
      />
    </div>,
  );
  const sweep = (ms: number) => {
    clock.t += ms;
    act(() => {
      vi.advanceTimersByTime(lifecycle.sweepMs);
    });
  };
  return { ref, clock, sweep };
}

describe('TabArea sleep (HUD-016)', () => {
  beforeEach(() => {
    sleeps.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports visible and hidden through useTab().state', () => {
    renderSleepy([
      { appId: 'sleepy', params: { label: 'a' } },
      { appId: 'sleepy', params: { label: 'b' } },
    ]);
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    expect(screen.getByText('a:0:hidden')).toBeInTheDocument();
    expect(screen.getByText('b:0:visible')).toBeInTheDocument();
  });

  it('sleeps an idle hidden tab, dims it, and wakes it from the params it saved', () => {
    const { sweep } = renderSleepy([
      { appId: 'sleepy', params: { label: 'a' } },
      { appId: 'sleepy', params: { label: 'b' } },
    ]);
    fireEvent.click(screen.getByText('a:0:visible'));
    fireEvent.click(screen.getByText('a:1:visible'));
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    expect(screen.getByText('a:2:hidden')).toBeInTheDocument();

    sweep(500);
    expect(sleeps).toEqual([]);
    sweep(600);
    expect(sleeps).toEqual(['sleepy-1']);
    expect(screen.queryByText(/^a:/)).not.toBeInTheDocument();
    expect(closes).toEqual([]);
    const strip = screen.getAllByRole('tab');
    expect(strip[0]).toHaveAttribute('aria-label', 'a, sleeping');
    expect(strip[0]).toHaveAttribute('data-tab-sleeping');

    fireEvent.click(strip[0]!);
    expect(screen.getByText('a:2:visible')).toBeInTheDocument();
    expect(mounts.filter((id) => id === 'sleepy-1')).toHaveLength(2);
    expect(screen.getAllByRole('tab')[0]).toHaveAttribute('aria-label', 'a');
  });

  it('keeps a tab awake while it holds holdAwake, and sleeps it once released', () => {
    const { ref, sweep } = renderSleepy([
      { appId: 'sleepy', params: { label: 'a', hold: true } },
      { appId: 'sleepy', params: { label: 'b' } },
    ]);
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    sweep(5_000);
    sweep(5_000);
    expect(sleeps).toEqual([]);
    expect(screen.getByText('a:0:hidden')).toBeInTheDocument();
    // Releasing the hold runs the policy at once, without waiting for a sweep.
    fireEvent.click(screen.getByText('release-a'));
    expect(sleeps).toEqual(['sleepy-1']);
    expect(ref.current!.tabs[0]).toMatchObject({ title: 'a', sleeping: true });
  });

  it('never sleeps a tab that holds work, or one whose app does not opt in', () => {
    const { ref, sweep } = renderSleepy([
      { appId: 'counter', params: { label: 'c' } },
      { appId: 'sleepy-hold' },
      { appId: 'sleepy', params: { label: 'b' } },
    ]);
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    fireEvent.click(screen.getAllByRole('tab')[2]!);
    sweep(60_000);
    sweep(60_000);
    expect(screen.getByText('c:0:hidden')).toBeInTheDocument();
    expect(screen.getByText('holding')).toBeInTheDocument();
    expect(ref.current!.tabs.some((t) => t.sleeping)).toBe(false);
  });

  it('enforces the cap on hidden mounted tabs', () => {
    const seed = Array.from({ length: 6 }, (_, i) => ({ appId: 'sleepy', params: { label: `s${i}` } }));
    const { sweep } = renderSleepy(seed, { warm: 10, idleMs: 10_000_000, sweepMs: 1_000, maxHiddenMounted: 2 } as never);
    for (let i = 1; i < 6; i += 1) fireEvent.click(screen.getAllByRole('tab')[i]!);
    sweep(10);
    const mountedHidden = screen.queryAllByText(/:hidden$/);
    expect(mountedHidden).toHaveLength(2);
    expect(sleeps).toEqual(['sleepy-1', 'sleepy-2', 'sleepy-3']);
  });

  it('runs onClose, not onSleep, when a sleeping tab is closed', () => {
    const { ref, sweep } = renderSleepy([
      { appId: 'sleepy', params: { label: 'a' } },
      { appId: 'sleepy', params: { label: 'b' } },
    ]);
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    sweep(2_000);
    expect(sleeps).toEqual(['sleepy-1']);
    act(() => ref.current!.close('sleepy-1'));
    expect(closes).toEqual([]);
    expect(sleeps).toEqual(['sleepy-1']);
    expect(tabNames()).toEqual(['b']);
  });
});
