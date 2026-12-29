// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A fake electron: guests are event emitters with a fake debugger, so the
// lease and the relay can run end to end over a real Unix socket.
const fake = vi.hoisted(() => ({ nextId: 1 }));

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeDebugger extends Emitter {
    attached = false;
    sent: Array<{ method: string; params: unknown; sessionId?: string }> = [];
    isAttached() {
      return this.attached;
    }
    attach() {
      if (this.attached) throw new Error('already attached');
      this.attached = true;
    }
    detach() {
      this.attached = false;
    }
    async sendCommand(method: string, params: unknown, sessionId?: string) {
      this.sent.push({ method, params, sessionId });
      return { echoed: method };
    }
  }
  class FakeContents extends Emitter {
    id = fake.nextId++;
    destroyed = false;
    url = '';
    title = 'A page';
    debugger = new FakeDebugger();
    isDestroyed() {
      return this.destroyed;
    }
    getURL() {
      return this.url;
    }
    getTitle() {
      return this.title;
    }
    getZoomFactor() {
      return 1;
    }
    send() {}
    focus() {}
    executeJavaScript() {
      return Promise.resolve(undefined);
    }
    executeJavaScriptInIsolatedWorld() {
      return Promise.resolve(null);
    }
    setBackgroundThrottling() {}
    setWindowOpenHandler() {}
    async capturePage(rect?: { width: number; height: number }) {
      // One byte per pixel: big enough to make the budget bite.
      const image = (width: number, height: number): unknown => ({
        isEmpty: () => false,
        toPNG: () => Buffer.alloc(width * height),
        getSize: () => ({ width, height }),
        resize: ({ width: w }: { width: number }) => image(w, Math.round((height * w) / width)),
      });
      return image(rect?.width ?? 800, rect?.height ?? 600);
    }
    destroy() {
      this.destroyed = true;
      this.emit('destroyed');
    }
  }
  class BrowserWindow {
    static all: BrowserWindow[] = [];
    webContents = new FakeContents();
    static getFocusedWindow() {
      return BrowserWindow.all[0] ?? null;
    }
    static getAllWindows() {
      return BrowserWindow.all;
    }
    constructor() {
      BrowserWindow.all.push(this);
    }
    isDestroyed() {
      return false;
    }
    isMinimized() {
      return false;
    }
    restore() {}
    show() {}
  }
  return { BrowserWindow, FakeContents, shell: { openExternal: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } };
});

import * as electron from 'electron';
import { HUDSON_BROWSER_CHANNEL, type HudsonBrowserEvent } from 'hudsonkit/bridge-protocol';
import { capturePng, installBrowser, isBlockedCdpMethod, type HudsonBrowser } from '../browser';
import { serveBrowserRelay, type HudsonBrowserRelay } from '../browser-relay';
import { clampGrabPayload, looksSecret, stripUrl } from '../grab';
import { GRAB_WORLD_ID } from '../grab-script';
import { installGuests } from '../guests';
import type { HudsonBridge, HudsonChannelHandler } from '../bridge';

type Contents = InstanceType<typeof import('node:events').EventEmitter> & {
  id: number;
  url: string;
  executeJavaScriptInIsolatedWorld(world: number, scripts: { code: string }[], gesture: boolean): Promise<unknown>;
  executeJavaScript(): Promise<unknown>;
  capturePage(): Promise<unknown>;
  debugger: { attached: boolean; sent: Array<{ method: string }>; emit(event: string, ...args: unknown[]): boolean };
  destroy(): void;
};
const E = electron as unknown as {
  FakeContents: new () => Contents;
  BrowserWindow: { new (): { webContents: Contents }; all: Array<{ webContents: Contents }> };
};

function fakeBridge() {
  const channels = new Map<string, HudsonChannelHandler>();
  const browserEvents: HudsonBrowserEvent[] = [];
  const sent: Array<{ command: string; args: unknown }> = [];
  const bridge = {
    attach: vi.fn(),
    detach: vi.fn(),
    send: (command: string, args?: unknown) => void sent.push({ command, args }),
    publish: vi.fn(),
    emit: (channel: string, body?: unknown) => {
      if (channel === HUDSON_BROWSER_CHANNEL) browserEvents.push(body as HudsonBrowserEvent);
    },
    setChannel: (name: string, handler: HudsonChannelHandler | null) => {
      if (handler) channels.set(name, handler);
      else channels.delete(name);
    },
    setActivities: vi.fn(),
    dispose: vi.fn(),
  } as unknown as HudsonBridge;
  return { bridge, channels, browserEvents, sent };
}

function attach(host: Contents, partition: string, src = 'https://example.com/') {
  host.emit('will-attach-webview', { preventDefault: () => {} }, {}, { partition, src });
  const guest = new E.FakeContents();
  guest.url = src;
  host.emit('did-attach-webview', {}, guest);
  return guest;
}

let browser: HudsonBrowser | null = null;

function setup() {
  const b = fakeBridge();
  const win = new E.BrowserWindow();
  installGuests(win as never, b.bridge, {});
  browser = installBrowser({ bridge: b.bridge, partitions: (p) => p.startsWith('persist:hudson-browser'), appId: 'browser' });
  const request = (body: unknown, sender: unknown = win.webContents) => b.channels.get(HUDSON_BROWSER_CHANNEL)!(body, sender as never);
  return { ...b, win, host: win.webContents, request };
}

beforeEach(() => {
  E.BrowserWindow.all.length = 0;
});
afterEach(() => {
  browser?.dispose();
  browser = null;
  // Closing each window's page drops its guest registry, so tests don't see each other's guests.
  for (const win of E.BrowserWindow.all) win.webContents.destroy();
});

describe('grab payloads', () => {
  it('rebuilds a page payload with caps, and drops what looks secret', () => {
    const payload = clampGrabPayload(
      {
        page: { url: 'https://user:pw@app.test/settings?token=abc#x', title: 'Settings', viewport: { width: 1200, height: 800 } },
        target: {
          tagName: 'BUTTON',
          selector: '#save',
          path: 'main > form > button',
          textSnippet: 'Save',
          htmlSnippet: '<button id="save">Save</button>',
          attributes: { id: 'save', href: 'https://app.test/x?session=1', 'data-x': 'Bearer abc', 'on click': 'nope' },
          role: 'button',
          accessibleName: 'Save',
          rect: { x: 10, y: 20, width: 80, height: 32 },
        },
        ancestors: ['form', 'main', 42],
        nearbyText: ['Name', 'password: hunter2'],
      },
      { names: ['SaveButton', 'SettingsForm'], source: 'src/Settings.tsx:42' },
    );
    expect(payload).toMatchObject({
      page: { url: 'https://app.test/settings', title: 'Settings' },
      target: {
        tagName: 'button',
        attributes: { id: 'save', href: 'https://app.test/x' },
        components: ['SaveButton', 'SettingsForm'],
        sourceFile: 'src/Settings.tsx:42',
        rect: { x: 10, y: 20, width: 80, height: 32 },
      },
      ancestors: ['form', 'main'],
      nearbyText: ['Name'],
    });
    expect(payload!.target.attributes).not.toHaveProperty('data-x');
    expect(payload!.target.attributes).not.toHaveProperty('on click');
  });

  it('refuses something that is not a payload, and caps long strings', () => {
    expect(clampGrabPayload(null)).toBeNull();
    expect(clampGrabPayload({ page: {} })).toBeNull();
    const long = clampGrabPayload({ page: {}, target: { htmlSnippet: 'x'.repeat(10_000) } })!;
    expect(long.target.htmlSnippet.length).toBeLessThanOrEqual(4097);
    expect(long.target.components).toEqual([]);
    expect(long.target.sourceFile).toBeNull();
  });

  it('keeps only web and file URLs, without queries or credentials', () => {
    expect(stripUrl('javascript:alert(1)')).toBe('');
    expect(stripUrl('https://a.test/p?q=1#h')).toBe('https://a.test/p');
    expect(looksSecret('Authorization: Bearer x')).toBe(true);
    expect(looksSecret('Save changes')).toBe(false);
  });
});

describe('browser element picks', () => {
  const target = {
    tagName: 'button',
    selector: '#save',
    role: 'button',
    accessibleName: 'Save',
    rect: { x: 10, y: 20, width: 70, height: 30 },
  };

  it('uses one isolated script and the host URL, without page-world inspection or capture', async () => {
    const { host, request } = setup();
    const page = attach(host, 'persist:hudson-browser', 'https://example.com/editor?private=1#save');
    const execute = vi.spyOn(page, 'executeJavaScriptInIsolatedWorld').mockResolvedValue({
      page: { url: 'https://forged.test/' },
      target: { ...target, htmlSnippet: '<button>Save</button>' },
    });
    const inspect = vi.spyOn(page, 'executeJavaScript');
    const capture = vi.spyOn(page, 'capturePage');
    const result = await request({ op: 'element.pick', guestId: page.id });
    expect(result).toEqual({ page: { url: 'https://example.com/editor' }, target });
    expect(execute).toHaveBeenCalledExactlyOnceWith(GRAB_WORLD_ID, [{ code: expect.any(String) }], true);
    expect(inspect).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(page.listenerCount('did-start-navigation')).toBe(0);
  });

  it('requires an allowed partition and the owning window for picking and cancellation', async () => {
    const { host, request } = setup();
    const other = new E.FakeContents();
    const page = attach(host, 'persist:hudson-browser');
    const excluded = attach(host, 'persist:hudson-watch');
    for (const op of ['element.pick', 'grab.cancel']) {
      await expect(request({ op, guestId: page.id }, other)).rejects.toThrow("isn't in this window");
      await expect(request({ op, guestId: excluded.id })).rejects.toThrow('No browser guest');
    }
    await expect(browser!.pickElement(excluded.id)).rejects.toThrow('No browser guest');
  });

  it('does not install a picker into an outgoing document while navigation is pending', async () => {
    const { host } = setup();
    const page = attach(host, 'persist:hudson-browser');
    const execute = vi.spyOn(page, 'executeJavaScriptInIsolatedWorld');
    page.emit('did-start-loading');
    expect(await browser!.pickElement(page.id)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it('settles replacements immediately and ignores late answers without cancelling the new pick', async () => {
    const { host, request } = setup();
    const page = attach(host, 'persist:hudson-browser');
    let answer!: (value: unknown) => void;
    const execute = vi.spyOn(page, 'executeJavaScriptInIsolatedWorld')
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }))
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise(() => {}));
    const first = browser!.pickElement(page.id);
    const next = browser!.pickElement(page.id);
    await expect(first).resolves.toBeNull();
    answer({ target });
    await Promise.resolve();
    await request({ op: 'grab.cancel', guestId: page.id });
    await expect(next).resolves.toBeNull();
    expect(execute.mock.calls.map((call) => call[2])).toEqual([true, false, true, false]);
    expect(execute.mock.calls[1][1]).not.toEqual(execute.mock.calls[3][1]);
    expect(page.listenerCount('did-start-navigation')).toBe(0);
  });

  it('shares the guest with rich grabs, leaving independent guests alone', async () => {
    const { host } = setup();
    const page = attach(host, 'persist:hudson-browser');
    const other = attach(host, 'persist:hudson-browser');
    for (const guest of [page, other]) {
      vi.spyOn(guest, 'executeJavaScriptInIsolatedWorld').mockImplementation(() => new Promise(() => {}));
    }
    const independent = browser!.pickElement(other.id);
    const first = browser!.pickElement(page.id);
    const rich = browser!.grab(page.id, 'region');
    await expect(first).resolves.toBeNull();
    const last = browser!.pickElement(page.id);
    await expect(rich).resolves.toBeNull();
    browser!.cancelGrab(page.id);
    await expect(last).resolves.toBeNull();
    expect(other.listenerCount('did-start-navigation')).toBe(1);
    browser!.cancelGrab(other.id);
    await expect(independent).resolves.toBeNull();
  });

  it('releases listeners after a script failure and rejects results from a different URL', async () => {
    const { host } = setup();
    const page = attach(host, 'persist:hudson-browser');
    vi.spyOn(page, 'executeJavaScriptInIsolatedWorld')
      .mockRejectedValueOnce(new Error('no execution context'))
      .mockResolvedValueOnce({ target });
    await expect(browser!.pickElement(page.id)).rejects.toThrow('no execution context');
    expect(page.listenerCount('did-start-navigation')).toBe(0);
    const next = browser!.pickElement(page.id);
    page.url = 'https://example.org/after';
    await expect(next).resolves.toBeNull();
  });

  it.each(['navigation', 'committed navigation', 'guest closed', 'guest crashed', 'host closed', 'host crashed', 'disposed'])(
    'ends a pending pick on %s even if the page does not answer',
    async (reason) => {
      const { host } = setup();
      const page = attach(host, 'persist:hudson-browser');
      const execute = vi.spyOn(page, 'executeJavaScriptInIsolatedWorld').mockImplementation(() => new Promise(() => {}));
      const pick = browser!.pickElement(page.id);
      page.emit('did-start-navigation', { isMainFrame: false });
      expect(page.listenerCount('did-start-navigation')).toBe(1);
      switch (reason) {
        case 'navigation': page.emit('did-start-navigation', { isMainFrame: true }); break;
        case 'committed navigation': page.emit('did-navigate', {}, page.url); break;
        case 'guest closed': page.destroy(); break;
        case 'guest crashed': page.emit('render-process-gone'); break;
        case 'host closed': host.destroy(); break;
        case 'host crashed': host.emit('render-process-gone'); break;
        case 'disposed': browser!.dispose(); browser = null; break;
      }
      await expect(pick).resolves.toBeNull();
      if (reason === 'guest crashed' || reason === 'guest closed') expect(execute).toHaveBeenCalledTimes(1);
      expect(page.listenerCount('did-start-navigation')).toBe(0);
      expect(host.listenerCount('render-process-gone')).toBe(0);
    },
  );
});

describe('browser guests', () => {
  it('blocks CDP methods that reach past the one page', () => {
    for (const method of ['Browser.close', 'Target.createTarget', 'SystemInfo.getInfo', 'Target.attachToBrowserTarget']) {
      expect(isBlockedCdpMethod(method)).toBe(true);
    }
    for (const method of ['Page.navigate', 'Runtime.evaluate', 'Input.dispatchMouseEvent', 'Accessibility.getFullAXTree', 'Target.setAutoAttach']) {
      expect(isBlockedCdpMethod(method)).toBe(false);
    }
  });

  it('lists only guests in browser partitions', () => {
    const { host } = setup();
    const page = attach(host, 'persist:hudson-browser');
    attach(host, 'persist:hudson-watch');
    expect(browser!.guests().map((g) => g.guestId)).toEqual([page.id]);
    expect(() => browser!.attachDebugger(page.id + 1, 'x')).toThrow('No browser guest');
  });

  it('gives one driver the debugger, tells the shell, and lets the person take it back', async () => {
    const { host, browserEvents, request } = setup();
    const page = attach(host, 'persist:hudson-browser');
    const lease = browser!.attachDebugger(page.id, 'scout-mcp');
    expect(page.debugger.attached).toBe(true);
    expect(() => browser!.attachDebugger(page.id, 'other')).toThrow('driven by scout-mcp');
    expect(browser!.guests()[0]).toMatchObject({ debugger: true, holds: ['agent:scout-mcp'] });
    expect(browserEvents.at(-1)).toMatchObject({ type: 'driver', guestId: page.id, driver: { name: 'scout-mcp' } });

    await expect(lease.send('Page.navigate', { url: 'https://a.test' })).resolves.toEqual({ echoed: 'Page.navigate' });
    await expect(lease.send('Browser.close')).rejects.toThrow('not allowed');

    const events: string[] = [];
    lease.onEvent((method) => events.push(method));
    page.debugger.emit('message', {}, 'Page.loadEventFired', {}, '');
    expect(events).toEqual(['Page.loadEventFired']);

    const ended: string[] = [];
    lease.onEnd((reason) => ended.push(reason));
    await request({ op: 'takeover', guestId: page.id });
    expect(ended).toEqual(['taken over']);
    expect(page.debugger.attached).toBe(false);
    expect(browser!.guests()[0]).toMatchObject({ debugger: false, holds: [] });
    expect(browserEvents.at(-1)).toEqual({ type: 'driver', guestId: page.id, driver: null });
    await expect(lease.send('Page.reload')).rejects.toThrow('ended');
  });

  it('ends the lease when the page closes', () => {
    const { host } = setup();
    const page = attach(host, 'persist:hudson-browser');
    const lease = browser!.attachDebugger(page.id, 'agent');
    const ended: string[] = [];
    lease.onEnd((reason) => ended.push(reason));
    page.destroy();
    expect(ended).toEqual(['target closed']);
    expect(browser!.drivers()).toEqual([]);
  });

  it("serves only a window's own guests to its page", async () => {
    const { host, request } = setup();
    const page = attach(host, 'persist:hudson-browser');
    await expect(request({ op: 'capture', guestId: page.id }, new E.FakeContents())).rejects.toThrow("isn't in this window");
    await expect(request({ op: 'capture', guestId: page.id })).resolves.toMatchObject({ width: 800, height: 600 });
  });

  it('scales a capture down until it fits the budget', async () => {
    const contents = new E.FakeContents() as unknown as Parameters<typeof capturePng>[0];
    const shot = await capturePng(contents, { x: 0, y: 0, width: 400, height: 300 }, 50_000);
    expect(shot.bytes).toBeLessThanOrEqual(50_000);
    expect(shot.width).toBeLessThan(400);
    expect(shot.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('opens a tab for a host process and answers its guest when it attaches', async () => {
    const { host, sent } = setup();
    const opened = browser!.open('https://docs.test/');
    expect(sent).toEqual([{ command: 'tabs.open', args: { request: { appId: 'browser', params: { url: 'https://docs.test/' } } } }]);
    attach(host, 'persist:hudson-watch');
    const page = attach(host, 'persist:hudson-browser', 'https://docs.test/');
    await expect(opened).resolves.toMatchObject({ guestId: page.id, url: 'https://docs.test/' });
  });
});

describe('installBrowser defaults', () => {
  it("takes browserTabApp's partition and app id when the app names neither", async () => {
    const b = fakeBridge();
    const win = new E.BrowserWindow();
    installGuests(win as never, b.bridge, {});
    browser = installBrowser({ bridge: b.bridge });
    const page = attach(win.webContents, 'persist:hudson-browser');
    attach(win.webContents, 'persist:hudson-browser-2');
    attach(win.webContents, 'persist:hudson-watch');
    expect(browser.guests().map((g) => g.guestId)).toEqual([page.id]);
    const opened = browser.open('https://docs.test/');
    expect(b.sent).toEqual([{ command: 'tabs.open', args: { request: { appId: 'hudson.browser', params: { url: 'https://docs.test/' } } } }]);
    const next = attach(win.webContents, 'persist:hudson-browser', 'https://docs.test/');
    await expect(opened).resolves.toMatchObject({ guestId: next.id });
  });
});

describe('browser relay', () => {
  let dir: string;
  let relay: HudsonBrowserRelay | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hudson-relay-'));
  });
  afterEach(async () => {
    await relay?.close();
    relay = null;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A line-protocol client: `call` answers by id, `events` collects the rest. */
  async function client(socketPath: string) {
    const socket = connect(socketPath);
    await new Promise<void>((done) => socket.once('connect', () => done()));
    socket.setEncoding('utf8');
    const waiting = new Map<number, (m: Record<string, unknown>) => void>();
    const events: Array<Record<string, unknown>> = [];
    let buffer = '';
    let nextId = 1;
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let i = buffer.indexOf('\n');
      while (i >= 0) {
        const message = JSON.parse(buffer.slice(0, i)) as Record<string, unknown>;
        buffer = buffer.slice(i + 1);
        if (typeof message.id === 'number') waiting.get(message.id)?.(message);
        else events.push(message);
        i = buffer.indexOf('\n');
      }
    });
    const call = (body: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = nextId++;
        waiting.set(id, resolve);
        socket.write(`${JSON.stringify({ id, ...body })}\n`);
      });
    return { socket, call, events };
  }

  it('refuses a socket path too long for a Unix socket', async () => {
    setup();
    await expect(
      serveBrowserRelay({ browser: browser!, socketPath: join(dir, 'x'.repeat(120), 'relay.sock'), infoPath: join(dir, 'relay.json') }),
    ).rejects.toThrow(/longer than 103 bytes/);
  });

  it('drives a browser guest over CDP after a hello with the token, and only then', async () => {
    const { host } = setup();
    const page = attach(host, 'persist:hudson-browser');
    attach(host, 'persist:hudson-watch');
    const socketPath = join(dir, 'relay.sock');
    const infoPath = join(dir, 'relay.json');
    relay = await serveBrowserRelay({ browser: browser!, socketPath, infoPath, app: 'test' });

    const info = JSON.parse(readFileSync(infoPath, 'utf8')) as { token: string; socketPath: string };
    expect(info.socketPath).toBe(socketPath);
    expect(statSync(infoPath).mode & 0o777).toBe(0o600);
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    const early = await client(socketPath);
    expect(await early.call({ op: 'targets' })).toMatchObject({ ok: false, error: expect.stringContaining('hello') });

    const bad = await client(socketPath);
    expect(await bad.call({ op: 'hello', token: 'nope' })).toMatchObject({ ok: false, error: 'Bad relay token' });

    const c = await client(socketPath);
    expect(await c.call({ op: 'hello', token: info.token, name: 'scout-mcp' })).toMatchObject({ ok: true, result: { version: 1, app: 'test' } });
    const targets = (await c.call({ op: 'targets' })).result as Array<{ targetId: number }>;
    expect(targets.map((t) => t.targetId)).toEqual([page.id]);

    expect(await c.call({ op: 'send', targetId: page.id, method: 'Page.reload' })).toMatchObject({ ok: false, error: expect.stringContaining('Attach') });
    expect(await c.call({ op: 'attach', targetId: page.id })).toMatchObject({ ok: true });
    expect(await c.call({ op: 'send', targetId: page.id, method: 'Runtime.evaluate', params: { expression: '1' } })).toMatchObject({
      ok: true,
      result: { echoed: 'Runtime.evaluate' },
    });
    page.debugger.emit('message', {}, 'Page.frameNavigated', { frame: {} }, '');
    await vi.waitFor(() => expect(c.events).toContainEqual({ event: 'cdp', targetId: page.id, method: 'Page.frameNavigated', params: { frame: {} } }));

    // The client goes away: its lease ends and the person has the page back.
    c.socket.destroy();
    await vi.waitFor(() => expect(page.debugger.attached).toBe(false));
    expect(browser!.drivers()).toEqual([]);
    early.socket.destroy();
    bad.socket.destroy();
  });
});
