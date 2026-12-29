import React, { createRef, useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformProvider } from '../src/platform/PlatformContext';
import { WEB_ADAPTER } from '../src/platform/defaults';
import type { PlatformHostChannel } from '../src/platform/types';
import type { HudsonApp } from '../src/types/app';
import type { OpenTabRequest, TabStore } from '../src/types/tabs';
import { WORKSPACE_TAB_WINDOWS_CHANNEL, type TabWindowEvent, type TabWindowIdentity, type TabWindowRequest } from '../src/types/tabWindows';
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

function makeHost(recovery?: TabWindowIdentity['recovery']) {
  const listeners = new Map<string, (event: TabWindowEvent) => void>();
  const acknowledgments = new Map<string, boolean>();
  const replies = new Map<string, (accepted: boolean) => void>();
  const operations: Array<{ window: string; request: TabWindowRequest }> = [];
  let sequence = 0;
  const host = {
    operations,
    liveOwners: undefined as TabWindowIdentity['liveOwners'],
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
            case 'register': return { windowId: window, homeWindowId: 'home', detached: window !== 'home',
              recovery: window === 'home' ? recovery : undefined, liveOwners: host.liveOwners };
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

  const recoveryKey = (windowId: string) => ({ workspaceId: 'shared', windowId });
  const savedTabs = (ids: string[], draft: string) => ({
    instances: ids.map(instanceId => ({ instanceId, appId: 'editor', params: { draft } })),
    layout: createLayout(() => 'group', ids), recentlyClosed: [],
  });

  it.each(['home', 'child'])('reconciles a %s renderer restart against live owners before ready', async id => {
    const store = createMemoryTabStore();
    const owner = id === 'home' ? 'child' : 'home';
    const local = recoveryKey(id === 'home' ? 'custom' : id);
    const other = recoveryKey(owner === 'home' ? 'custom' : owner);
    await store.save(local, savedTabs(['copy', 'only'], 'original'));
    await store.save(other, savedTabs(['copy'], 'latest'));
    const host = makeHost();
    host.liveOwners = { copy: owner, only: owner };
    const window = renderWindow(host, id, { store, windowId: 'custom' });
    await waitFor(() => expect(host.operations).toContainEqual({ window: id, request: { op: 'ready' } }));
    expect(window.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['only']);
    expect(store.snapshot(local)?.instances.map(tab => tab.instanceId)).toEqual(['only']);
    expect(store.snapshot(other)?.instances[0]?.params).toEqual({ draft: 'latest' });
  });

  it.each(['home', 'child'])('recovers the %s copy across an interrupted move before opening windows', async owner => {
    const store = createMemoryTabStore();
    await store.save(recoveryKey('custom'), savedTabs(['copy', 'peer'], 'original'));
    await store.save(recoveryKey('child'), {
      ...savedTabs(['copy'], 'transferred'),
      hostState: { 'hudson.tabReturns.v1': { copy: { windowId: 'home', groupId: 'group', before: 'peer', index: 0 } } },
    });
    const host = makeHost({ windowIds: ['child', 'empty'], owners: { copy: owner } });
    const home = renderWindow(host, 'home', { store, windowId: 'custom' });
    await waitFor(() => expect(host.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: owner === 'child' ? ['child'] : [] },
    }));
    expect(host.operations[0]?.request).toMatchObject({ op: 'register', homeStoreId: 'custom' });
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(owner === 'child' ? ['peer'] : ['copy', 'peer']);
    expect(store.snapshot(recoveryKey('child'))?.instances.map(tab => tab.instanceId)).toEqual(owner === 'child' ? ['copy'] : []);
    if (owner === 'child') {
      const child = renderWindow(host, 'child', { store, windowId: 'custom' });
      expect(await child.queries.findByRole('textbox')).toHaveValue('transferred');
      act(() => expect(child.ref.current!.runCommand('tabs.dock-back')).toBe(true));
      await waitFor(() => expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['copy', 'peer']));
    }
  });

  it('retains the only surviving copy even with a stale owner and missing home', async () => {
    const store = createMemoryTabStore();
    await store.save(recoveryKey('child'), savedTabs(['only'], 'draft'));
    const host = makeHost({ windowIds: ['child'], owners: { only: 'home' } });
    const home = renderWindow(host, 'home', { store });
    await waitFor(() => expect(host.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: ['child'] },
    }));
    expect(home.ref.current!.tabs).toHaveLength(0);
    expect(store.snapshot(recoveryKey('child'))?.instances[0]?.params).toEqual({ draft: 'draft' });
  });

  it.each([false, true])('preserves the newest draft after crashes on tear-off and return (Home flushed: %s)', async flushed => {
    const store = createMemoryTabStore();
    const homeKey = recoveryKey('main');
    const childKey = recoveryKey('child');
    const initial = savedTabs(['note', 'peer'], '');
    await store.save(homeKey, initial);
    const host = makeHost();
    const home = renderWindow(host, 'home', { store });
    const child = renderWindow(host, 'child', { store });
    const draft = await home.queries.findByRole('textbox');
    await child.queries.findByRole('tablist');
    fireEvent.change(draft, { target: { value: 'tear-off draft' } });
    act(() => expect(home.ref.current!.runCommand('tabs.detach')).toBe(true));
    await waitFor(() => expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['peer']));
    const detached = store.snapshot(childKey)!;
    expect(detached.instances[0]).toMatchObject({ transferGeneration: 1, params: { draft: 'tear-off draft' } });
    home.unmount();
    child.unmount();

    // Simulate losing the source removal at the first crash.
    await store.save(homeKey, initial);
    const firstRestart = makeHost({ windowIds: ['child'], owners: { note: 'child' } });
    const repaired = renderWindow(firstRestart, 'home', { store });
    await waitFor(() => expect(repaired.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['peer']));
    const reopened = renderWindow(firstRestart, 'child', { store });
    const edited = await reopened.queries.findByRole('textbox');
    expect(edited).toHaveValue('tear-off draft');
    fireEvent.change(edited, { target: { value: 'new Home draft' } });
    act(() => expect(reopened.ref.current!.runCommand('tabs.dock-back')).toBe(true));
    await waitFor(() => expect(reopened.ref.current!.tabs).toHaveLength(0));
    const returned = store.snapshot(homeKey)!;
    expect(returned.instances.find(tab => tab.instanceId === 'note')).toMatchObject({
      transferGeneration: 2, params: { draft: 'new Home draft' },
    });
    repaired.unmount();
    reopened.unmount();

    // The native close committed. Chromium may still have the original
    // pre-tear-off Home plus the freshly captured (now retired) child.
    await store.save(homeKey, flushed ? returned : initial);
    await store.save(childKey, detached);
    const secondRestart = makeHost({ windowIds: ['child'], retiredWindowIds: ['child'], owners: { note: 'home' } });
    const recovered = renderWindow(secondRestart, 'home', { store });
    await waitFor(() => expect(secondRestart.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: [], ...(!flushed && { retainRetiredWindowIds: ['child'] }) },
    }));
    expect(recovered.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['note', 'peer']);
    expect(recovered.queries.getByRole('textbox')).toHaveValue(flushed ? 'new Home draft' : 'tear-off draft');
    expect(store.snapshot(childKey)?.instances).toHaveLength(flushed ? 0 : 1);
    expect(store.snapshot(homeKey)?.instances.find(tab => tab.instanceId === 'note')?.transferGeneration).toBe(flushed ? 2 : 1);
  });

  it.each([1, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('does not overwrite Home with a tied or invalid generation %s', async value => {
    const store = createMemoryTabStore();
    for (const [id, generation] of [['main', 1], ['retired', value]] as const) {
      const saved = savedTabs(['copy'], id);
      await store.save(recoveryKey(id), { ...saved, instances: [{ ...saved.instances[0]!, transferGeneration: generation }] });
    }
    const host = makeHost({ windowIds: ['retired'], retiredWindowIds: ['retired'], owners: { copy: 'home' } });
    const home = renderWindow(host, 'home', { store });
    expect(await home.queries.findByRole('textbox')).toHaveValue('main');
    expect(store.snapshot(recoveryKey('retired'))?.instances).toEqual([]);
  });

  it('returns retired survivors to Home once, keeping a backup until a cold load confirms the write', async () => {
    const store = createMemoryTabStore();
    const homeKey = recoveryKey('custom');
    const retired = recoveryKey('retired');
    await store.save(homeKey, {
      ...savedTabs(['a', 'd'], 'current'),
      hostState: { 'hudson.tabHomeOrder.v1': {
        'group:group': { windowId: 'home', order: ['a', 'b', 'c', 'd'], away: ['b', 'c'] },
      } },
    });
    await store.save(recoveryKey('live'), savedTabs(['live-copy'], 'latest'));
    const backup = {
      ...savedTabs(['c', 'b', 'a', 'live-copy'], 'draft'),
      hostState: { 'hudson.tabReturns.v1': {
        b: { windowId: 'home', groupId: 'group', before: 'd' },
        c: { windowId: 'home', groupId: 'group', before: 'd' },
      } },
    };
    await store.save(retired, backup);
    const recovery = { windowIds: ['retired', 'live'], retiredWindowIds: ['retired'], owners: { a: 'retired', b: 'home' } };
    const host = makeHost(recovery);
    const home = renderWindow(host, 'home', { store, windowId: 'custom' });
    await waitFor(() => expect(host.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: ['live'], retainRetiredWindowIds: ['retired'] },
    }));
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['a', 'b', 'c', 'd']);
    expect(home.ref.current!.tabs.find(tab => tab.active)?.instanceId).toBe('a');
    expect(home.queries.getByRole('textbox')).toHaveValue('current');
    expect(store.snapshot(homeKey)?.instances.find(tab => tab.instanceId === 'b')?.params).toEqual({ draft: 'draft' });
    expect(store.snapshot(homeKey)?.hostState).not.toHaveProperty(['hudson.tabHomeOrder.v1']);
    expect(store.snapshot(retired)).toEqual(backup);
    home.unmount();

    const restarted = makeHost(recovery);
    const next = renderWindow(restarted, 'home', { store, windowId: 'custom' });
    await waitFor(() => expect(restarted.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: ['live'] },
    }));
    expect(next.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['a', 'b', 'c', 'd']);
    expect(store.snapshot(retired)?.instances).toEqual([]);
    expect(store.snapshot(recoveryKey('live'))?.instances[0]?.params).toEqual({ draft: 'latest' });
  });

  it('recreates missing Home and its dock without seeding defaults or opening the retired child', async () => {
    const store = createMemoryTabStore();
    const child = savedTabs(['main-tab', 'bottom-tab'], 'only surviving draft');
    if (child.layout.root.type === 'group') child.layout.root.active = 'bottom-tab';
    await store.save(recoveryKey('retired'), {
      ...child, hostState: { 'hudson.tabReturns.v1': {
        'bottom-tab': { windowId: 'home', groupId: 'lost', dock: 'bottom', before: null },
      } },
    });
    const host = makeHost({ windowIds: ['retired'], retiredWindowIds: ['retired'], owners: {} });
    const home = renderWindow(host, 'home', { store });
    await waitFor(() => expect(host.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: [], retainRetiredWindowIds: ['retired'] },
    }));
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['main-tab', 'bottom-tab']);
    const saved = store.snapshot(recoveryKey('main'))!;
    expect(saved.layout.docks.bottom?.group.active).toBe('bottom-tab');
    expect(saved.layout.focusedGroup).toBe(saved.layout.docks.bottom?.group.id);
    expect(saved.instances[1]?.params).toEqual({ draft: 'only surviving draft' });
  });

  it('honors newer drafts and deliberate closes after a second detach before backup pruning', async () => {
    const store = createMemoryTabStore();
    const older = savedTabs(['draft', 'closed', 'other'], 'older');
    await store.save(recoveryKey('older'), older);
    await store.save(recoveryKey('newer'), savedTabs(['draft'], 'newer'));
    await store.save(recoveryKey('last'), {
      ...savedTabs([], ''),
      recentlyClosed: [{ instance: older.instances[1]!, from: { group: 'group', index: 1 } }],
    });
    const retired = ['older', 'newer', 'last'];
    const host = makeHost({ windowIds: retired, retiredWindowIds: retired, owners: { draft: 'home' } });
    const home = renderWindow(host, 'home', { store });
    await waitFor(() => expect(host.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: [], retainRetiredWindowIds: retired },
    }));
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['draft', 'other']);
    expect(home.queries.getByRole('textbox')).toHaveValue('newer');
  });

  it('does not resurrect a tab explicitly closed in Home while a retired backup remains', async () => {
    const store = createMemoryTabStore();
    const backup = savedTabs(['closed'], 'stale');
    await store.save(recoveryKey('retired'), backup);
    await store.save(recoveryKey('main'), {
      ...savedTabs(['open'], 'current'),
      recentlyClosed: [{ instance: backup.instances[0]!, from: { group: 'group', index: 0 } }],
    });
    const host = makeHost({ windowIds: ['retired'], retiredWindowIds: ['retired'], owners: {} });
    const home = renderWindow(host, 'home', { store });
    await waitFor(() => expect(host.operations).toContainEqual({
      window: 'home', request: { op: 'ready', restoreWindowIds: [] },
    }));
    expect(home.ref.current!.tabs.map(tab => tab.instanceId)).toEqual(['open']);
    expect(store.snapshot(recoveryKey('retired'))?.instances).toEqual([]);
  });

  it('preserves retired backups and defers manifest confirmation if saving Home fails', async () => {
    const memory = createMemoryTabStore();
    const retired = recoveryKey('retired');
    const backup = savedTabs(['last'], 'only copy');
    await memory.save(retired, backup);
    const store: TabStore = { load: memory.load, async save() { throw new Error('disk full'); } };
    const host = makeHost({ windowIds: ['retired'], retiredWindowIds: ['retired'], owners: {} });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderWindow(host, 'home', { store });
      await waitFor(() => expect(host.operations).toContainEqual({ window: 'home', request: { op: 'ready' } }));
      expect(errors).toHaveBeenCalled();
      expect(memory.snapshot(retired)).toEqual(backup);
    } finally {
      errors.mockRestore();
    }
  });

  it('leaves the manifest pending if a child is unreadable', async () => {
    const store = createMemoryTabStore();
    await store.save(recoveryKey('main'), savedTabs(['copy'], 'original'));
    const child = savedTabs(['copy'], 'other');
    await store.save(recoveryKey('child'), { ...child, layout: { ...child.layout, version: 2 as 1 } });
    const host = makeHost({ windowIds: ['child'], owners: { copy: 'child' } });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const home = renderWindow(host, 'home', { store });
      expect(await home.queries.findByRole('textbox')).toHaveValue('original');
      await waitFor(() => expect(host.operations).toContainEqual({ window: 'home', request: { op: 'ready' } }));
      expect(errors).toHaveBeenCalled();
      expect(store.snapshot(recoveryKey('child'))?.layout.version).toBe(2);
    } finally {
      errors.mockRestore();
    }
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
      save: vi.fn<TabStore['save']>(async (key, workspace) => {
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
