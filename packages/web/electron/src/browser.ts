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
import { BrowserWindow, type WebContents } from 'electron';
import {
  HUDSON_BROWSER_CHANNEL,
  type HudsonBrowserCapture,
  type HudsonBrowserDriver,
  type HudsonBrowserEvent,
  type HudsonBrowserRect,
  type HudsonGrabKind,
  type HudsonGrabResult,
  type HudsonGuestState,
} from 'hudsonkit/bridge-protocol';
import type { HudsonBridge } from './bridge';
import { clearMarkerScript, GRAB_CANCEL_SCRIPT, GRAB_WORLD_ID, grabScript, reactInfoScript } from './grab-script';
import { clampGrabPayload } from './grab';
import { allGuests, findGuest, guestRegistryFor, onGuestAttached, type HudsonGuestAttached } from './guests';

export interface HudsonBrowserOptions {
  bridge: HudsonBridge;
  /** The partitions whose guests are browser guests. */
  partitions: (partition: string) => boolean;
  /** The tab app that shows one browser page. `open` asks the shell for one with `{ url }` params. */
  appId?: string;
  /** Open a page for a host process. Default: `tabs.open` for `appId` in the focused window. */
  openTab?: (url: string) => void;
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
  grab(guestId: number, kind?: HudsonGrabKind, capture?: boolean): Promise<HudsonGrabResult>;
  cancelGrab(guestId: number): void;
  /** Take the guest's debugger for `driver`. Throws if someone else holds it. */
  attachDebugger(guestId: number, driver: string): HudsonDebuggerLease;
  drivers(): Array<{ guestId: number; driver: HudsonBrowserDriver }>;
  /** End whatever lease holds the guest: the person takes the page back. */
  takeover(guestId: number): void;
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
  const maxBytes = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE;
  const owners = new Map<number, Owner>();
  const grabbing = new Set<number>();

  const isBrowser = (guest: { state: Readonly<HudsonGuestState> } | undefined) => !!guest && options.partitions(guest.state.partition);

  const browserGuest = (guestId: number): HudsonGuestAttached => {
    const guest = findGuest(guestId);
    if (!guest || !isBrowser(guest)) throw new Error(`No browser guest ${guestId}`);
    return guest;
  };

  const emit = (host: WebContents, event: HudsonBrowserEvent) => {
    if (!host.isDestroyed()) bridge.emit(HUDSON_BROWSER_CHANNEL, event, host);
  };

  async function capture(guestId: number, rect?: HudsonBrowserRect): Promise<HudsonBrowserCapture> {
    const guest = browserGuest(guestId);
    const hold = guest.registry.hold(guestId, 'capture');
    try {
      return await capturePng(guest.contents, rect, maxBytes);
    } finally {
      guest.registry.release(hold);
    }
  }

  async function grab(guestId: number, kind: HudsonGrabKind = 'element', withCapture = true): Promise<HudsonGrabResult> {
    const guest = browserGuest(guestId);
    const contents = guest.contents;
    if (grabbing.has(guestId)) cancelGrab(guestId);
    grabbing.add(guestId);
    try {
      if (kind === 'page') {
        const raw = await contents.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: PAGE_SCRIPT }], false);
        const payload = clampGrabPayload(raw);
        if (!payload) return null;
        return { kind, payload: { ...payload, capture: withCapture ? await capture(guestId) : null } };
      }
      const marker = randomUUID();
      // Bring the page forward, so Escape and clicks reach the picker.
      contents.focus();
      const raw = await contents.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: grabScript(kind, marker, options.accent) }], true);
      if (!raw) return null;
      let react: unknown = null;
      try {
        react = await contents.executeJavaScript(reactInfoScript(marker), false);
      } catch {
        void contents.executeJavaScript(clearMarkerScript(marker), false).catch(() => {});
      }
      const payload = clampGrabPayload(raw, react);
      if (!payload) return null;
      let shot: HudsonBrowserCapture | null = null;
      if (withCapture && payload.target.rect.width >= 1 && payload.target.rect.height >= 1) {
        // Let the page repaint without the picker's overlay first.
        await new Promise((done) => setTimeout(done, 60));
        shot = await capture(guestId, payload.target.rect).catch(() => null);
      }
      return { kind, payload: { ...payload, capture: shot } };
    } finally {
      grabbing.delete(guestId);
    }
  }

  function cancelGrab(guestId: number): void {
    const guest = findGuest(guestId);
    if (!guest) return;
    void guest.contents.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: GRAB_CANCEL_SCRIPT }], false).catch(() => {});
  }

  function attachDebugger(guestId: number, driverName: string): HudsonDebuggerLease {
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
    return lease;
  }

  function takeover(guestId: number): void {
    owners.get(guestId)?.end('taken over');
  }

  function guests(): HudsonGuestState[] {
    return allGuests()
      .filter(isBrowser)
      .map((g) => ({ ...g.state, holds: [...g.state.holds] }));
  }

  function defaultOpenTab(url: string): void {
    if (!options.appId) throw new Error('installBrowser: open needs appId or openTab');
    const windows = [BrowserWindow.getFocusedWindow(), ...BrowserWindow.getAllWindows()].filter(
      (w): w is BrowserWindow => !!w && !w.isDestroyed() && !!guestRegistryFor(w.webContents),
    );
    const win = windows[0];
    if (!win) throw new Error('No window can show a browser tab');
    if (win.isMinimized()) win.restore();
    win.show();
    bridge.send('tabs.open', { request: { appId: options.appId, params: { url } } }, win.webContents);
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
    grab,
    cancelGrab,
    attachDebugger,
    drivers,
    takeover,
    open,
    dispose() {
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
