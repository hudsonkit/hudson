// ---------------------------------------------------------------------------
// Browser guests: web guests the person browses, and agents can drive.
//
// A browser guest is a web guest (guests.ts) in a partition the app names.
// On top of the guest policy, main gives them:
//
// - Captures: a PNG of the page or part of it, with throttling held off while
//   it runs (a cold guest can stall capturePage; T3's paint nudge).
// - Element grab: the person picks an element, a region or the page, and the
//   shell gets a checked payload (grab-script.ts, grab.ts).
// - One debugger owner per guest (Orca's electron-debugger-lease, T3's
//   "manager owns the single debugger attachment"). An agent holds the lease
//   while it drives the page; the shell sees who is driving and can take the
//   page back. Throttling stays off while an agent holds a page.
//
// Agents reach the debugger through the relay (browser-relay.ts), never
// through Electron's remote-debugging port, which would expose every page in
// the app, the app's own page included.
// ---------------------------------------------------------------------------
import { randomUUID } from 'node:crypto';
import { BrowserWindow, clipboard, Menu, shell, type MenuItemConstructorOptions, type WebContents } from 'electron';
import {
  HUDSON_BROWSER_CHANNEL,
  type HudsonBrowserCapture,
  type HudsonBrowserDriver,
  type HudsonBrowserEvent,
  type HudsonBrowserRect,
  type HudsonDevToolsMode,
  type HudsonElementPick,
  type HudsonGrabKind,
  type HudsonGrabResult,
  type HudsonGuestState,
} from 'hudsonkit/bridge-protocol';
import type { HudsonBridge } from './bridge';
import {
  cancelElementPickScript,
  clearMarkerScript,
  elementPickScript,
  GRAB_CANCEL_SCRIPT,
  GRAB_WORLD_ID,
  grabScript,
  reactInfoScript,
} from './grab-script';
import { clampElementPick, clampGrabPayload } from './grab';
import { createBrowserPipController, type BrowserPipControllerOptions } from './browser-pip';
import { BROWSER_TAB_APP_ID, DEFAULT_BROWSER_PARTITION } from './browser-defaults';
import { allGuests, findGuest, guestRegistryFor, isWebUrl, onGuestAttached, type HudsonGuestAttached } from './guests';

export interface HudsonBrowserOptions {
  bridge: HudsonBridge;
  /** The partitions whose guests are browser guests. Default: only `persist:hudson-browser`, browserTabApp's default. */
  partitions?: (partition: string) => boolean;
  /** The tab app that shows one browser page. `open` asks the shell for one with `{ url }` params. Default `hudson.browser`, browserTabApp's default. */
  appId?: string;
  /** Open a page for a host process. Default: `tabs.open` for `appId` in the focused window. */
  openTab?: (url: string) => void;
  /** Explain how to reopen a hidden preview and enable the host action while its tab exists. */
  pipRecovery?: BrowserPipControllerOptions['recovery'];
  /** Largest capture PNG, in bytes; bigger ones are scaled down. Default 2 MB (Orca's budget). */
  maxCaptureBytes?: number;
  /** The picker's highlight colour. */
  accent?: string;
}

/** A host process's hold on one guest's debugger. */
export interface HudsonDebuggerLease {
  readonly guestId: number;
  readonly driver: HudsonBrowserDriver;
  /** Send a CDP command. `sessionId` targets a child session (an iframe). */
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  /** CDP events from the page. Returns an unsubscribe. */
  onEvent(listener: (method: string, params: unknown, sessionId?: string) => void): () => void;
  /** Called once when the lease ends: released, taken over, page closed, debugger detached. */
  onEnd(listener: (reason: string) => void): () => void;
  release(): void;
}

export interface HudsonBrowser {
  /** Browser guests in every window. */
  guests(): HudsonGuestState[];
  capture(guestId: number, rect?: HudsonBrowserRect): Promise<HudsonBrowserCapture>;
  /** Pick a single element without collecting page markup, React details or an image. */
  pickElement(guestId: number): Promise<HudsonElementPick | null>;
  grab(guestId: number, kind?: HudsonGrabKind, capture?: boolean): Promise<HudsonGrabResult>;
  /** Cancel a pickElement or grab request. */
  cancelGrab(guestId: number): void;
  /** Take the guest's debugger for `driver`. Throws if someone else holds it. */
  attachDebugger(guestId: number, driver: string, options?: { pip?: boolean; note?: string }): HudsonDebuggerLease;
  drivers(): Array<{ guestId: number; driver: HudsonBrowserDriver }>;
  /** End whatever lease holds the guest: the person takes the page back. */
  takeover(guestId: number): void;
  /** Open, close, or toggle floating Picture-in-Picture preview for a browser guest. */
  openPip(guestId: number, options?: { source?: 'manual' | 'agent'; note?: string }): boolean;
  closePip(guestId?: number): boolean;
  togglePip(guestId: number): boolean;
  setPipNote(guestId: number, note: string | null): void;
  /** Open DevTools for a browser guest. */
  openDevTools(guestId: number, mode?: HudsonDevToolsMode): boolean;
  /** Close DevTools for a browser guest. */
  closeDevTools(guestId: number): boolean;
  /** Toggle DevTools for a browser guest. Returns whether DevTools is now open. */
  toggleDevTools(guestId: number, mode?: HudsonDevToolsMode): boolean;
  /** Open a page in a new browser tab and answer its guest once it attaches. */
  open(url: string, timeoutMs?: number): Promise<HudsonGuestState>;
  dispose(): void;
}

/**
 * CDP domains and methods a lease may not use: anything that reaches past the
 * one page (the browser, other targets, the machine).
 */
const BLOCKED_METHOD = /^(Browser\.|SystemInfo\.|Tethering\.|Target\.(createTarget|createBrowserContext|disposeBrowserContext|attachToBrowserTarget|exposeDevToolsProtocol|closeTarget)$|Storage\.clearDataForOrigin$)/;

export function isBlockedCdpMethod(method: string): boolean {
  return BLOCKED_METHOD.test(method);
}

const DEFAULT_MAX_CAPTURE = 2 * 1024 * 1024;

interface Owner {
  lease: HudsonDebuggerLease;
  end(reason: string): void;
}

let installed: HudsonBrowser | null = null;

export function installBrowser(options: HudsonBrowserOptions): HudsonBrowser {
  if (installed) throw new Error('installBrowser: already installed; dispose it first.');
  const { bridge } = options;
  const partitions = options.partitions ?? ((partition: string) => partition === DEFAULT_BROWSER_PARTITION);
  const appId = options.appId ?? BROWSER_TAB_APP_ID;
  const maxBytes = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE;
  const owners = new Map<number, Owner>();
  const grabbing = new Map<number, () => void>();

  const isBrowser = (guest: { state: Readonly<HudsonGuestState> } | undefined) => !!guest && partitions(guest.state.partition);

  const browserGuest = (guestId: number): HudsonGuestAttached => {
    const guest = findGuest(guestId);
    if (!guest || !isBrowser(guest)) throw new Error(`No browser guest ${guestId}`);
    return guest;
  };

  const emit = (host: WebContents, event: HudsonBrowserEvent) => {
    if (!host.isDestroyed()) bridge.emit(HUDSON_BROWSER_CHANNEL, event, host);
  };

  const pip = createBrowserPipController({
    recovery: options.pipRecovery,
    onFocusGuest: (guest) => {
      const hostWin = BrowserWindow.fromWebContents(guest.host);
      if (hostWin && !hostWin.isDestroyed()) {
        if (hostWin.isMinimized()) hostWin.restore();
        hostWin.show();
        hostWin.focus();
      }
      if (guest.state.instanceId) {
        bridge.send('tabs.focus', { instanceId: guest.state.instanceId }, guest.host);
      }
    },
    onTakeover: (guestId) => takeover(guestId),
    onStateChange: (guestId, open, host) => emit(host, { type: 'pip', guestId, open }),
    getDriver: (guestId) => owners.get(guestId)?.lease.driver ?? null,
  });

  async function capture(guestId: number, rect?: HudsonBrowserRect): Promise<HudsonBrowserCapture> {
    const guest = browserGuest(guestId);
    const hold = guest.registry.hold(guestId, 'capture');
    try {
      return await capturePng(guest.contents, rect, maxBytes);
    } finally {
      guest.registry.release(hold);
    }
  }

  // One picker per guest. Settle in main even if the outgoing document's
  // script never answers. A late answer cannot disarm its replacement.
  function runGrab<T>(
    { contents, host, state }: HudsonGuestAttached,
    cancelCode: string | null,
    run: (active: () => boolean) => Promise<T | null>,
  ): Promise<T | null> {
    const guestId = contents.id;
    cancelGrab(guestId);
    return new Promise((resolve, reject) => {
      const active = () => grabbing.get(guestId) === cancel;
      function cleanup() {
        if (!active()) return;
        grabbing.delete(guestId);
        contents.off('did-start-navigation', navigating);
        contents.off('did-navigate', cancel);
        for (const page of [contents, host]) {
          page.off('destroyed', cancel);
          page.off('render-process-gone', cancel);
        }
      }
      function navigating(details: { isMainFrame?: boolean }, _url: string, _inPlace: boolean, main: boolean) {
        if ((details.isMainFrame ?? main) !== false) cancel();
      }
      function cancel() {
        if (!active()) return;
        cleanup();
        resolve(null);
        if (cancelCode && !contents.isDestroyed() && !state.crashed) {
          void contents.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: cancelCode }], false).catch(() => {});
        }
      }
      grabbing.set(guestId, cancel);
      contents.on('did-start-navigation', navigating);
      contents.once('did-navigate', cancel);
      for (const page of [contents, host]) {
        page.once('destroyed', cancel);
        page.once('render-process-gone', cancel);
      }
      run(active).then(
        (result) => {
          cleanup();
          resolve(result);
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    });
  }

  async function pickElement(guestId: number): Promise<HudsonElementPick | null> {
    const guest = browserGuest(guestId);
    const contents = guest.contents;
    const requestId = randomUUID();
    return runGrab(guest, cancelElementPickScript(requestId), async (active) => {
      const url = contents.getURL();
      if (!isWebUrl(url) || guest.state.crashed || guest.state.loading || !guest.state.visible) return null;
      contents.focus();
      const raw = await contents.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: elementPickScript(requestId) }], true);
      if (!active() || !guest.state.visible || findGuest(guestId)?.contents !== contents || contents.getURL() !== url) return null;
      return clampElementPick(raw, url);
    });
  }

  async function grab(guestId: number, kind: HudsonGrabKind = 'element', withCapture = true): Promise<HudsonGrabResult> {
    const guest = browserGuest(guestId);
    const contents = guest.contents;
    return runGrab(guest, kind === 'page' ? null : GRAB_CANCEL_SCRIPT, async (active) => {
      if (kind === 'page') {
        const raw = await contents.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: PAGE_SCRIPT }], false);
        if (!active()) return null;
        const payload = clampGrabPayload(raw);
        if (!payload) return null;
        return { kind, payload: { ...payload, capture: withCapture ? await capture(guestId) : null } };
      }
      const marker = randomUUID();
      // Bring the page forward, so Escape and clicks reach the picker.
      contents.focus();
      const raw = await contents.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: grabScript(kind, marker, options.accent) }], true);
      if (!active() || !raw) return null;
      let react: unknown = null;
      try {
        react = await contents.executeJavaScript(reactInfoScript(marker), false);
      } catch {
        void contents.executeJavaScript(clearMarkerScript(marker), false).catch(() => {});
      }
      const payload = clampGrabPayload(raw, react);
      if (!active() || !payload) return null;
      let shot: HudsonBrowserCapture | null = null;
      if (withCapture && payload.target.rect.width >= 1 && payload.target.rect.height >= 1) {
        // Let the page repaint without the picker's overlay first.
        await new Promise((done) => setTimeout(done, 60));
        if (!active()) return null;
        shot = await capture(guestId, payload.target.rect).catch(() => null);
      }
      return { kind, payload: { ...payload, capture: shot } };
    });
  }

  function cancelGrab(guestId: number): void {
    grabbing.get(guestId)?.();
  }

  function attachDebugger(guestId: number, driverName: string, attachOpts?: { pip?: boolean; note?: string }): HudsonDebuggerLease {
    const guest = browserGuest(guestId);
    if (owners.has(guestId)) throw new Error(`Browser guest ${guestId} is driven by ${owners.get(guestId)!.lease.driver.name}`);
    const contents = guest.contents;
    const dbg = contents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');

    const driver: HudsonBrowserDriver = { name: driverName.slice(0, 80) || 'agent', since: Date.now() };
    const eventListeners = new Set<(method: string, params: unknown, sessionId?: string) => void>();
    const endListeners = new Set<(reason: string) => void>();
    const hold = guest.registry.hold(guestId, `agent:${driver.name}`);
    let ended = false;

    const onMessage = (_event: unknown, method: string, params: unknown, sessionId?: string) => {
      for (const listener of eventListeners) listener(method, params, sessionId || undefined);
    };
    const onDetach = (_event: unknown, reason: string) => end(reason || 'detached');
    const onDestroyed = () => end('target closed');
    dbg.on('message', onMessage as never);
    dbg.on('detach', onDetach as never);
    contents.once('destroyed', onDestroyed);

    function end(reason: string) {
      if (ended) return;
      ended = true;
      owners.delete(guestId);
      dbg.removeListener('message', onMessage as never);
      dbg.removeListener('detach', onDetach as never);
      contents.removeListener('destroyed', onDestroyed);
      if (!contents.isDestroyed()) {
        try {
          if (dbg.isAttached()) dbg.detach();
        } catch {}
      }
      guest.registry.release(hold);
      guest.registry.patch(guestId, { debugger: false });
      emit(guest.host, { type: 'driver', guestId, driver: null });
      pip.onAgentEnd(guestId);
      for (const listener of endListeners) listener(reason);
      endListeners.clear();
      eventListeners.clear();
    }

    const lease: HudsonDebuggerLease = {
      guestId,
      driver,
      async send(method, params, sessionId) {
        if (ended) throw new Error('The debugger lease has ended');
        if (isBlockedCdpMethod(method)) throw new Error(`${method} is not allowed on a browser guest`);
        return dbg.sendCommand(method, params ?? {}, sessionId);
      },
      onEvent(listener) {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onEnd(listener) {
        if (ended) {
          listener('ended');
          return () => {};
        }
        endListeners.add(listener);
        return () => endListeners.delete(listener);
      },
      release: () => end('released'),
    };
    owners.set(guestId, { lease, end });
    guest.registry.patch(guestId, { debugger: true });
    emit(guest.host, { type: 'driver', guestId, driver });
    if (attachOpts?.pip !== false) {
      try {
        pip.open(guestId, { source: 'agent', note: attachOpts?.note });
      } catch {
        // Headless/unit test environments without BrowserWindow display support skip PiP cleanly.
      }
    } else {
      pip.syncDriver(guestId, driver);
    }
    return lease;
  }

  function takeover(guestId: number): void {
    owners.get(guestId)?.end('taken over');
  }

  function parseDevToolsMode(value: unknown): HudsonDevToolsMode {
    return value === 'right' || value === 'bottom' || value === 'undocked' || value === 'detach' ? value : 'detach';
  }

  function openDevTools(guestId: number, mode: HudsonDevToolsMode = 'detach'): boolean {
    const guest = browserGuest(guestId);
    guest.contents.openDevTools({ mode, activate: true });
    return true;
  }

  function closeDevTools(guestId: number): boolean {
    const guest = browserGuest(guestId);
    if (guest.contents.isDevToolsOpened()) guest.contents.closeDevTools();
    return false;
  }

  function toggleDevTools(guestId: number, mode: HudsonDevToolsMode = 'detach'): boolean {
    const guest = browserGuest(guestId);
    if (guest.contents.isDevToolsOpened()) {
      guest.contents.closeDevTools();
      return false;
    }
    guest.contents.openDevTools({ mode, activate: true });
    return true;
  }

  // Native right-click menu on every browser guest (Inspect Element, navigation,
  // links, clipboard). Cleaned up when the guest or browser controller goes away.
  const contextCleanups = new Set<() => void>();
  const attachContextMenu = (guest: HudsonGuestAttached) => {
    if (!isBrowser(guest)) return;
    const contents = guest.contents;
    const onContextMenu = (_event: Electron.Event, params: Electron.ContextMenuParams) => {
      if (contents.isDestroyed()) return;
      const items: MenuItemConstructorOptions[] = [];
      const linkUrl = params.linkURL && isWebUrl(params.linkURL) ? params.linkURL : null;
      const pageUrl = contents.getURL();
      const validPageUrl = isWebUrl(pageUrl) ? pageUrl : null;

      if (linkUrl) {
        items.push(
          { label: 'Open Link in New Tab', click: () => (options.openTab ?? defaultOpenTab)(linkUrl) },
          { label: 'Open Link in Default Browser', click: () => void shell.openExternal(linkUrl) },
          { label: 'Copy Link Address', click: () => clipboard.writeText(linkUrl) },
          { type: 'separator' },
        );
      }

      if (params.isEditable) {
        items.push(
          { label: 'Cut', enabled: params.editFlags.canCut, click: () => contents.cut() },
          { label: 'Copy', enabled: params.editFlags.canCopy, click: () => contents.copy() },
          { label: 'Paste', enabled: params.editFlags.canPaste, click: () => contents.paste() },
          { label: 'Select All', enabled: params.editFlags.canSelectAll, click: () => contents.selectAll() },
          { type: 'separator' },
        );
      } else if (params.selectionText?.trim()) {
        items.push(
          { label: 'Copy', click: () => contents.copy() },
          { type: 'separator' },
        );
      }

      items.push(
        { label: 'Back', enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
        { label: 'Forward', enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
        { label: 'Reload', click: () => contents.reload() },
        { label: 'Hard Reload', click: () => contents.reloadIgnoringCache() },
        { type: 'separator' },
      );

      if (validPageUrl) {
        items.push(
          { label: 'Copy Page URL', click: () => clipboard.writeText(validPageUrl) },
          { label: 'Open in Default Browser', click: () => void shell.openExternal(validPageUrl) },
          { type: 'separator' },
        );
      }

      items.push(
        { label: 'Inspect Element', click: () => contents.inspectElement(params.x, params.y) },
        {
          label: contents.isDevToolsOpened() ? 'Close DevTools' : 'Open DevTools',
          click: () => toggleDevTools(guest.state.guestId),
        },
      );

      const hostWindow = BrowserWindow.fromWebContents(guest.host) ?? undefined;
      Menu.buildFromTemplate(items).popup({ window: hostWindow });
    };
    const cleanup = () => {
      contextCleanups.delete(cleanup);
      try {
        contents.removeListener('context-menu', onContextMenu);
      } catch {}
    };
    contents.on('context-menu', onContextMenu);
    contents.once('destroyed', cleanup);
    contextCleanups.add(cleanup);
  };
  for (const existing of allGuests()) attachContextMenu(existing);
  const stopContextAttach = onGuestAttached(attachContextMenu);

  function guests(): HudsonGuestState[] {
    return allGuests()
      .filter(isBrowser)
      .map((g) => ({ ...g.state, holds: [...g.state.holds] }));
  }

  function defaultOpenTab(url: string): void {
    const windows = [BrowserWindow.getFocusedWindow(), ...BrowserWindow.getAllWindows()].filter(
      (w): w is BrowserWindow => !!w && !w.isDestroyed() && !!guestRegistryFor(w.webContents),
    );
    const win = windows[0];
    if (!win) throw new Error('No window can show a browser tab');
    if (win.isMinimized()) win.restore();
    win.show();
    bridge.send('tabs.open', { request: { appId, params: { url } } }, win.webContents);
  }

  function open(url: string, timeoutMs = 10_000): Promise<HudsonGuestState> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stop();
        reject(new Error(`No browser tab attached for ${url} within ${timeoutMs} ms`));
      }, timeoutMs);
      const stop = onGuestAttached((guest) => {
        if (!isBrowser(guest)) return;
        clearTimeout(timer);
        stop();
        resolve({ ...guest.state, holds: [...guest.state.holds] });
      });
      try {
        (options.openTab ?? defaultOpenTab)(url);
      } catch (error) {
        clearTimeout(timer);
        stop();
        reject(error);
      }
    });
  }

  // The shell's half: only a window's own page may act on its guests.
  bridge.setChannel(HUDSON_BROWSER_CHANNEL, async (body, sender) => {
    const req = (body ?? {}) as Record<string, unknown>;
    const own = (guestId: unknown): number => {
      if (typeof guestId !== 'number') throw new Error('guestId is required');
      const guest = browserGuest(guestId);
      if (guest.host !== sender) throw new Error(`Browser guest ${guestId} isn't in this window`);
      return guestId;
    };
    switch (req.op) {
      case 'capture':
        return capture(own(req.guestId), req.rect as HudsonBrowserRect | undefined);
      case 'element.pick':
        return pickElement(own(req.guestId));
      case 'grab': {
        const kind = req.kind === 'region' || req.kind === 'page' ? req.kind : 'element';
        return grab(own(req.guestId), kind, req.capture !== false);
      }
      case 'grab.cancel':
        cancelGrab(own(req.guestId));
        return null;
      case 'takeover':
        takeover(own(req.guestId));
        return null;
      case 'drivers':
        return drivers().filter((d) => findGuest(d.guestId)?.host === sender);
      case 'devtools.toggle':
        return toggleDevTools(own(req.guestId), parseDevToolsMode(req.mode));
      case 'devtools.open':
        return openDevTools(own(req.guestId), parseDevToolsMode(req.mode));
      case 'devtools.close':
        return closeDevTools(own(req.guestId));
      case 'pip.toggle':
        return pip.toggle(own(req.guestId));
      case 'pip.open':
        return pip.open(own(req.guestId), { source: 'manual', note: typeof req.note === 'string' ? req.note : undefined });
      case 'pip.close':
        return pip.close(typeof req.guestId === 'number' ? own(req.guestId) : undefined);
      case 'openExternal': {
        const target = typeof req.url === 'string' ? req.url : '';
        if (!isWebUrl(target)) throw new Error('openExternal requires an http or https url');
        await shell.openExternal(target);
        return null;
      }
      default:
        throw new Error('Unknown hudson.browser op');
    }
  });

  function drivers() {
    return [...owners.entries()].map(([guestId, owner]) => ({ guestId, driver: owner.lease.driver }));
  }

  installed = {
    guests,
    capture,
    pickElement,
    grab,
    cancelGrab,
    attachDebugger,
    drivers,
    takeover,
    openPip: (guestId, opts) => pip.open(guestId, opts),
    closePip: (guestId) => pip.close(guestId),
    togglePip: (guestId) => pip.toggle(guestId),
    setPipNote: (guestId, note) => pip.setNote(guestId, note),
    openDevTools,
    closeDevTools,
    toggleDevTools,
    open,
    dispose() {
      for (const cancel of grabbing.values()) cancel();
      pip.dispose();
      stopContextAttach();
      for (const cleanup of [...contextCleanups]) cleanup();
      for (const owner of [...owners.values()]) owner.end('shutting down');
      bridge.setChannel(HUDSON_BROWSER_CHANNEL, null);
      installed = null;
    },
  };
  return installed;
}

/** The page itself as a grab target: its URL, title and viewport. */
const PAGE_SCRIPT = `({
  page: { url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight } },
  target: { tagName: 'html', selector: 'html', path: 'html', textSnippet: '', htmlSnippet: '', attributes: {}, role: 'document',
    accessibleName: document.title, rect: { x: 0, y: 0, width: innerWidth, height: innerHeight } },
  ancestors: [],
  nearbyText: [],
})`;

/** Capture `rect` (CSS pixels) of a page as a PNG no bigger than `maxBytes`. */
export async function capturePng(contents: WebContents, rect: HudsonBrowserRect | undefined, maxBytes: number): Promise<HudsonBrowserCapture> {
  const zoom = contents.getZoomFactor() || 1;
  const area = rect
    ? {
        x: Math.max(0, Math.floor(rect.x * zoom)),
        y: Math.max(0, Math.floor(rect.y * zoom)),
        width: Math.max(1, Math.ceil(rect.width * zoom)),
        height: Math.max(1, Math.ceil(rect.height * zoom)),
      }
    : undefined;
  let image = await (area ? contents.capturePage(area, { stayHidden: true }) : contents.capturePage(undefined, { stayHidden: true }));
  if (image.isEmpty()) throw new Error('The page drew nothing to capture');
  let png = image.toPNG();
  while (png.length > maxBytes && image.getSize().width > 64) {
    image = image.resize({ width: Math.round(image.getSize().width * 0.7), quality: 'good' });
    png = image.toPNG();
  }
  const { width, height } = image.getSize();
  return { dataUrl: `data:image/png;base64,${png.toString('base64')}`, width, height, bytes: png.length };
}
