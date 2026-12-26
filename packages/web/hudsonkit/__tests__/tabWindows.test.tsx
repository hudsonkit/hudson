import React, { createRef, useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformProvider } from '../src/platform/PlatformContext';
import { WEB_ADAPTER } from '../src/platform/defaults';
import type { PlatformHostChannel } from '../src/platform/types';
import type { HudsonApp } from '../src/types/app';
import type { OpenTabRequest, TabStore } from '../src/types/tabs';
import { WORKSPACE_TAB_WINDOWS_CHANNEL, type TabWindowEvent, type TabWindowRequest } from '../src/types/tabWindows';
import { TabArea } from '../src/workspace/tabs/TabArea';
import { useTab, type TabsHandle } from '../src/workspace/tabs/controller';
import { createLayout } from '../src/workspace/tabs/layout';
import { createMemoryTabStore, tabStorageKey } from '../src/workspace/tabs/store';
import homeOrderCases from './fixtures/tab-windows.json';

type Draft = { draft?: string; session?: string; held?: boolean };
const closed = vi.fn();

function Editor() {
  const { params, instanceId, onClose, onTransfer, holdWork } = useTab();
  const seed = (params ?? {}) as Draft;
  const [draft, setDraft] = useState(seed.draft ?? '');
  const [held, setHeld] = useState(!!seed.held);
  useEffect(() => onTransfer(() => ({ draft, session: seed.session, held })), [draft, held, onTransfer, seed.session]);
  useEffect(() => onClose(() => closed(instanceId)), [instanceId, onClose]);
  useEffect(() => held ? holdWork('Recording') : undefined, [held, holdWork]);
  return <>
    <textarea data-hudson-restore-focus aria-label="Draft" value={draft} onChange={event => setDraft(event.target.value)} />
    <output aria-label="Session">{seed.session}</output>
    <button type="button" onClick={() => setHeld(false)}>End recording</button>
  </>;
}

const editor: HudsonApp = {
  id: 'editor', name: 'Editor', mode: 'panel', multiInstance: 'spawnable',
  tab: { transfer: true }, Provider: ({ children }) => <>{children}</>,
  slots: { Content: Editor },
  hooks: { useCommands: () => [], useStatus: () => ({ label: 'READY', color: 'emerald' }) },
};
const unsupported: HudsonApp = { ...editor, id: 'unsupported', name: 'Unsupported', tab: {} };
const apps = [editor, unsupported];

function makeHost() {
  const listeners = new Map<string, (event: TabWindowEvent) => void>();
  const acknowledgments = new Map<string, boolean>();
  const replies = new Map<string, (accepted: boolean) => void>();
  const operations: Array<{ window: string; request: TabWindowRequest }> = [];
  let sequence = 0;
  const host = {
    operations,
    reject: false,
    rejectCommit: false,
    beforeApply: undefined as undefined | (() => void),
    beforeReply: undefined as undefined | (() => void),
    onPositiveCommit: undefined as undefined | (() => void),
    send: (window: string, event: TabWindowEvent) => listeners.get(window)?.(event),
    channel(window: string): PlatformHostChannel {
      return {
        name: WORKSPACE_TAB_WINDOWS_CHANNEL,
        post() {},
        subscribe(listener) {
          listeners.set(window, listener);
          return () => { listeners.delete(window); };
        },
        async request(body) {
          const request = body as TabWindowRequest;
          operations.push({ window, request });
          switch (request.op) {
            case 'register': return { windowId: window, homeWindowId: 'home', detached: window !== 'home' };
            case 'ack':
              acknowledgments.set(`${request.transferId}:${request.phase}`, request.accepted);
              replies.get(`${request.transferId}:${request.phase}`)?.(request.accepted && !host.rejectCommit);
              if (request.phase === 'commit' && request.accepted) host.onPositiveCommit?.();
              return true;
            case 'move': {
              await Promise.resolve();
              if (host.reject) return { status: 'rejected' };
              const destination = request.target.kind === 'home' ? 'home' : 'child';
              const transferId = `${++sequence}`;
              host.send(destination, {
                event: 'prepare', transferId, tabs: request.tabs, fromWindowId: window, home: destination === 'home',
                ...(request.target.kind === 'point' && { point: { x: request.target.x - 1000, y: request.target.y } }),
              });
              const prepared = acknowledgments.get(`${transferId}:prepare`);
              if (prepared) {
                host.beforeApply?.();
                host.send(destination, { event: 'apply', transferId });
              }
              let committed = false;
              if (acknowledgments.get(`${transferId}:apply`)) {
                const reply = new Promise<boolean>(resolve => replies.set(`${transferId}:commit`, resolve));
                host.send(destination, { event: 'finish', transferId, committed: true });
                committed = await reply;
                replies.delete(`${transferId}:commit`);
              }
              host.send(destination, committed ? { event: 'settled', transferId } : { event: 'finish', transferId, committed: false });
              host.beforeReply?.();
              return { status: committed ? 'moved' : 'rejected' };
            }
            default: return true;
          }
        },
      };
    },
  };
  return host;
}

function renderWindow(host: ReturnType<typeof makeHost>, id: string, options?: { store?: TabStore; windowId?: string; initialTabs?: OpenTabRequest[] }) {
  const ref = createRef<TabsHandle>();
  const channel = host.channel(id);
  const adapter = { ...WEB_ADAPTER, channels: { channel: () => channel, has: async () => true } };
  let index = 0;
  const newInstanceId = () => `${id}-${++index}`;
  const view = (workspaceId: string) => (
    <PlatformProvider adapter={adapter}>
      <TabArea
        ref={ref}
        apps={apps}
        tabWindows
        newInstanceId={newInstanceId}
        store={options?.store}
        storeKey={{ workspaceId, windowId: options?.windowId }}
        initialTabs={options?.initialTabs ?? [
          { appId: 'editor', title: 'Chapter', params: { session: 'server-123', held: true, draft: 'initial' } },
          { appId: 'editor', title: 'Peer' },
          { appId: 'unsupported', title: 'Local only' },
        ]}
      />
    </PlatformProvider>
  );
  const rendered = render(view('shared'));
  return { ...rendered, ref, queries: within(rendered.container), switchWorkspace: (id: string) => rendered.rerender(view(id)) };
}

async function renderOrderedWindows() {
  const host = makeHost();
  const titles = ['A', 'B', 'C', 'D'];
  const home = renderWindow(host, 'home', { initialTabs: titles.map(title => ({ appId: 'editor', title })) });
  const child = renderWindow(host, 'child');
  const tabs = (window: typeof home) => window.ref.current!.tabs;
  await waitFor(() => expect(tabs(home).map(tab => tab.title)).toEqual(titles));
  await child.queries.findByRole('tablist');
  const ids = tabs(home).map(tab => tab.instanceId);
  const transfer = async (from: typeof home, to: typeof child, index: number, command: 'tabs.detach' | 'tabs.dock-back') => {
    const id = ids[index]!;
    act(() => from.ref.current!.focus(id));
    act(() => expect(from.ref.current!.runCommand(command)).toBe(true));
    await waitFor(() => expect(tabs(from).map(tab => tab.instanceId)).not.toContain(id));
    expect(tabs(to).map(tab => tab.instanceId)).toContain(id);
  };
  return {
    host, home, child, ids, tabs,
    detach: (index: number) => transfer(home, child, index, 'tabs.detach'),
    dockBack: (index: number) => transfer(child, home, index, 'tabs.dock-back'),
  };
}

function rect(left: number, top: number, width: number, height: number) {
  return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}

function pointer(type: string, target: Element, x: number, y: number, screenX = x) {
  return fireEvent(target, Object.assign(new MouseEvent(type, {
    bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, screenX, screenY: y,
  }), { pointerId: 7, pointerType: 'mouse' }));
}

beforeEach(() => {
  closed.mockClear();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.tabStripDropTarget !== undefined || this.dataset.tabId !== undefined) return rect(0, 0, 620, 32);
    return rect(0, 0, 900, 600);
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 900 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('native tab-window transfer', () => {
  it.each(homeOrderCases)('restores the original order for "$name"', async ({ depart, dock }) => {
    const { home, ids, tabs, detach, dockBack } = await renderOrderedWindows();
    for (const index of depart) await detach(index);
    for (const index of dock) await dockBack(index);
    expect(tabs(home).map(tab => tab.instanceId)).toEqual(ids);
  });

  it('restores the original slots when a detached window returns a reordered batch', async () => {
    const { host, home, child, ids, tabs, detach } = await renderOrderedWindows();
    await detach(0);
    await detach(1);
    const childGroup = tabs(child)[0]!.group;
    act(() => child.ref.current!.move(ids[1]!, { group: childGroup, index: 0 }));
    expect(tabs(child).map(tab => tab.title)).toEqual(['B', 'A']);

    act(() => host.send('child', { event: 'return' }));
    await waitFor(() => expect(tabs(child)).toEqual([]));
    expect(tabs(home).map(tab => tab.instanceId)).toEqual(ids);
  });

  it('keeps the live strip order when detached tabs return after a home reorder', async () => {
    const { home, ids, tabs, detach, dockBack } = await renderOrderedWindows();
    await detach(1);
    const homeGroup = tabs(home)[0]!.group;
    act(() => home.ref.current!.move(ids[2]!, { group: homeGroup, index: 0 }));
    expect(tabs(home).map(tab => tab.title)).toEqual(['C', 'A', 'D']);

    await dockBack(1);
    expect(tabs(home).map(tab => tab.title)).toEqual(['B', 'C', 'A', 'D']);
  });

  it('detaches and docks back the same instance with its draft, session and live hold', async () => {
    const host = makeHost();
    const home = renderWindow(host, 'home');
    const child = renderWindow(host, 'child');
    const draft = await home.queries.findByRole('textbox', { name: 'Draft' });
    fireEvent.change(draft, { target: { value: 'draft to keep' } });
    expect(child.ref.current!.tabs).toHaveLength(0);

    act(() => expect(home.ref.current!.runCommand('tabs.detach')).toBe(true));
    await waitFor(() => expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['home-2', 'home-3']));
    expect(child.ref.current!.tabs[0]).toMatchObject({ instanceId: 'home-1', appId: 'editor', active: true });
    expect(await child.queries.findByRole('textbox', { name: 'Draft' })).toHaveValue('draft to keep');
    expect(child.queries.getByLabelText('Session')).toHaveTextContent('server-123');
    expect(child.ref.current!.heldWork()).toEqual([{ instanceId: 'home-1', title: 'Chapter', label: 'Recording' }]);
    expect(closed).not.toHaveBeenCalled();
    act(() => home.ref.current!.reopen());
    expect(home.ref.current!.tabs).toHaveLength(2);

    fireEvent.click(child.queries.getByRole('button', { name: 'End recording' }));
    expect(child.ref.current!.heldWork()).toEqual([]);
    act(() => expect(child.ref.current!.runCommand('tabs.dock-back')).toBe(true));
    await waitFor(() => expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['home-1', 'home-2', 'home-3']));
    expect(home.ref.current!.tabs[0]!.active).toBe(true);
    expect(home.queries.getByRole('textbox', { name: 'Draft' })).toHaveValue('draft to keep');
    expect(child.ref.current!.tabs).toHaveLength(0);
    expect(host.operations).toContainEqual({ window: 'child', request: { op: 'close' } });
    expect(closed).not.toHaveBeenCalled();
  });

  it('leaves a refused move, an unsupported tab and a cancelled pointer gesture in its source', async () => {
    const host = makeHost();
    host.reject = true;
    const home = renderWindow(host, 'home');
    const draft = await home.queries.findByRole('textbox', { name: 'Draft' });
    const chapter = home.queries.getByRole('tab', { name: /Chapter/ });
    expect(chapter).toHaveAttribute('draggable', 'false');
    const local = home.queries.getByRole('tab', { name: 'Local only' });
    expect(local).toHaveAttribute('draggable', 'true');
    fireEvent.click(local);
    expect(home.ref.current!.runCommand('tabs.detach')).toBe(false);
    fireEvent.click(chapter);
    pointer('pointerdown', chapter, 30, 15);
    pointer('pointermove', chapter, 950, 30, 1050);
    fireEvent.keyDown(document, { key: 'Escape' });
    pointer('pointerup', chapter, 950, 30, 1050);
    expect(host.operations.filter(({ request }) => request.op === 'move')).toHaveLength(0);

    await act(async () => {
      pointer('pointerdown', chapter, 30, 15);
      pointer('pointermove', chapter, 950, 30, 1050);
      pointer('pointerup', chapter, 950, 30, 1050);
    });
    expect(host.operations.find(({ request }) => request.op === 'move')?.request).toMatchObject({
      target: { kind: 'point', x: 1050, y: 30 },
    });
    expect(home.queries.getByRole('textbox', { name: 'Draft' })).toBe(draft);
    expect(home.ref.current!.tabs).toHaveLength(3);
    expect(home.ref.current!.heldWork()).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
  });

  it('inserts at the hovered destination slot and rejects a destination peer that disappears before apply', async () => {
    const host = makeHost();
    const home = renderWindow(host, 'home');
    const child = renderWindow(host, 'child');
    const chapter = await home.queries.findByRole('tab', { name: /Chapter/ });
    let peer: string;
    await act(async () => { peer = child.ref.current!.open({ appId: 'editor', title: 'Target peer' }); });
    host.beforeApply = () => {
      act(() => child.ref.current!.close(peer));
    };
    const move = async () => {
      await act(async () => {
        pointer('pointerdown', chapter, 30, 15);
        pointer('pointermove', chapter, 950, 15, 1050);
        pointer('pointerup', chapter, 950, 15, 1050);
      });
    };
    await move();
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['home-1', 'home-2', 'home-3']);
    expect(child.ref.current!.tabs).toHaveLength(0);
    expect(host.operations).toContainEqual({ window: 'child', request: { op: 'ack', transferId: '1', phase: 'apply', accepted: false } });

    host.beforeApply = undefined;
    await act(async () => { peer = child.ref.current!.open({ appId: 'editor', title: 'New peer' }); });
    await move();
    expect(child.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['home-1', peer!]);
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['home-2', 'home-3']);
    expect(child.ref.current!.tabs[0]!.active).toBe(true);
    expect(closed).not.toHaveBeenCalledWith('home-1');
  });

  it('loads the existing main layout, isolates detached storage, and saves the original workspace across a scope switch', async () => {
    const key = { workspaceId: 'shared', windowId: 'main' };
    const childKey = { workspaceId: 'shared', windowId: 'child' };
    const store = createMemoryTabStore({ [tabStorageKey(key)]: {
      instances: [{ instanceId: 'saved', appId: 'editor', params: { draft: 'saved layout' } }],
      layout: createLayout(() => 'main-group', ['saved']), recentlyClosed: [],
    } });
    const host = makeHost();
    const home = renderWindow(host, 'home', { store });
    const child = renderWindow(host, 'child', { store, windowId: 'main' });
    expect(await home.queries.findByRole('textbox', { name: 'Draft' })).toHaveValue('saved layout');
    await child.queries.findByRole('tablist');
    expect(child.ref.current!.tabs).toHaveLength(0);

    host.beforeReply = () => home.switchWorkspace('other');
    act(() => expect(home.ref.current!.runCommand('tabs.detach')).toBe(true));
    await waitFor(() => expect(store.snapshot(childKey)?.instances.map(tab => tab.instanceId)).toEqual(['saved']));
    await waitFor(() => expect(store.snapshot(key)?.instances).toEqual([]));
    expect(host.operations).toContainEqual({ window: 'child', request: { op: 'ack', transferId: '1', phase: 'commit', accepted: true } });
    expect(await child.queries.findByRole('textbox', { name: 'Draft' })).toHaveValue('saved layout');
  });

  it('locks the outgoing editor during commit and retains the durable tab if the recipient unmounts after acknowledging', async () => {
    const key = { workspaceId: 'shared', windowId: 'child' };
    const memory = createMemoryTabStore();
    let unlock: () => void = () => {};
    const disk = new Promise<void>(resolve => { unlock = resolve; });
    const store: TabStore = {
      load: memory.load,
      save: vi.fn(async (key, workspace) => {
        if (workspace.instances.some(tab => tab.instanceId === 'home-1')) await disk;
        await memory.save(key, workspace);
      }),
    };
    const host = makeHost();
    const home = renderWindow(host, 'home');
    const child = renderWindow(host, 'child', { store });
    const draft = await home.queries.findByRole('textbox', { name: 'Draft' });
    await child.queries.findByRole('tablist');
    host.onPositiveCommit = () => child.unmount();

    act(() => expect(home.ref.current!.runCommand('tabs.detach')).toBe(true));
    await waitFor(() => expect(store.save).toHaveBeenCalled());
    expect(draft.closest('[data-tab-panel]')).toHaveAttribute('inert');
    expect(home.ref.current!.tabs).toHaveLength(3);
    expect(host.operations.some(({ request }) => request.op === 'ack' && request.phase === 'commit')).toBe(false);

    unlock();
    await waitFor(() => expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['home-2', 'home-3']));
    expect(memory.snapshot(key)?.instances.map(tab => tab.instanceId)).toEqual(['home-1']);
    expect(closed).not.toHaveBeenCalled();
  });

  it.each([false, true])('rolls back a rejected commit (recipient disconnected = %s)', async disconnected => {
    const key = { workspaceId: 'shared', windowId: 'child' };
    const store = createMemoryTabStore();
    const host = makeHost();
    host.rejectCommit = true;
    const home = renderWindow(host, 'home');
    const child = renderWindow(host, 'child', { store });
    const draft = await home.queries.findByRole('textbox', { name: 'Draft' });
    await child.queries.findByRole('tablist');
    if (disconnected) host.onPositiveCommit = () => child.unmount();

    act(() => expect(home.ref.current!.runCommand('tabs.detach')).toBe(true));
    await waitFor(() => expect(host.operations).toContainEqual({ window: 'child', request: { op: 'ack', transferId: '1', phase: 'commit', accepted: true } }));
    await waitFor(() => expect(store.snapshot(key)?.instances).toEqual([]));
    if (!disconnected) expect(child.ref.current!.tabs).toHaveLength(0);
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['home-1', 'home-2', 'home-3']);
    expect(draft.closest('[data-tab-panel]')).not.toHaveAttribute('inert');
    expect(closed).not.toHaveBeenCalled();
  });
});
