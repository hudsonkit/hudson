// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A fake electron: ipcMain/ipcRenderer wired to each other, so the main and
// preload halves can be tested end to end without launching Electron.
const fake = vi.hoisted(() => {
  type Listener = (event: unknown, payload: unknown) => void;
  type Event = { sender: unknown; senderFrame: unknown };
  const handlers = new Map<string, (event: Event, message: unknown) => unknown>();
  const rendererListeners = new Map<string, Set<Listener>>();
  const exposed: Record<string, unknown> = {};
  const menus: { template: Electron.MenuItemConstructorOptions[] }[] = [];

  class FakeContents {
    mainFrame = {};
    getType = () => 'window';
    destroyed = false;
    sent: Array<{ channel: string; payload: unknown }> = [];
    private destroyListeners: Array<() => void> = [];
    isDestroyed() {
      return this.destroyed;
    }
    send(channel: string, payload: unknown) {
      this.sent.push({ channel, payload });
      for (const l of rendererListeners.get(channel) ?? []) l({}, payload);
    }
    once(event: string, listener: () => void) {
      if (event === 'destroyed') this.destroyListeners.push(listener);
    }
    destroy() {
      this.destroyed = true;
      for (const l of this.destroyListeners) l();
    }
    setWindowOpenHandler = vi.fn();
  }

  const contents = new FakeContents();
  const invoke = (channel: string, message: unknown, sender: unknown = contents, senderFrame = (sender as FakeContents).mainFrame) => {
    const handler = handlers.get(channel);
    if (!handler) return Promise.reject(new Error(`no handler for ${channel}`));
    return Promise.resolve().then(() => handler({ sender, senderFrame }, message));
  };

  return { handlers, rendererListeners, exposed, menus, FakeContents, contents, invoke };
});

vi.mock('electron', () => {
  class BrowserWindow {
    static last: BrowserWindow | null = null;
    static getFocusedWindow = vi.fn(() => null);
    webContents = new fake.FakeContents();
    loadURL = vi.fn(async () => {});
    loadFile = vi.fn(async () => {});
    once = vi.fn();
    constructor(public options: Record<string, unknown>) {
      BrowserWindow.last = this;
    }
  }
  function getMenuItemById(template: Electron.MenuItemConstructorOptions[], id: string): Electron.MenuItemConstructorOptions | null {
    for (const item of template) {
      if (item.id === id) return item;
      if (Array.isArray(item.submenu)) {
        const match = getMenuItemById(item.submenu, id);
        if (match) return match;
      }
    }
    return null;
  }
  return {
    ipcMain: {
      handle: (channel: string, fn: (event: { sender: unknown }, message: unknown) => unknown) => {
        if (fake.handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
        fake.handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => fake.handlers.delete(channel),
    },
    ipcRenderer: {
      invoke: (channel: string, message: unknown) => fake.invoke(channel, message),
      on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
        let set = fake.rendererListeners.get(channel);
        if (!set) fake.rendererListeners.set(channel, (set = new Set()));
        set.add(listener);
      },
    },
    contextBridge: {
      exposeInMainWorld: (key: string, value: unknown) => {
        fake.exposed[key] = value;
      },
    },
    BrowserWindow,
    shell: { openExternal: vi.fn(async () => {}) },
    app: { name: 'Test', quit: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
    Menu: {
      buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => ({
        template,
        getMenuItemById: (id: string) => getMenuItemById(template, id),
      }),
      setApplicationMenu: (menu: typeof fake.menus[number]) => fake.menus.push(menu),
      getApplicationMenu: () => fake.menus.at(-1),
    },
  };
});

import * as electron from 'electron';
import {
  HUDSON_ELECTRON_EVENT,
  HUDSON_ELECTRON_GLOBAL,
  HUDSON_ELECTRON_REQUEST,
  WORKSPACE_PANEL_COMMANDS_CHANNEL,
  WORKSPACE_SHORTCUTS_CHANNEL,
  type ElectronBridgeGlobal,
} from 'hudsonkit/bridge-protocol';
import type { ActivitySnapshot } from 'hudsonkit';
import commands from '../../../hudsonkit/__tests__/fixtures/workspace-commands.json';
import settings from '../../../hudsonkit/__tests__/fixtures/workspace-settings.json';
import { connectElectronBridge, createElectronAdapter } from '../../../hudsonkit/src/platform/electron';
import { createHudsonBridge, type HudsonBridge } from '../bridge';
import { createPreloadBridge } from '../preload-api';
import { createHudsonWindow, HUDSON_PRELOAD } from '../window';
import { hudsonMenuTemplate, installHudsonMenu, TAB_MENU_COMMANDS, TAB_PANEL_MENU_COMMANDS, TAB_SHELL_MENU_COMMANDS, type HudsonMenuCommand } from '../menu';

const recording: ActivitySnapshot = {
  ref: { kind: 'recording', id: 'r1' },
  state: 'running',
  lifetime: 'host',
  title: 'Standup',
  controls: ['pause', 'stop'],
};

const request = (message: unknown, sender?: unknown) => fake.invoke(HUDSON_ELECTRON_REQUEST, message, sender);

let bridge: HudsonBridge | null = null;
beforeEach(() => {
  bridge?.dispose();
  bridge = null;
  fake.rendererListeners.clear();
  fake.menus.length = 0;
  fake.contents.sent = [];
  fake.contents.destroyed = false;
});

describe('createHudsonBridge (main)', () => {
  it('answers hello with what it serves', async () => {
    bridge = createHudsonBridge();
    bridge.attach(fake.contents as never);
    expect(await request({ op: 'hello', version: 1 })).toEqual({ version: 1, capabilities: ['commands'], channels: [] });

    bridge.setActivities({ list: () => [], send: () => {} });
    bridge.setChannel('scoutSettings', () => 'ok');
    expect(await request({ op: 'hello', version: 1 })).toEqual({
      version: 1,
      capabilities: ['commands', 'activities', 'channels'],
      channels: ['scoutSettings'],
    });
  });

  it('refuses pages it was not attached to', async () => {
    bridge = createHudsonBridge();
    await expect(request({ op: 'hello', version: 1 }, new fake.FakeContents())).rejects.toThrow('not_allowed');
  });

  it('relays activities and validates what crosses', async () => {
    const send = vi.fn();
    bridge = createHudsonBridge({ activities: { list: async () => [recording, { bogus: true } as never], send } });
    bridge.attach(fake.contents as never);
    expect(await request({ op: 'activities.list' })).toEqual([recording]);
    await request({ op: 'activities.send', ref: { kind: 'recording', id: 'r1', extra: 1 }, command: 'stop' });
    expect(send).toHaveBeenCalledWith({ kind: 'recording', id: 'r1' }, 'stop', undefined);
    await expect(request({ op: 'activities.send', command: 'stop' })).rejects.toThrow('malformed_request');
    await expect(request({ op: 'nope' })).rejects.toThrow('unsupported_op');
    await expect(request('hi')).rejects.toThrow('malformed_request');
  });

  it('routes channel requests and posts, and refuses unknown channels', async () => {
    const handler = vi.fn((body: unknown) => ({ echoed: body }));
    bridge = createHudsonBridge({ channels: { scoutSettings: handler } });
    bridge.attach(fake.contents as never);
    expect(await request({ op: 'channel.request', channel: 'scoutSettings', body: { method: 'snapshot' } })).toEqual({
      echoed: { method: 'snapshot' },
    });
    expect(await request({ op: 'channel.post', channel: 'scoutSettings', body: 1 })).toBeNull();
    expect(handler).toHaveBeenCalledTimes(2);
    await expect(request({ op: 'channel.request', channel: 'scoutGlass' })).rejects.toThrow('No host channel "scoutGlass"');
  });

  it('sends commands, activity and channel events to attached pages only', () => {
    bridge = createHudsonBridge();
    const other = new fake.FakeContents();
    bridge.attach(fake.contents as never);
    bridge.send('tabs.close');
    bridge.publish(recording);
    bridge.emit('scoutSettings', { kind: 'snapshot' });
    expect(fake.contents.sent.map((s) => s.payload)).toEqual([
      { type: 'command', command: 'tabs.close' },
      { type: 'activity', snapshot: recording },
      { type: 'channel', channel: 'scoutSettings', body: { kind: 'snapshot' } },
    ]);
    expect(other.sent).toEqual([]);
    expect(() => bridge!.publish({ nope: 1 } as never)).toThrow();
  });

  it('forgets destroyed pages', () => {
    bridge = createHudsonBridge();
    bridge.attach(fake.contents as never);
    fake.contents.destroy();
    bridge.send('tabs.next');
    expect(fake.contents.sent).toEqual([]);
  });

  it('allows one bridge at a time', () => {
    bridge = createHudsonBridge();
    expect(() => createHudsonBridge()).toThrow('already exists');
    bridge.dispose();
    bridge = createHudsonBridge();
  });
});

describe('preload + hudsonkit adapter, end to end', () => {
  const page = () => {
    const global = createPreloadBridge(electron.ipcRenderer as never);
    return { [HUDSON_ELECTRON_GLOBAL]: global } as unknown as Window;
  };

  it('replays events sent before the page subscribed, and drops stale commands', async () => {
    bridge = createHudsonBridge({ activities: { list: () => [recording], send: () => {} } });
    bridge.attach(fake.contents as never);
    const win = page();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now - 10_000);
    bridge.send('tabs.stale');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    bridge.send('tabs.close');
    bridge.publish(recording);

    const adapter = createElectronAdapter({ window: win });
    const commands: string[] = [];
    const snapshots: ActivitySnapshot[] = [];
    adapter.commands!.subscribe((c) => commands.push(c));
    adapter.activities!.subscribe((s) => snapshots.push(s));
    vi.restoreAllMocks();
    expect(commands).toEqual(['tabs.close']);
    expect(snapshots).toEqual([recording]);
    expect(await adapter.activities!.list()).toEqual([recording]);
  });

  it('carries app channels both ways', async () => {
    bridge = createHudsonBridge({ channels: { scoutSettings: (body) => ({ ok: true, body }) } });
    bridge.attach(fake.contents as never);
    const adapter = createElectronAdapter({ window: page() });
    const settings = adapter.channels!.channel('scoutSettings');
    expect(await settings.request({ method: 'snapshot' })).toEqual({ ok: true, body: { method: 'snapshot' } });
    expect(await adapter.channels!.has('scoutSettings')).toBe(true);
    expect(await adapter.channels!.has('scoutGlass')).toBe(false);

    const pushed: unknown[] = [];
    settings.subscribe((b) => pushed.push(b));
    bridge.emit('scoutSettings', { kind: 'snapshot', theme: 'dark' });
    bridge.emit('scoutCompanion', { ignored: true });
    expect(pushed).toEqual([{ kind: 'snapshot', theme: 'dark' }]);
  });

  it('keeps explicit bridges, and stays inert without the preload', () => {
    const commands = { subscribe: () => () => {} };
    expect(createElectronAdapter({ commands, window: {} as Window }).commands).toBe(commands);
    const bare = createElectronAdapter({ window: {} as Window });
    expect(bare.commands).toBeUndefined();
    expect(bare.channels).toBeUndefined();
    expect(connectElectronBridge({} as Window)).toBeNull();
  });

  it('exposes one global with the protocol version', () => {
    const global = createPreloadBridge(electron.ipcRenderer as never) as ElectronBridgeGlobal;
    expect(global.version).toBe(1);
    expect(fake.rendererListeners.get(HUDSON_ELECTRON_EVENT)?.size).toBe(1);
  });
});

describe('createHudsonWindow', () => {
  it('isolates the page, loads the ready-made preload and attaches the bridge', () => {
    bridge = createHudsonBridge();
    const win = createHudsonWindow({ url: 'http://localhost:3500/demo/tabs', bridge }) as unknown as {
      options: { titleBarStyle: string; webPreferences: Record<string, unknown> };
      loadURL: ReturnType<typeof vi.fn>;
      webContents: InstanceType<typeof fake.FakeContents>;
    };
    expect(win.options.titleBarStyle).toBe('hiddenInset');
    expect(win.options.webPreferences).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false, preload: HUDSON_PRELOAD });
    expect(HUDSON_PRELOAD.endsWith('preload.cjs')).toBe(true);
    expect(win.loadURL).toHaveBeenCalledWith('http://localhost:3500/demo/tabs');
    bridge.send('tabs.next');
    expect(win.webContents.sent).toEqual([{ channel: HUDSON_ELECTRON_EVENT, payload: { type: 'command', command: 'tabs.next' } }]);
  });
});

describe('hudsonMenuTemplate', () => {
  it('opts TabShell into palette, search and settings without reserving keys for TabArea or terminal Ctrl+P', () => {
    bridge = createHudsonBridge();
    const template = hudsonMenuTemplate({ bridge, tabCommands: TAB_SHELL_MENU_COMMANDS });
    const tabs = template.find((item) => item.label === 'Tabs')!.submenu as Electron.MenuItemConstructorOptions[];
    const focused = new fake.FakeContents();
    const other = new fake.FakeContents();
    bridge.attach(focused as never);
    bridge.attach(other as never);
    const shell = tabs.slice(TAB_MENU_COMMANDS.length);
    if (process.platform === 'darwin') {
      const app = template[0]!.submenu as Electron.MenuItemConstructorOptions[];
      shell.push(app.find(item => item.label === 'Settings…')!);
    }
    const shortcuts = [...commands.shortcuts, settings.settings];
    expect(shell.map((item) => item.accelerator)).toEqual(
      shortcuts.map(({ shortcut }) => process.platform === 'darwin' ? shortcut.replace('Mod+', 'Cmd+') : undefined),
    );
    for (const item of shell) {
      item.click!({} as never, undefined, {});
      item.click!({} as never, { webContents: focused } as never, {});
    }
    expect(focused.sent.map((s) => s.payload)).toEqual(shortcuts.map(({ id }) => ({ type: 'command', command: id })));
    expect(other.sent).toEqual([]);
    expect(TAB_MENU_COMMANDS.map((item) => item.command)).not.toContain('palette.toggle');
    expect(TAB_MENU_COMMANDS.map((item) => item.command)).not.toContain('tabs.switch');
    expect(TAB_MENU_COMMANDS.map((item) => item.command)).not.toContain('settings.open');
  });

  it('binds the tab commands to their native keys and sends to the focused window only', () => {
    bridge = createHudsonBridge();
    const template = hudsonMenuTemplate({ bridge, onQuitCompletely: () => {} });
    const tabs = template.find((m) => m.label === 'Tabs')!.submenu as Array<{ label: string; accelerator: string; click: (...args: unknown[]) => void }>;
    expect(tabs.map((t) => t.accelerator)).toEqual(TAB_MENU_COMMANDS.map((c) => c.accelerator));
    expect(tabs[0]).toMatchObject({ label: 'Close Tab', accelerator: 'CmdOrCtrl+W' });

    const focused = new fake.FakeContents();
    tabs[0]!.click({}, { webContents: focused });
    expect(focused.sent.map((s) => s.payload)).toEqual([{ type: 'command', command: 'tabs.close' }]);

    const labels = JSON.stringify(template);
    expect(labels).toContain('Quit Completely');
    expect(hudsonMenuTemplate({ bridge, tabCommands: [] }).some((m) => m.label === 'Tabs')).toBe(false);
  });

  it('opts into panel commands without registering native shortcuts outside macOS', () => {
    const testBridge = bridge = createHudsonBridge();
    const menuItems = (tabCommands?: readonly HudsonMenuCommand[]) =>
      hudsonMenuTemplate({ bridge: testBridge, tabCommands }).find(item => item.label === 'Tabs')!
        .submenu as Electron.MenuItemConstructorOptions[];
    const recognizesPanel = (item: Electron.MenuItemConstructorOptions) => TAB_PANEL_MENU_COMMANDS.some(panel => panel.label === item.label);
    expect(menuItems().some(recognizesPanel)).toBe(false);
    expect(menuItems(TAB_SHELL_MENU_COMMANDS).some(recognizesPanel)).toBe(false);
    const items = menuItems([...TAB_SHELL_MENU_COMMANDS, ...TAB_PANEL_MENU_COMMANDS]).filter(recognizesPanel);
    const expected = ['Cmd+Alt+S', 'Cmd+Alt+L', 'Cmd+Alt+U', undefined];
    expect(items.map(item => item.accelerator)).toEqual(process.platform === 'darwin' ? expected : expected.map(() => undefined));

    const focused = new fake.FakeContents();
    const other = new fake.FakeContents();
    testBridge.attach(focused as never);
    testBridge.attach(other as never);
    for (const item of items) {
      item.click!({} as never, undefined, {});
      item.click!({} as never, { webContents: focused } as never, {});
    }
    expect(focused.sent.map(entry => entry.payload)).toEqual([
      { type: 'command', command: 'panels.sidebar.toggle' },
      { type: 'command', command: 'panels.inspector.toggle' },
      { type: 'command', command: 'panels.bottom.toggle' },
      { type: 'command', command: 'panels.reset' },
    ]);
    expect(other.sent).toEqual([]);
  });
});

describe('TabShell menu settings', () => {
  const update = (body: unknown) => ({ op: 'channel.request', channel: WORKSPACE_SHORTCUTS_CHANNEL, body });
  const panels = (body: unknown = null) => ({ op: 'channel.request', channel: WORKSPACE_PANEL_COMMANDS_CHANNEL, body });
  const custom = { 'palette.toggle': 'Mod+Shift+K', 'tabs.switch': 'Mod+Shift+L' };
  const shortcuts = () => {
    const tabs = fake.menus.at(-1)!.template.find(item => item.label === 'Tabs')!.submenu as Electron.MenuItemConstructorOptions[];
    return tabs.slice(TAB_MENU_COMMANDS.length, TAB_MENU_COMMANDS.length + 2).map(item => item.accelerator);
  };

  it('applies the shared validation cases and changes only the two native accelerators atomically', async () => {
    bridge = createHudsonBridge();
    bridge.attach(fake.contents as never);
    installHudsonMenu({ bridge, tabCommands: TAB_SHELL_MENU_COMMANDS });
    const defaults = shortcuts();
    for (const { shortcuts: body, valid } of settings.cases) {
      const before = fake.menus.at(-1);
      expect(await request(update(body))).toBe(valid);
      if (valid && process.platform === 'darwin') {
        expect(shortcuts()).toEqual(Object.values(body).map(key => String(key).replace('Mod+', 'Cmd+')));
      } else {
        expect(fake.menus.at(-1)).toBe(before);
      }
    }
    expect(await request(update(settings.defaults))).toBe(true);
    expect(shortcuts()).toEqual(defaults);
    const afterReset = fake.menus.at(-1);
    expect(await request(update(settings.defaults))).toBe(true);
    expect(fake.menus.at(-1)).toBe(afterReset);
    installHudsonMenu({ bridge });
    await expect(request(update(custom))).rejects.toThrow('No host channel');
  });

  it('keeps native host menu bindings and rejects a stale menu', async () => {
    bridge = createHudsonBridge();
    bridge.attach(fake.contents as never);
    installHudsonMenu({
      bridge,
      tabCommands: [...TAB_SHELL_MENU_COMMANDS, { label: 'Extra', command: 'extra', accelerator: 'CmdOrCtrl+U' }],
      menus: [{ label: 'Tools', submenu: [{ label: 'Extra', accelerator: 'Shift+CommandOrControl+k' }] }],
    });
    expect(await request(update(custom))).toBe(false);
    expect(await request(update({ ...custom, 'palette.toggle': 'Mod+U' }))).toBe(false);
    expect(fake.menus).toHaveLength(1);
    electron.Menu.setApplicationMenu(electron.Menu.buildFromTemplate([]));
    expect(await request(update(settings.defaults))).toBe(false);
  });

  it('reports installed panel bindings across menu rebuilds and removes them when opted out', async () => {
    bridge = createHudsonBridge();
    bridge.attach(fake.contents as never);
    const tabCommands = [...TAB_SHELL_MENU_COMMANDS, TAB_PANEL_MENU_COMMANDS[0]!, TAB_PANEL_MENU_COMMANDS[3]!];
    installHudsonMenu({ bridge, tabCommands });
    const installed = process.platform === 'darwin' ? ['panels.sidebar.toggle'] : [];
    expect(await request(panels())).toEqual(installed);
    await request(panels({ enabled: ['panels.sidebar.toggle'] }));
    expect(await request(update(custom))).toBe(true);
    const tabs = fake.menus.at(-1)!.template.find(item => item.label === 'Tabs')!.submenu as Electron.MenuItemConstructorOptions[];
    expect(tabs.slice(-2).map(({ label, accelerator }) => ({ label, accelerator }))).toEqual(
      TAB_PANEL_MENU_COMMANDS.filter((_, index) => index === 0 || index === 3).map(({ label, accelerator }) => ({ label, accelerator })),
    );
    expect(tabs.slice(-2).map(({ enabled }) => enabled)).toEqual([true, false]);
    expect(await request(panels())).toEqual(installed);
    electron.Menu.setApplicationMenu(electron.Menu.buildFromTemplate([]));
    expect(await request(panels({ enabled: ['panels.reset'] }))).toEqual([]);
    expect(tabs.slice(-2).map(({ enabled }) => enabled)).toEqual([true, false]);
    installHudsonMenu({ bridge, tabCommands: TAB_SHELL_MENU_COMMANDS });
    await expect(request(panels())).rejects.toThrow('No host channel');
  });

  it('updates panel items for the focused window without replacing the menu', async () => {
    bridge = createHudsonBridge();
    bridge.attach(fake.contents as never);
    const other = new fake.FakeContents();
    bridge.attach(other as never);
    const menu = installHudsonMenu({ bridge, tabCommands: [
      ...TAB_SHELL_MENU_COMMANDS,
      ...TAB_PANEL_MENU_COMMANDS,
      { label: 'Application Tool', command: 'panels.application-tool' },
    ] });
    const enabled = () => TAB_PANEL_MENU_COMMANDS.map(({ command }) => menu.getMenuItemById(command)?.enabled);
    const foreground = (contents: typeof fake.contents) =>
      vi.mocked(electron.BrowserWindow.getFocusedWindow).mockReturnValueOnce({ webContents: contents } as never);
    const sidebar = 'panels.sidebar.toggle';
    const inspector = 'panels.inspector.toggle';
    const reset = 'panels.reset';
    const expectedKeys = process.platform === 'darwin' ? [sidebar, inspector, 'panels.bottom.toggle'] : [];

    expect(enabled()).toEqual([false, false, false, false]);
    foreground(fake.contents);
    expect(await request(panels({ enabled: [sidebar, reset] }))).toEqual(expectedKeys);
    expect(enabled()).toEqual([true, false, false, true]);
    const send = (id: string) => {
      const item = menu.getMenuItemById(id)!;
      item.click(item, { webContents: fake.contents } as never, {});
    };
    send(inspector);
    send(reset);
    expect(fake.contents.sent.map(({ payload }) => payload)).toEqual([{ type: 'command', command: reset }]);
    expect(await request(panels({ enabled: [42] }))).toEqual(expectedKeys);
    expect(enabled()).toEqual([true, false, false, true]);

    foreground(fake.contents);
    expect(await request(panels({ enabled: [inspector] }), other)).toEqual(expectedKeys);
    expect(enabled()).toEqual([true, false, false, true]);
    foreground(other);
    expect(await request(panels({ enabled: [inspector] }), other)).toEqual(expectedKeys);
    expect(enabled()).toEqual([false, true, false, false]);
    expect(await request(panels(), other)).toEqual(expectedKeys);
    expect(enabled()).toEqual([false, true, false, false]);

    foreground(other);
    await request(panels({ enabled: [] }), other);
    expect(enabled()).toEqual([false, false, false, false]);
    const tabs = fake.menus.at(-1)!.template.find(item => item.label === 'Tabs')!.submenu as Electron.MenuItemConstructorOptions[];
    expect(tabs.at(-1)).toMatchObject({ label: 'Application Tool' });
    expect(tabs.at(-1)?.enabled).toBeUndefined();
    expect(fake.menus).toHaveLength(1);
  });

  it('excludes guests, detached pages and subframes even with a permissive host allow callback', async () => {
    bridge = createHudsonBridge({ allow: () => true });
    installHudsonMenu({ bridge, tabCommands: [...TAB_SHELL_MENU_COMMANDS, ...TAB_PANEL_MENU_COMMANDS] });
    const guest = new fake.FakeContents();
    for (const message of [update(custom), panels({ enabled: ['panels.reset'] })]) {
      bridge.detach(fake.contents as never);
      await expect(request(message)).rejects.toThrow('not_allowed');
      guest.getType = () => 'webview';
      bridge.attach(guest as never);
      await expect(request(message, guest)).rejects.toThrow('not_allowed');
      bridge.attach(fake.contents as never);
      await expect(fake.invoke(HUDSON_ELECTRON_REQUEST, message, fake.contents, {})).rejects.toThrow('not_allowed');
    }
    expect(fake.menus).toHaveLength(1);
  });

  it.runIf(process.platform === 'darwin')('waits for a background window to gain focus before switching the application menu', async () => {
    bridge = createHudsonBridge();
    bridge.attach(fake.contents as never);
    installHudsonMenu({ bridge, tabCommands: TAB_SHELL_MENU_COMMANDS });
    vi.mocked(electron.BrowserWindow.getFocusedWindow).mockReturnValueOnce({ webContents: new fake.FakeContents() } as never);
    expect(await request(update(custom))).toBe(true);
    expect(fake.menus).toHaveLength(1);
    expect(await request(update(custom))).toBe(true);
    expect(shortcuts()).toEqual(['Cmd+Shift+K', 'Cmd+Shift+L']);
  });
});
