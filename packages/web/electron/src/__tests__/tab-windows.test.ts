// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, WebContents } from 'electron';
import type { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKSPACE_TAB_WINDOWS_CHANNEL,
  type TabWindowEvent,
  type TabWindowIdentity,
  type TabWindowRequest,
} from 'hudsonkit/bridge-protocol';
import { createHudsonBridge, type HudsonBridge } from '../bridge';
import { installWorkspaceTabWindows, type HudsonWorkspaceTabWindows } from '../tab-windows';

const fake = vi.hoisted(() => ({
  dispatch: undefined as ((event: unknown, message: unknown) => Promise<unknown>) | undefined,
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Contents extends EventEmitter {
    mainFrame = {};
    url = 'file:///app/index.html';
    destroyed = false;
    zoom = 1;
    offscreen = false;
    isOffscreen = () => this.offscreen;
    isDestroyed = () => this.destroyed;
    getType = () => 'window';
    getURL = () => this.url;
    getZoomFactor = () => this.zoom;
    send(_channel: string, message: { body: unknown }) { this.emit('message', message.body); }
  }
  class Window extends EventEmitter {
    static windows: Window[] = [];
    static focused: Window | null = null;
    static getAllWindows = () => Window.windows;
    static getFocusedWindow = () => Window.focused;
    webContents = new Contents();
    open = true;
    visible = true;
    focusable = true;
    constructor(public bounds: Electron.Rectangle) {
      super();
      Window.windows.push(this);
    }
    isDestroyed = () => !this.open;
    isVisible = () => this.open && this.visible;
    isFocusable = () => this.focusable;
    isMinimized = () => false;
    isAlwaysOnTop = () => false;
    getBounds = () => this.bounds;
    getNormalBounds = () => this.bounds;
    setBounds(bounds: Electron.Rectangle) { this.bounds = bounds; this.emit('move'); }
    getContentBounds = () => ({ ...this.bounds, y: this.bounds.y + 20, height: this.bounds.height - 20 });
    focus = vi.fn(() => { Window.focused = this; this.emit('focus'); });
    close() {
      let prevented = false;
      this.emit('close', { get defaultPrevented() { return prevented; }, preventDefault: () => { prevented = true; } });
      if (!prevented) this.destroy();
    }
    destroy() {
      this.open = false;
      this.webContents.destroyed = true;
      this.webContents.emit('destroyed');
      this.emit('closed');
    }
  }
  return {
    BrowserWindow: Window,
    screen: { getDisplayMatching: () => ({ workArea: { x: -1280, y: 20, width: 1280, height: 700 } }) },
    app: Object.assign(new EventEmitter(), { quit: vi.fn() }),
    dialog: { showMessageBox: vi.fn() },
    ipcMain: {
      handle(_name: string, fn: typeof fake.dispatch) { fake.dispatch = fn; },
      removeHandler() { fake.dispatch = undefined; },
    },
  };
});

import * as electron from 'electron';

interface FakeContents extends WebContents {
  url: string;
  zoom: number;
  offscreen: boolean;
}

interface FakeWindow extends BrowserWindow {
  visible: boolean;
  focusable: boolean;
}

const page = 'file:///app/index.html';
const workspaceId = 'writing';
const tab = { instance: { appId: 'editor', instanceId: 'tab-1', params: { draft: 'Retained' } }, holds: [], awakeHolds: [] };
const extraTab = { ...tab, instance: { ...tab.instance, instanceId: 'tab-2' } };
let bridge: HudsonBridge;
let broker: HudsonWorkspaceTabWindows;
let home: BrowserWindow;
let detached: BrowserWindow | undefined;
const openWindow = vi.fn();

function makeWindow(x = 0, y = 0): BrowserWindow {
  return new electron.BrowserWindow({ x, y, width: 600, height: 400 });
}

function request(window: BrowserWindow, body: unknown, subframe = false) {
  const sender = window.webContents;
  const senderFrame = subframe ? {} : sender.mainFrame;
  return fake.dispatch!({ sender, senderFrame }, body);
}

function command(window: BrowserWindow, body: TabWindowRequest) {
  return request(window, { op: 'channel.request', channel: WORKSPACE_TAB_WINDOWS_CHANNEL, body });
}

function watch(window: BrowserWindow) {
  const events: TabWindowEvent[] = [];
  (window.webContents as EventEmitter).on('message', (event: TabWindowEvent) => events.push(event));
  return events;
}

async function ready(window: BrowserWindow, id = workspaceId, homeStoreId?: string) {
  const identity = await command(window, { op: 'register', workspaceId: id, homeStoreId });
  await command(window, { op: 'ready' });
  return identity;
}

async function ack(window: BrowserWindow, events: TabWindowEvent[], phase: 'prepare' | 'apply' | 'commit', accepted = true) {
  const event = await vi.waitFor(() => {
    const found = events.find((item) =>
      phase === 'commit' ? item.event === 'finish' && item.committed : item.event === phase);
    if (!found || !('transferId' in found)) throw new Error('Waiting for transfer phase');
    return found;
  });
  expect(await command(window, { op: 'ack', phase, transferId: event.transferId, accepted })).toBe(true);
  return event;
}

async function detach(homeStoreId?: string) {
  await ready(home, workspaceId, homeStoreId);
  const result = command(home, { op: 'move', tabs: [tab], target: { kind: 'new' } });
  expect(detached).toBeDefined();
  const child = detached!;
  const events = watch(child);
  await ready(child, workspaceId, homeStoreId);
  await ack(child, events, 'prepare');
  await ack(child, events, 'apply');
  await ack(child, events, 'commit');
  expect(await result).toEqual({ status: 'moved' });
  expect(events.at(-1)).toMatchObject({ event: 'settled' });
  return child;
}

beforeEach(() => {
  Object.assign(electron.BrowserWindow, { windows: [], focused: null });
  vi.mocked(electron.app.quit).mockClear();
  vi.mocked(electron.dialog.showMessageBox).mockReset().mockResolvedValue({ response: 0, checkboxChecked: false });
  detached = undefined;
  bridge = createHudsonBridge();
  openWindow.mockReset().mockImplementation(() => (detached = makeWindow(800)));
  broker = installWorkspaceTabWindows(bridge, { openWindow });
  home = makeWindow();
  broker.attach(home, page);
});

afterEach(() => {
  broker.dispose();
  bridge.dispose();
});

describe('workspace tab windows', () => {
  it('advertises the capability only to enrolled top-level documents', async () => {
    const unrelated = makeWindow(800);
    bridge.attach(unrelated.webContents);
    expect(await request(home, { op: 'hello', version: 1 })).toMatchObject({
      channels: [WORKSPACE_TAB_WINDOWS_CHANNEL],
    });
    expect(await request(home, { op: 'hello', version: 1 }, true)).toMatchObject({ channels: [] });
    expect(await request(unrelated, { op: 'hello', version: 1 })).toMatchObject({ channels: [] });
    await expect(command(unrelated, { op: 'register', workspaceId })).rejects.toThrow('not_allowed');
    (home.webContents as FakeContents).url = 'file:///other/index.html';
    await expect(command(home, { op: 'register', workspaceId })).rejects.toThrow('not_allowed');
  });

  it('waits for the new window, authenticates both phases and retains whatever the target rejects', async () => {
    const identity = await ready(home);
    const movement = command(home, { op: 'move', tabs: [tab], target: { kind: 'new' } });
    const child = detached!;
    const events = watch(child);
    child.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(await command(child, { op: 'register', workspaceId })).toMatchObject({
      detached: true, homeWindowId: (identity as { windowId: string }).windowId,
    });
    expect(events).toHaveLength(0);
    await command(child, { op: 'ready' });
    const prepare = events[0]!;
    expect(prepare).toMatchObject({ event: 'prepare', tabs: [tab], home: false });
    if (prepare.event !== 'prepare') throw new Error('No prepare event');
    expect(await command(home, { op: 'ack', transferId: prepare.transferId, phase: 'prepare', accepted: true })).toBe(false);
    expect(await command(child, { op: 'ack', transferId: prepare.transferId, phase: 'apply', accepted: true })).toBe(false);
    await ack(child, events, 'prepare');
    await ack(child, events, 'apply', false);
    expect(await movement).toEqual({ status: 'rejected' });
    expect(events.at(-1)).toMatchObject({ event: 'finish', committed: false });
    expect(home.isDestroyed()).toBe(false);
    expect(child.isDestroyed()).toBe(true);
  });

  it('rejects overlapping app windows outside the workspace and maps owned content points through zoom', async () => {
    const child = await detach();
    const unrelated = makeWindow(1600);
    broker.attach(unrelated, page);
    await ready(unrelated);
    await expect(command(home, { op: 'move', tabs: [tab], target: { kind: 'point', x: 1650, y: 100 } }))
      .resolves.toEqual({ status: 'rejected' });
    await expect(command(home, { op: 'move', tabs: [tab], target: { kind: 'point', x: 900, y: 10 } }))
      .resolves.toEqual({ status: 'rejected' });
    await expect(command(home, { op: 'move', tabs: [tab], target: { kind: 'point', x: 100, y: 100 } }))
      .resolves.toEqual({ status: 'local' });

    (child.webContents as FakeContents).zoom = 2;
    const events = watch(child);
    const moving = command(home, { op: 'move', tabs: [extraTab], target: { kind: 'point', x: 900, y: 100 } });
    const prepare = await ack(child, events, 'prepare');
    expect(prepare).toMatchObject({ tabs: [extraTab], point: { x: 50, y: 40 } });
    await ack(child, events, 'apply');
    await ack(child, events, 'commit');
    await expect(moving).resolves.toEqual({ status: 'moved' });
  });

  it('routes transient hover only to eligible sibling content and clears it on leave, cancellation or navigation', async () => {
    const child = await detach();
    const events = watch(child);
    const homeEvents = watch(home);
    const unrelated = makeWindow(1600);
    broker.attach(unrelated, page);
    await ready(unrelated);
    const unrelatedEvents = watch(unrelated);
    (child.webContents as FakeContents).zoom = 2;

    const point = { x: 900, y: 100 };
    const preview = { event: 'hover', point: { x: 50, y: 40 } };
    const clear = { event: 'hover', point: null };
    await command(home, { op: 'hover', point });
    await command(home, { op: 'hover', point });
    expect(events).toEqual([preview]);

    await command(home, { op: 'hover', point: { x: 1650, y: 100 } });
    expect(unrelatedEvents).toEqual([]);
    expect(events).toEqual([preview, clear]);

    await command(home, { op: 'hover', point });
    await command(home, { op: 'hover', point: null });
    await command(home, { op: 'hover', point: { x: 900, y: 10 } });
    expect(events).toEqual([preview, clear, preview, clear]);

    await command(home, { op: 'hover', point });
    home.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(events).toEqual([preview, clear, preview, clear, preview, clear]);
    expect(homeEvents).toEqual([]);
  });

  it('hands focus to the visible destination only after the move commits', async () => {
    const child = await detach();
    home.focus();
    const events = watch(child);
    const tabWithHint = { ...extraTab, dockBack: { windowId: 'home', groupId: 'right', before: null, index: 0, dock: 'right' as const } };
    const moving = command(home, { op: 'move', tabs: [tabWithHint], target: { kind: 'point', x: 900, y: 100 } });
    expect(await ack(child, events, 'prepare')).toMatchObject({ tabs: [tabWithHint] });
    await ack(child, events, 'apply');
    expect(child.focus).not.toHaveBeenCalled();
    await ack(child, events, 'commit');
    await expect(moving).resolves.toEqual({ status: 'moved' });
    expect(child.focus).toHaveBeenCalledOnce();
  });

  it.each(['background', 'focus changed', 'hidden', 'offscreen', 'not focusable'] as const)(
    'commits a valid transfer without taking focus when %s', async (condition) => {
      if (condition !== 'background') home.focus();
      await ready(home);
      const movement = command(home, { op: 'move', tabs: [tab], target: { kind: 'new' } });
      const child = detached! as FakeWindow;
      const events = watch(child);
      await ready(child);
      await ack(child, events, 'prepare');
      await ack(child, events, 'apply');
      if (condition === 'focus changed') makeWindow(1600).focus();
      if (condition === 'hidden') child.visible = false;
      if (condition === 'offscreen') (child.webContents as FakeContents).offscreen = true;
      if (condition === 'not focusable') child.focusable = false;
      await ack(child, events, 'commit');
      await expect(movement).resolves.toEqual({ status: 'moved' });
      expect(child.focus).not.toHaveBeenCalled();
    },
  );

  it('aborts an import when the source document unloads between phases', async () => {
    const child = await detach();
    const events = watch(child);
    const moving = command(home, { op: 'move', tabs: [extraTab], target: { kind: 'point', x: 900, y: 100 } });
    await ack(child, events, 'prepare');
    home.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await expect(moving).resolves.toEqual({ status: 'rejected' });
    expect(events.at(-1)).toMatchObject({ event: 'finish', committed: false });
    expect(child.isDestroyed()).toBe(false);
  });

  it('keeps a detached window in its logical workspace when the home document switches workspaces', async () => {
    const child = await detach();
    const events = watch(home);
    await ready(home, 'other-workspace');
    await expect(command(child, { op: 'register', workspaceId: 'other-workspace' })).rejects.toThrow('not_allowed');
    await expect(command(child, { op: 'move', tabs: [tab], target: { kind: 'home' } }))
      .resolves.toEqual({ status: 'rejected' });
    expect(events).toHaveLength(0);
    expect(child.isDestroyed()).toBe(false);
  });

  it('passes an outside release to the opt-in factory and keeps the source on creation refusal', async () => {
    await ready(home);
    openWindow.mockReturnValueOnce(null);
    await expect(command(home, { op: 'move', tabs: [tab], target: { kind: 'point', x: 750, y: 350 } }))
      .resolves.toEqual({ status: 'rejected' });
    expect(openWindow).toHaveBeenCalledWith({ source: home, home, workspaceId, point: { x: 750, y: 350 } });
    expect(home.isDestroyed()).toBe(false);
    expect(detached).toBeUndefined();
  });

  it('validates optional transfer generations before creating a destination', async () => {
    await ready(home);
    for (const transferGeneration of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = { ...tab, instance: { ...tab.instance, transferGeneration } };
      await expect(command(home, { op: 'move', tabs: [invalid], target: { kind: 'new' } }))
        .resolves.toEqual({ status: 'rejected' });
    }
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('waits for the recipient to finish saving and preserves the source on a failed commit', async () => {
    const child = await detach();
    home.focus();
    const events = watch(child);
    const moved = vi.fn();
    const moving = command(home, { op: 'move', tabs: [extraTab], target: { kind: 'point', x: 900, y: 100 } }).then(moved);
    await ack(child, events, 'prepare');
    await ack(child, events, 'apply');
    expect(moved).not.toHaveBeenCalled();
    await ack(child, events, 'commit', false);
    await moving;
    expect(moved).toHaveBeenCalledWith({ status: 'rejected' });
    expect(child.focus).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ event: 'finish', committed: false });
  });

  it('keeps a detached window open until return succeeds and drains it before app quit', async () => {
    const child = await detach();
    const childEvents = watch(child);
    const homeEvents = watch(home);
    const quitting = { preventDefault: vi.fn() };
    electron.app.emit('before-quit', quitting);
    expect(quitting.preventDefault).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(childEvents).toContainEqual({ event: 'return' }));
    expect(child.isDestroyed()).toBe(false);
    await command(child, { op: 'cancelReturn' });
    await vi.waitFor(() => expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce());
    expect(electron.app.quit).not.toHaveBeenCalled();
    childEvents.length = 0;

    electron.app.emit('before-quit', quitting);
    await vi.waitFor(() => expect(childEvents).toContainEqual({ event: 'return' }));
    const movement = command(child, { op: 'move', tabs: [tab, extraTab], target: { kind: 'home' } });
    const prepare = await ack(home, homeEvents, 'prepare');
    expect(prepare).toMatchObject({ tabs: [tab, extraTab], home: true });
    await ack(home, homeEvents, 'apply');
    await ack(home, homeEvents, 'commit');
    await expect(movement).resolves.toEqual({ status: 'moved' });
    expect(child.isDestroyed()).toBe(false);
    await command(child, { op: 'close' });
    expect(child.isDestroyed()).toBe(true);
    await vi.waitFor(() => expect(electron.app.quit).toHaveBeenCalledOnce());
  });

  it('lets the user explicitly close an unresponsive detached window and continue quitting', async () => {
    const child = await detach();
    child.webContents.emit('render-process-gone');
    vi.mocked(electron.dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    const quitting = { preventDefault: vi.fn() };
    electron.app.emit('before-quit', quitting);
    expect(quitting.preventDefault).toHaveBeenCalledOnce();
    expect(child.isDestroyed()).toBe(false);
    await vi.waitFor(() => expect(electron.app.quit).toHaveBeenCalledOnce());
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(child, expect.objectContaining({
      defaultId: 0,
      buttons: ['Keep Window Open', 'Close Window'],
    }));
    expect(child.isDestroyed()).toBe(true);
  });
});

describe('detached window recovery', () => {
  let directory: string;
  const store = 'main';
  function register(window = home, homeStoreId = store, workspace = workspaceId) {
    return command(window, { op: 'register', workspaceId: workspace, homeStoreId }) as Promise<TabWindowIdentity>;
  }
  function restart(url = page) {
    broker.dispose();
    Object.assign(electron.BrowserWindow, { windows: [], focused: null });
    broker = installWorkspaceTabWindows(bridge, { openWindow, recoveryDirectory: directory });
    home = makeWindow();
    (home.webContents as FakeContents).url = url;
    broker.attach(home, url);
  }
  function indexPath() {
    const names = readdirSync(directory);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[\da-f]{64}\.json$/);
    return join(directory, names[0]!);
  }
  function readIndex() {
    const content = readFileSync(indexPath(), 'utf8');
    expect(content).not.toMatch(/Retained|draft|workbench|file:|writing|main|editor/);
    return JSON.parse(content);
  }
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hudson-electron-index-'));
    restart();
  });
  afterEach(() => {
    broker.dispose();
    rmSync(directory, { recursive: true, force: true });
  });

  it('journals the source before destination commit, then switches ownership before release', async () => {
    const first = await register();
    await command(home, { op: 'ready' });
    const movement = command(home, { op: 'move', tabs: [tab], target: { kind: 'new' } });
    const child = detached!;
    const events = watch(child);
    const childId = (await register(child)).windowId;
    await command(child, { op: 'ready' });
    await ack(child, events, 'prepare');
    await ack(child, events, 'apply');
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ event: 'finish', committed: true }));
    expect(readIndex()).toMatchObject({
      homeId: first.windowId, windows: [{ id: childId }], owners: { 'tab-1': first.windowId },
    });
    await ack(child, events, 'commit');
    await expect(movement).resolves.toEqual({ status: 'moved' });
    expect(readIndex().owners).toEqual({ 'tab-1': childId });
    restart();
    const restored = await register();
    expect(restored).toEqual({
      ...first, recovery: { windowIds: [childId], owners: { 'tab-1': childId } },
    });
    // A reload before a successful reconciliation must keep the ownership hints.
    home.webContents.emit('render-process-gone');
    expect(await register()).toEqual(restored);
    await command(home, { op: 'ready' });
    await expect(command(home, { op: 'move', tabs: [tab], target: { kind: 'new' } }))
      .resolves.toEqual({ status: 'rejected' });
    await expect(command(home, { op: 'ready', restoreWindowIds: ['not-enrolled'] })).rejects.toThrow('not_allowed');
    await expect(command(home, { op: 'ready', restoreWindowIds: [childId, childId] })).rejects.toThrow('not_allowed');
    expect(readIndex().owners).toEqual({ 'tab-1': childId });
    expect(openWindow).toHaveBeenCalledTimes(1);
    await command(home, { op: 'ready', restoreWindowIds: [] });
    expect(readIndex()).toMatchObject({ windows: [], retiredWindowIds: [childId], owners: { 'tab-1': childId } });
    expect(openWindow).toHaveBeenCalledTimes(1);
  });

  it('retains a docked snapshot until a later cold launch confirms the home already has its tabs', async () => {
    const child = await detach(store);
    const { windowId: id, homeWindowId } = await register(child);
    const events = watch(home);
    const dock = command(child, { op: 'move', tabs: [tab], target: { kind: 'home' } });
    await ack(home, events, 'prepare');
    await ack(home, events, 'apply');
    await ack(home, events, 'commit');
    expect(await dock).toEqual({ status: 'moved' });
    await command(child, { op: 'close' });
    const retired = { retiredWindowIds: [id], owners: { 'tab-1': homeWindowId } };
    expect(readIndex()).toMatchObject({ ...retired, windows: [] });
    expect((await register()).recovery).toBeUndefined();
    await ready(home, 'other-workspace');
    expect((await register()).recovery).toBeUndefined();
    restart();
    expect((await register()).recovery).toEqual({ ...retired, windowIds: [id] });
    await expect(command(home, { op: 'ready', restoreWindowIds: [id] })).rejects.toThrow('not_allowed');
    await expect(command(home, { op: 'ready', restoreWindowIds: [], retainRetiredWindowIds: [homeWindowId] }))
      .rejects.toThrow('not_allowed');
    await command(home, { op: 'ready', restoreWindowIds: [], retainRetiredWindowIds: [id] });
    expect(readIndex()).toMatchObject(retired);
    // A duplicate ready or a live renderer reload cannot certify disk durability.
    await command(home, { op: 'ready', restoreWindowIds: [] });
    home.webContents.emit('render-process-gone');
    expect((await register()).recovery).toBeUndefined();
    expect(readIndex()).toMatchObject(retired);
    restart();
    expect((await register()).recovery).toEqual({ ...retired, windowIds: [id] });
    await command(home, { op: 'ready', restoreWindowIds: [] });
    expect(readIndex()).toMatchObject({ windows: [], retiredWindowIds: [], owners: {} });
    restart();
    expect((await register()).recovery).toBeUndefined();
    expect(openWindow).toHaveBeenCalledTimes(1);
  });

  it('keeps backups in retirement order across repeated interrupted launches', async () => {
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const child = await detach(store);
      ids.push((await register(child)).windowId);
      await command(child, { op: 'close' });
    }
    restart();
    expect((await register()).recovery?.retiredWindowIds).toEqual(ids);
    await command(home, { op: 'ready', restoreWindowIds: [], retainRetiredWindowIds: [...ids].reverse() });
    restart();
    expect((await register()).recovery?.retiredWindowIds).toEqual(ids);
  });

  it('reports only other active owners and cancels a superseded transfer before re-registration', async () => {
    const child = await detach(store);
    const { windowId: id, homeWindowId } = await register(child);
    const known = { 'tab-1': id };
    home.webContents.emit('render-process-gone');
    expect((await register()).liveOwners).toEqual(known);
    expect((await register(child)).liveOwners).toBeUndefined();
    await command(home, { op: 'ready' });
    const events = watch(child);
    const moving = command(home, { op: 'move', tabs: [extraTab], target: { kind: 'point', x: 900, y: 100 } });
    await ack(child, events, 'prepare');
    await ack(child, events, 'apply');
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ event: 'finish', committed: true }));
    expect((await register(child)).liveOwners).toEqual({ 'tab-2': homeWindowId });
    await expect(moving).resolves.toEqual({ status: 'rejected' });
    expect(events.at(-1)).toMatchObject({ event: 'finish', committed: false });
    expect((await register()).liveOwners).toEqual(known);
    await command(child, { op: 'close' });
    expect((await register()).liveOwners).toBeUndefined();
  });

  it.each(['beforeunload', 'close'] as const)('reopens previously closed children after a %s veto, then drains manual close', async veto => {
    const child = await detach(store);
    const identity = await register(child);
    const before = home.listenerCount('close');
    electron.app.emit('before-quit', { preventDefault: vi.fn() });
    child.close();
    expect(child.isDestroyed()).toBe(true);
    if (veto === 'beforeunload') {
      home.webContents.emit('will-prevent-unload', { defaultPrevented: false });
    } else {
      home.once('close', event => event.preventDefault());
      home.close();
    }
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalledTimes(2));
    expect(home.listenerCount('close')).toBe(before);
    expect(home.webContents.listenerCount('will-prevent-unload')).toBe(0);
    const reopened = detached!;
    expect(await ready(reopened, workspaceId, store)).toEqual(identity);
    const events = watch(reopened);
    reopened.close();
    await vi.waitFor(() => expect(events).toContainEqual({ event: 'return' }));
    expect(reopened.isDestroyed()).toBe(false);
  });

  it('respects an overridden beforeunload veto and tears down temporary quit listeners', async () => {
    const child = await detach(store);
    electron.app.emit('before-quit', { preventDefault: vi.fn() });
    child.close();
    const veto = { defaultPrevented: false };
    home.webContents.emit('will-prevent-unload', veto);
    veto.defaultPrevented = true;
    await new Promise(resolve => setImmediate(resolve));
    expect(openWindow).toHaveBeenCalledTimes(1);
    home.close();
    electron.app.emit('will-quit', {});
    expect(home.webContents.listenerCount('will-prevent-unload')).toBe(0);
    expect(home.isDestroyed()).toBe(true);
  });

  it('retains children through quit, restores safe bounds and focus once, and retires an explicitly closed child', async () => {
    const child = await detach(store);
    const events = watch(child);
    const original = await register(child);
    child.setBounds({ x: 6000, y: -700, width: 650, height: 1200 });
    child.focus();
    const quit = { preventDefault: vi.fn() };
    electron.app.emit('before-quit', quit);
    expect(quit.preventDefault).not.toHaveBeenCalled();
    child.close();
    home.close();
    expect(child.isDestroyed()).toBe(true);
    expect(home.isDestroyed()).toBe(true);
    expect(events).toHaveLength(0);
    expect(readIndex().focusedId).toBe(original.windowId);
    restart();
    const identity = await register();
    expect(identity.windowId).toBe(original.homeWindowId);
    home.focus();
    const readyBody: TabWindowRequest = { op: 'ready', restoreWindowIds: [original.windowId] };
    await command(home, readyBody);
    const restored = detached!;
    expect(readIndex().owners).toEqual({ 'tab-1': original.windowId });
    expect(restored).not.toBe(child);
    expect(restored.getBounds()).toEqual({ x: -650, y: 20, width: 650, height: 700 });
    expect(restored.focus).toHaveBeenCalledOnce();
    expect(await register(restored)).toEqual(original);
    await command(restored, { op: 'ready' });
    await command(home, readyBody);
    home.webContents.emit('render-process-gone');
    expect((await register()).recovery).toBeUndefined();
    await command(home, { op: 'ready' });
    expect(openWindow).toHaveBeenCalledTimes(2);
    const returns = watch(restored);
    restored.close();
    await vi.waitFor(() => expect(returns).toContainEqual({ event: 'return' }));
    expect(restored.isDestroyed()).toBe(false);
    await command(restored, { op: 'close' });
    expect(restored.isDestroyed()).toBe(true);
    restart();
    expect((await register()).recovery?.retiredWindowIds).toEqual([original.windowId]);
    await command(home, { op: 'ready', restoreWindowIds: [] });
    expect(openWindow).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('defers native child focus until show, retaining family focus %s', async (retainFocus) => {
    const child = await detach(store);
    child.focus();
    restart();
    const { recovery } = await register();
    home.focus();
    openWindow.mockImplementationOnce(() => {
      detached = makeWindow(800);
      (detached as FakeWindow).visible = false;
      return detached;
    });
    await command(home, { op: 'ready', restoreWindowIds: recovery!.windowIds });
    expect(detached!.focus).not.toHaveBeenCalled();
    if (!retainFocus) makeWindow(1600).focus();
    (detached as FakeWindow).visible = true;
    detached!.emit('show');
    expect(detached!.focus).toHaveBeenCalledTimes(retainFocus ? 1 : 0);
  });

  it('isolates active homes, documents, workspaces and stores without duplicating an existing family', async () => {
    const child = await detach(store);
    const original = await register(child);
    const other = makeWindow(1600);
    broker.attach(other, page);
    await expect(register(other)).rejects.toThrow('not_allowed');
    await expect(register(child, 'another')).rejects.toThrow('not_allowed');
    expect((await register(home, 'another')).windowId).not.toBe(original.homeWindowId);
    await expect(register(other)).rejects.toThrow('not_allowed');
    expect((await register(home, store, 'other-workspace')).windowId).not.toBe(original.homeWindowId);
    expect(await register()).toEqual({
      windowId: original.homeWindowId, homeWindowId: original.homeWindowId, detached: false,
      liveOwners: { 'tab-1': original.windowId },
    });
    await command(home, { op: 'ready' });
    expect(openWindow).toHaveBeenCalledTimes(1);
    restart(page + '?alternate');
    expect((await register()).recovery).toBeUndefined();
    restart(page + '#home');
    expect((await register()).recovery?.windowIds).toEqual([original.windowId]);
  });

  it('keeps the source when the index becomes unwritable before transfer and cleans up the child', async () => {
    await ready(home, workspaceId, store);
    const movement = command(home, { op: 'move', tabs: [tab], target: { kind: 'new' } });
    const child = detached!;
    const events = watch(child);
    await ready(child, workspaceId, store);
    await ack(child, events, 'prepare');
    const backup = directory + '-moved';
    renameSync(directory, backup);
    writeFileSync(directory, 'Unavailable');
    try {
      await ack(child, events, 'apply');
      await expect(movement).resolves.toEqual({ status: 'rejected' });
      expect(events.at(-1)).toMatchObject({ event: 'finish', committed: false });
      expect(events).not.toContainEqual(expect.objectContaining({ event: 'finish', committed: true }));
      expect(child.isDestroyed()).toBe(true);
      expect(home.isDestroyed()).toBe(false);
    } finally {
      rmSync(directory);
      renameSync(backup, directory);
    }
  });

  it('refuses corrupt metadata without replacing it and uses no index without a store', async () => {
    await detach();
    expect(readdirSync(directory)).toEqual([]);
    restart();
    await register();
    const file = indexPath();
    writeFileSync(file, '{"version":1,"homeId":"../../other"}');
    restart();
    await expect(register()).rejects.toThrow('not_allowed');
    expect(readFileSync(file, 'utf8')).toBe('{"version":1,"homeId":"../../other"}');
  });
});
