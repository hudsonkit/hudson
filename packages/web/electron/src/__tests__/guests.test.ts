// @vitest-environment node
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A fake electron with real event emitters, so the registry's listener
// bookkeeping can be checked: what main adds to a guest, it must remove.
const fake = vi.hoisted(() => ({ nextId: 1, openExternal: [] as string[] }));

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeContents extends Emitter {
    id = fake.nextId++;
    destroyed = false;
    url = '';
    openHandler: ((details: { url: string }) => { action: string }) | null = null;
    isDestroyed() {
      return this.destroyed;
    }
    getURL() {
      return this.url;
    }
    send() {}
    scripts: string[] = [];
    throttling: boolean[] = [];
    executeJavaScript(code: string) {
      this.scripts.push(code);
      return Promise.resolve(undefined);
    }
    setBackgroundThrottling(on: boolean) {
      this.throttling.push(on);
    }
    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) {
      this.openHandler = handler;
    }
    destroy() {
      this.destroyed = true;
      this.emit('destroyed');
    }
  }
  class BrowserWindow {
    static last: BrowserWindow | null = null;
    webContents = new FakeContents();
    loadURL = vi.fn(async () => {});
    loadFile = vi.fn(async () => {});
    once = vi.fn();
    constructor(public options: Record<string, unknown>) {
      BrowserWindow.last = this;
    }
  }
  return {
    BrowserWindow,
    FakeContents,
    shell: { openExternal: vi.fn(async (url: string) => void fake.openExternal.push(url)) },
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  };
});

import * as electron from 'electron';
import { HUDSON_GUESTS_CHANNEL, type HudsonGuestsEvent } from 'hudsonkit/bridge-protocol';
import {
  checkGuestAttach,
  hardenGuestPreferences,
  installGuests,
  isHudsonPartition,
  resolveGuestLink,
} from '../guests';
import { createHudsonWindow } from '../window';
import type { HudsonBridge, HudsonChannelHandler } from '../bridge';

type Contents = EventEmitter & {
  id: number;
  url: string;
  destroyed: boolean;
  scripts: string[];
  throttling: boolean[];
  openHandler: ((details: { url: string }) => { action: string }) | null;
  destroy(): void;
};
const FakeContents = (electron as unknown as { FakeContents: new () => Contents }).FakeContents;
const Window = electron.BrowserWindow as unknown as {
  new (options: Record<string, unknown>): { webContents: Contents; options: Record<string, unknown> };
  last: { webContents: Contents; options: Record<string, unknown> } | null;
};

function fakeBridge() {
  const channels = new Map<string, HudsonChannelHandler>();
  const events: HudsonGuestsEvent[] = [];
  const sent: Array<{ command: string; args: unknown }> = [];
  const bridge = {
    attach: vi.fn(),
    detach: vi.fn(),
    send: (command: string, args?: unknown) => void sent.push({ command, args }),
    publish: vi.fn(),
    emit: (channel: string, body?: unknown) => {
      if (channel === HUDSON_GUESTS_CHANNEL) events.push(body as HudsonGuestsEvent);
    },
    setChannel: (name: string, handler: HudsonChannelHandler | null) => {
      if (handler) channels.set(name, handler);
      else channels.delete(name);
    },
    setActivities: vi.fn(),
    dispose: vi.fn(),
  } as unknown as HudsonBridge;
  return { bridge, channels, events, sent };
}

/** Run Electron's attach sequence for one guest. Returns the prevented flag and the guest. */
function attach(host: Contents, params: { src?: string; partition?: string }, prefs: Record<string, unknown> = {}) {
  let prevented = false;
  host.emit('will-attach-webview', { preventDefault: () => (prevented = true) }, prefs, params);
  if (prevented) return { prevented, prefs, guest: null };
  const guest = new FakeContents();
  guest.url = params.src ?? '';
  host.emit('did-attach-webview', {}, guest);
  return { prevented, prefs, guest };
}

beforeEach(() => {
  fake.openExternal.length = 0;
});

describe('guest policy', () => {
  it('allows only hudson partitions', () => {
    expect(isHudsonPartition('persist:hudson-reader')).toBe(true);
    expect(isHudsonPartition('hudson-reader-42')).toBe(true);
    expect(isHudsonPartition('persist:reader')).toBe(false);
    expect(isHudsonPartition('')).toBe(false);
    expect(isHudsonPartition('persist:hudson-')).toBe(false);
  });

  it('checks the partition, then the first URL', () => {
    expect(checkGuestAttach({ partition: 'persist:hudson-a', src: 'https://example.com' })).toEqual({ ok: true });
    expect(checkGuestAttach({ partition: 'persist:other', src: 'https://example.com' })).toEqual({ ok: false, reason: 'partition' });
    expect(checkGuestAttach({ partition: 'persist:hudson-a', src: 'file:///etc/passwd' })).toEqual({ ok: false, reason: 'url' });
    expect(checkGuestAttach({ partition: 'persist:hudson-a', src: '' })).toEqual({ ok: true });
  });

  it("narrows partitions with the app's test, never widens them", () => {
    const options = { partitions: (p: string) => p.endsWith('-reader') || p === 'persist:anything' };
    expect(checkGuestAttach({ partition: 'persist:hudson-reader' }, options).ok).toBe(true);
    expect(checkGuestAttach({ partition: 'persist:hudson-other' }, options).ok).toBe(false);
    expect(checkGuestAttach({ partition: 'persist:anything' }, options).ok).toBe(false);
  });

  it('replaces the requested preload and forces the sandbox on', () => {
    const prefs: Record<string, unknown> = {
      preload: '/evil.js',
      preloadURL: 'file:///evil.js',
      additionalArguments: ['--x'],
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
    };
    hardenGuestPreferences(prefs, { preload: '/main/guest-preload.js' });
    expect(prefs).toEqual({
      preload: '/main/guest-preload.js',
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    });
    const bare: Record<string, unknown> = { preload: '/evil.js' };
    hardenGuestPreferences(bare);
    expect('preload' in bare).toBe(false);
  });

  it('opens links in a tab by default and never hands non-web URLs to the system', () => {
    expect(resolveGuestLink('https://example.com')).toBe('tab');
    expect(resolveGuestLink('javascript:alert(1)')).toBe('deny');
    expect(resolveGuestLink('https://example.com', { openLinks: 'external' })).toBe('external');
    expect(resolveGuestLink('file:///etc/passwd', { openLinks: 'external' })).toBe('deny');
    expect(resolveGuestLink('https://a.test', { openLinks: (u) => (u.includes('a.test') ? 'deny' : 'tab') })).toBe('deny');
  });
});

describe('createHudsonWindow guests', () => {
  it('keeps webviewTag off unless guests is set, even if the app asks', () => {
    const { bridge } = fakeBridge();
    createHudsonWindow({ bridge, window: { webPreferences: { webviewTag: true } } });
    expect((Window.last!.options.webPreferences as Record<string, unknown>).webviewTag).toBe(false);
    createHudsonWindow({ bridge, guests: {} });
    expect((Window.last!.options.webPreferences as Record<string, unknown>).webviewTag).toBe(true);
  });

  it("gives a window without a guest policy no guests, which is how a browser tab knows it can't load", () => {
    const { bridge, channels } = fakeBridge();
    createHudsonWindow({ bridge, guests: {} });
    const withGuests = Window.last!;
    createHudsonWindow({ bridge });
    const without = Window.last!;
    expect((without.options.webPreferences as Record<string, unknown>).webviewTag).toBe(false);
    const list = (sender: unknown) => channels.get(HUDSON_GUESTS_CHANNEL)!({ op: 'list' }, sender as never);
    expect(list(withGuests.webContents)).toEqual([]);
    expect(() => list(without.webContents)).toThrow('This page has no guests');
  });

  it('needs a bridge for guests', () => {
    expect(() => createHudsonWindow({ guests: {} })).toThrow('guests needs a bridge');
  });
});

describe('guest registry', () => {
  function setup(options = {}) {
    const b = fakeBridge();
    const win = new Window({});
    const registry = installGuests(win as never, b.bridge, options);
    const request = (body: unknown, sender: unknown = win.webContents) => b.channels.get(HUDSON_GUESTS_CHANNEL)!(body, sender as never);
    return { ...b, win, host: win.webContents, registry, request };
  }

  it('rejects a guest on an unknown partition and says why', () => {
    const { host, events, registry } = setup();
    const result = attach(host, { partition: 'persist:not-hudson', src: 'https://example.com' });
    expect(result.prevented).toBe(true);
    expect(events).toEqual([{ type: 'rejected', reason: 'partition', src: 'https://example.com', partition: 'persist:not-hudson' }]);
    expect(registry.list()).toEqual([]);
  });

  it('replaces the preload a page asks for with main’s', () => {
    const { host } = setup({ preload: '/main/guest.js' });
    const { prefs, prevented } = attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' }, { preload: '/page-chose-this.js' });
    expect(prevented).toBe(false);
    expect(prefs.preload).toBe('/main/guest.js');
    expect(prefs.sandbox).toBe(true);
  });

  it('binds a guest to its tab, from its own window only', () => {
    const { host, request, registry } = setup();
    const { guest } = attach(host, { partition: 'persist:hudson-reader', src: 'https://example.com' });
    expect(request({ op: 'bind', guestId: guest!.id, instanceId: 'tab-1', appId: 'reader' })).toMatchObject({
      guestId: guest!.id,
      instanceId: 'tab-1',
      appId: 'reader',
      partition: 'persist:hudson-reader',
    });
    expect(registry.get(guest!.id)?.instanceId).toBe('tab-1');
    expect(() => request({ op: 'bind', guestId: guest!.id, instanceId: 'x' }, new FakeContents())).toThrow('no guests');
    expect(() => request({ op: 'bind', guestId: 9999, instanceId: 'x' })).toThrow('No guest 9999');
    expect(request({ op: 'list' })).toHaveLength(1);
  });

  it('reports loading, sound, devtools, crashes and hangs', () => {
    const { host, events } = setup();
    const { guest } = attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' });
    events.length = 0;
    guest!.emit('did-start-loading');
    guest!.emit('audio-state-changed', { audible: true });
    guest!.emit('devtools-opened');
    guest!.emit('unresponsive');
    guest!.emit('render-process-gone', {}, { reason: 'crashed' });
    const last = events.at(-1);
    expect(last).toMatchObject({ type: 'state', guest: { loading: false, audible: true, devtools: true, unresponsive: true, crashed: true } });
  });

  it('opens links as tabs of the same app, or outside, or not at all', () => {
    const { host, request, sent } = setup();
    const { guest } = attach(host, { partition: 'persist:hudson-reader', src: 'https://example.com' });
    request({ op: 'bind', guestId: guest!.id, instanceId: 'tab-1', appId: 'reader' });
    expect(guest!.openHandler!({ url: 'https://example.com/next' })).toEqual({ action: 'deny' });
    expect(sent).toEqual([{ command: 'tabs.open', args: { request: { appId: 'reader', params: { url: 'https://example.com/next' } } } }]);
    guest!.openHandler!({ url: 'file:///etc/passwd' });
    expect(sent).toHaveLength(1);

    const ext = setup({ openLinks: 'external' });
    const g2 = attach(ext.host, { partition: 'persist:hudson-a', src: 'https://example.com' }).guest!;
    g2.openHandler!({ url: 'https://example.com/out' });
    g2.openHandler!({ url: 'smb://share' });
    expect(fake.openExternal).toEqual(['https://example.com/out']);
  });

  it('blocks navigations and redirects the policy does not allow', () => {
    const { host } = setup();
    const { guest } = attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' });
    const prevented: string[] = [];
    for (const event of ['will-navigate', 'will-redirect']) {
      for (const url of ['https://ok.test', 'file:///etc/hosts']) {
        guest!.emit(event, { preventDefault: () => prevented.push(`${event} ${url}`) }, url);
      }
    }
    expect(prevented).toEqual(['will-navigate file:///etc/hosts', 'will-redirect file:///etc/hosts']);
  });

  it('removes every listener it added when the guest is destroyed', () => {
    const { host, registry, events } = setup();
    const { guest } = attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' });
    const before = guest!.eventNames().reduce((n, e) => n + guest!.listenerCount(e), 0);
    expect(before).toBeGreaterThan(0);
    expect(registry.listenerCount(guest!.id)).toBeGreaterThan(0);
    guest!.destroy();
    const after = guest!.eventNames().filter((e) => e !== 'destroyed').reduce((n, e) => n + guest!.listenerCount(e), 0);
    expect(after).toBe(0);
    expect(registry.listenerCount(guest!.id)).toBe(0);
    expect(registry.list()).toEqual([]);
    expect(events.at(-1)).toEqual({ type: 'closed', guestId: guest!.id, instanceId: null });
  });

  it("gives link policy the guest's own state, so one window can treat its guests differently", () => {
    const openLinks = vi.fn((url: string, guest?: { partition: string }) =>
      guest?.partition === 'persist:hudson-browser' ? ('tab' as const) : ('external' as const),
    );
    const { host, request, sent } = setup({ openLinks });
    const browser = attach(host, { partition: 'persist:hudson-browser', src: 'https://example.com' }).guest!;
    const watch = attach(host, { partition: 'persist:hudson-watch', src: 'https://example.com' }).guest!;
    request({ op: 'bind', guestId: browser.id, instanceId: 'tab-b', appId: 'browser' });
    browser.openHandler!({ url: 'https://other.test/' });
    watch.openHandler!({ url: 'https://other.test/' });
    expect(sent).toEqual([{ command: 'tabs.open', args: { request: { appId: 'browser', params: { url: 'https://other.test/' } } } }]);
    expect(fake.openExternal).toEqual(['https://other.test/']);
    expect(openLinks.mock.calls[0]![1]).toMatchObject({ guestId: browser.id, instanceId: 'tab-b' });
  });

  it("narrows URLs with the app's test, never widens them past http and https", () => {
    const { host } = setup({ allowUrl: () => true });
    const { guest } = attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' });
    const prevented: string[] = [];
    guest!.emit('will-navigate', { preventDefault: () => prevented.push('file') }, 'file:///etc/hosts');
    guest!.emit('will-navigate', { preventDefault: () => prevented.push('https') }, 'https://ok.test');
    expect(prevented).toEqual(['file']);
  });

  it('tells a hidden page it is hidden, again after it navigates, and stops when shown', () => {
    const { host, request, registry } = setup();
    const { guest } = attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' });
    request({ op: 'visibility', guestId: guest!.id, visible: false });
    request({ op: 'visibility', guestId: guest!.id, visible: false });
    expect(guest!.scripts).toHaveLength(1);
    expect(guest!.scripts[0]).toContain("get: () => 'hidden'");
    expect(registry.get(guest!.id)?.visible).toBe(false);
    guest!.emit('dom-ready');
    expect(guest!.scripts).toHaveLength(2);
    request({ op: 'visibility', guestId: guest!.id, visible: true });
    expect(guest!.scripts[2]).toContain('delete d.visibilityState');
    guest!.emit('dom-ready');
    expect(guest!.scripts).toHaveLength(3);
  });

  it('holds throttling off until the last hold is released', () => {
    const { host, request, registry } = setup();
    const { guest } = attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' });
    const a = request({ op: 'hold', guestId: guest!.id, reason: 'capture' }) as string;
    const b = request({ op: 'hold', guestId: guest!.id, reason: 'agent:scout' }) as string;
    expect(registry.get(guest!.id)?.holds).toEqual(['capture', 'agent:scout']);
    request({ op: 'release', holdId: a });
    expect(guest!.throttling).toEqual([false, false, false]);
    request({ op: 'release', holdId: b });
    request({ op: 'release', holdId: b });
    expect(guest!.throttling.at(-1)).toBe(true);
    expect(registry.get(guest!.id)?.holds).toEqual([]);
    expect(() => request({ op: 'hold', guestId: guest!.id, reason: '' })).toThrow('hold needs');
  });

  it('forgets its guests and its own handlers when the window goes', () => {
    const { host, registry } = setup();
    attach(host, { partition: 'persist:hudson-a', src: 'https://example.com' });
    attach(host, { partition: 'persist:hudson-b', src: 'https://example.com' });
    expect(registry.list()).toHaveLength(2);
    host.destroy();
    expect(registry.list()).toEqual([]);
    expect(host.listenerCount('will-attach-webview')).toBe(0);
    expect(host.listenerCount('did-attach-webview')).toBe(0);
  });
});
