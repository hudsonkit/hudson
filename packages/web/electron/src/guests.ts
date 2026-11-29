// ---------------------------------------------------------------------------
// Web guests in a Hudson window (HUD-016 §6).
//
// The guest element and its page stay app code. HudsonKit owns the policy in
// main: which partitions and URLs a guest may use, which preload it gets, how
// its links open, and a registry that removes every listener main added when
// the guest goes away. The shell binds each guest to its tab and hears its
// state over the `hudson.guests` app channel.
//
// The policy functions are pure and exported for tests. `installGuests` wires
// them to a window.
// ---------------------------------------------------------------------------
import { shell, type BrowserWindow, type WebContents, type WebPreferences } from 'electron';
import {
  HUDSON_GUESTS_CHANNEL,
  type HudsonGuestState,
  type HudsonGuestsEvent,
} from 'hudsonkit/bridge-protocol';
import type { HudsonBridge } from './bridge';

export type HudsonGuestLinkAction = 'tab' | 'external' | 'deny';

export interface HudsonGuestOptions {
  /**
   * Partitions a guest may use. Each must start with `persist:hudson-` or
   * `hudson-` (in-memory). Default: any partition with those prefixes.
   */
  partitions?: (partition: string) => boolean;
  /** URLs a guest may load. Default: http and https only. */
  allowUrl?: (url: string) => boolean;
  /** A preload chosen by main for every guest. Default: none. */
  preload?: string;
  /** What happens to window.open and target=_blank in a guest. Default 'tab'. */
  openLinks?: HudsonGuestLinkAction | ((url: string) => HudsonGuestLinkAction);
}

// --- policy -------------------------------------------------------------------

/** True for the partition names HUD-016 allows: `persist:hudson-…` and `hudson-…`. */
export function isHudsonPartition(partition: string): boolean {
  return /^(persist:)?hudson-[A-Za-z0-9._-]+$/.test(partition);
}

/** True for http and https URLs. */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** The options with their defaults filled in. */
export function resolveGuestOptions(options: HudsonGuestOptions = {}): Required<Omit<HudsonGuestOptions, 'preload'>> & Pick<HudsonGuestOptions, 'preload'> {
  // An app's own partition test can narrow the prefixes, never widen them.
  const custom = options.partitions;
  return {
    partitions: (p) => isHudsonPartition(p) && (custom ? custom(p) : true),
    allowUrl: options.allowUrl ?? isWebUrl,
    preload: options.preload,
    openLinks: options.openLinks ?? 'tab',
  };
}

export type GuestAttachCheck = { ok: true } | { ok: false; reason: 'partition' | 'url' };

/** Whether a guest may attach with this partition and first URL. */
export function checkGuestAttach(params: { src?: string; partition?: string }, options: HudsonGuestOptions = {}): GuestAttachCheck {
  const o = resolveGuestOptions(options);
  if (!o.partitions(params.partition ?? '')) return { ok: false, reason: 'partition' };
  // An empty src attaches a blank guest; its first navigation is checked then.
  if (params.src && !o.allowUrl(params.src)) return { ok: false, reason: 'url' };
  return { ok: true };
}

/**
 * Harden the guest's preferences in place: drop any preload the page asked
 * for and set main's own, and force the sandbox settings on.
 */
export function hardenGuestPreferences(prefs: WebPreferences & Record<string, unknown>, options: HudsonGuestOptions = {}): void {
  delete prefs.preload;
  delete prefs.preloadURL;
  delete prefs.additionalArguments;
  if (options.preload) prefs.preload = options.preload;
  prefs.nodeIntegration = false;
  prefs.nodeIntegrationInSubFrames = false;
  prefs.contextIsolation = true;
  prefs.sandbox = true;
  prefs.webSecurity = true;
  prefs.allowRunningInsecureContent = false;
}

/** What to do with a link a guest opens. Only web URLs ever leave the app. */
export function resolveGuestLink(url: string, options: HudsonGuestOptions = {}): HudsonGuestLinkAction {
  const o = resolveGuestOptions(options);
  const action = typeof o.openLinks === 'function' ? o.openLinks(url) : o.openLinks;
  if (action === 'external') return isWebUrl(url) ? 'external' : 'deny';
  if (action === 'tab') return o.allowUrl(url) ? 'tab' : 'deny';
  return 'deny';
}

// --- registry -----------------------------------------------------------------

interface GuestEntry {
  contents: WebContents;
  state: HudsonGuestState;
  /** Every listener main added to the guest, removed when it is destroyed. */
  listeners: Array<{ event: string; fn: (...args: never[]) => void }>;
}

export interface HudsonGuestRegistry {
  /** Guests attached to this window now. */
  list(): HudsonGuestState[];
  get(guestId: number): HudsonGuestState | undefined;
  /** How many listeners main holds on a guest; 0 once it is gone. For tests and checks. */
  listenerCount(guestId: number): number;
  /** Remove the window's own handlers and forget every guest. */
  dispose(): void;
}

/** One registry per host window, so the channel can find a page's guests. */
const registries = new Map<WebContents, GuestRegistryImpl>();
/** Bridges that already serve the `hudson.guests` channel. */
const servedBridges = new WeakSet<HudsonBridge>();

/** The partition and first URL of the guest being attached. */
type AttachInfo = { partition: string; src: string };

class GuestRegistryImpl implements HudsonGuestRegistry {
  readonly guests = new Map<number, GuestEntry>();
  private readonly hostListeners: Array<{ event: string; fn: (...args: never[]) => void }> = [];
  private lastAttach: AttachInfo | null = null;

  constructor(
    readonly host: WebContents,
    private readonly bridge: HudsonBridge,
    private readonly options: HudsonGuestOptions,
  ) {}

  install(): void {
    this.onHost('will-attach-webview', ((event: Electron.Event, prefs: WebPreferences & Record<string, unknown>, params: Record<string, string>) => {
      const partition = params.partition ?? '';
      const src = params.src ?? '';
      const check = checkGuestAttach({ partition, src }, this.options);
      if (!check.ok) {
        event.preventDefault();
        this.emit({ type: 'rejected', reason: check.reason, src, partition });
        return;
      }
      hardenGuestPreferences(prefs, this.options);
      // `did-attach-webview` follows this one for the same guest and doesn't
      // carry the partition; keep it for adopt().
      this.lastAttach = { partition, src };
    }) as never);
    this.onHost('did-attach-webview', ((_event: Electron.Event, guest: WebContents) => this.adopt(guest)) as never);
    this.onHost('destroyed', (() => this.dispose()) as never);
  }

  private onHost(event: string, fn: (...args: never[]) => void): void {
    (this.host.on as (e: string, f: (...a: never[]) => void) => void)(event, fn);
    this.hostListeners.push({ event, fn });
  }

  /** Install the guest's handlers before it loads anything (HUD-016 §6.3). */
  adopt(guest: WebContents): void {
    const info = this.lastAttach ?? { partition: '', src: '' };
    this.lastAttach = null;
    const entry: GuestEntry = {
      contents: guest,
      listeners: [],
      state: {
        guestId: guest.id,
        instanceId: null,
        appId: null,
        url: info.src,
        partition: info.partition,
        loading: false,
        audible: false,
        devtools: false,
        crashed: false,
        unresponsive: false,
      },
    };
    this.guests.set(guest.id, entry);

    const on = (event: string, fn: (...args: never[]) => void) => {
      (guest.on as (e: string, f: (...a: never[]) => void) => void)(event, fn);
      entry.listeners.push({ event, fn });
    };
    const update = (patch: Partial<HudsonGuestState>) => {
      Object.assign(entry.state, patch);
      this.emit({ type: 'state', guest: { ...entry.state } });
    };

    guest.setWindowOpenHandler(({ url }) => {
      const action = resolveGuestLink(url, this.options);
      if (action === 'external') void shell.openExternal(url);
      else if (action === 'tab' && entry.state.appId) {
        this.bridge.send('tabs.open', { request: { appId: entry.state.appId, params: { url } } }, this.host);
      }
      return { action: 'deny' };
    });

    const guard = ((event: Electron.Event, url: string) => {
      if (!resolveGuestOptions(this.options).allowUrl(url)) event.preventDefault();
    }) as never;
    on('will-navigate', guard);
    on('will-redirect', guard);
    on('will-frame-navigate', ((event: Electron.Event & { url?: string; isMainFrame?: boolean }) => {
      if (event.isMainFrame === false) return;
      if (event.url && !resolveGuestOptions(this.options).allowUrl(event.url)) event.preventDefault();
    }) as never);

    on('did-start-loading', (() => update({ loading: true })) as never);
    on('did-stop-loading', (() => update({ loading: false, url: guest.getURL() })) as never);
    on('did-navigate', ((_e: unknown, url: string) => update({ url })) as never);
    on('audio-state-changed', ((event: { audible?: boolean }) => update({ audible: !!event.audible })) as never);
    on('devtools-opened', (() => update({ devtools: true })) as never);
    on('devtools-closed', (() => update({ devtools: false })) as never);
    on('render-process-gone', (() => update({ crashed: true, loading: false })) as never);
    on('unresponsive', (() => update({ unresponsive: true })) as never);
    on('responsive', (() => update({ unresponsive: false })) as never);

    (guest.once as (e: string, f: () => void) => void)('destroyed', () => this.forget(guest.id));
    this.emit({ type: 'state', guest: { ...entry.state } });
  }

  /** Bind a guest to the tab that holds it. Only this window's page may bind its own guests. */
  bind(guestId: number, instanceId: string, appId: string | undefined): HudsonGuestState {
    const entry = this.guests.get(guestId);
    if (!entry) throw new Error(`No guest ${guestId} in this window`);
    entry.state.instanceId = instanceId;
    entry.state.appId = appId ?? entry.state.appId;
    this.emit({ type: 'state', guest: { ...entry.state } });
    return { ...entry.state };
  }

  private forget(guestId: number): void {
    const entry = this.guests.get(guestId);
    if (!entry) return;
    // Remove them even from a destroyed guest: `destroyed` is when this runs,
    // and the listeners would otherwise keep their closures alive.
    for (const { event, fn } of entry.listeners) removeListener(entry.contents, event, fn);
    entry.listeners.length = 0;
    this.guests.delete(guestId);
    this.emit({ type: 'closed', guestId, instanceId: entry.state.instanceId });
  }

  private emit(event: HudsonGuestsEvent): void {
    if (!this.host.isDestroyed()) this.bridge.emit(HUDSON_GUESTS_CHANNEL, event, this.host);
  }

  list(): HudsonGuestState[] {
    return [...this.guests.values()].map((g) => ({ ...g.state }));
  }

  get(guestId: number): HudsonGuestState | undefined {
    const g = this.guests.get(guestId);
    return g ? { ...g.state } : undefined;
  }

  listenerCount(guestId: number): number {
    return this.guests.get(guestId)?.listeners.length ?? 0;
  }

  dispose(): void {
    for (const id of [...this.guests.keys()]) this.forget(id);
    for (const { event, fn } of this.hostListeners) removeListener(this.host, event, fn);
    this.hostListeners.length = 0;
    registries.delete(this.host);
  }
}

function removeListener(contents: WebContents, event: string, fn: (...args: never[]) => void): void {
  try {
    (contents.removeListener as (e: string, f: (...a: never[]) => void) => void)(event, fn);
  } catch {
    // A destroyed WebContents may refuse; its listeners go with it.
  }
}

/** Answers `hudson.guests` requests from a window's page. */
function serveGuestChannel(bridge: HudsonBridge): void {
  if (servedBridges.has(bridge)) return;
  servedBridges.add(bridge);
  bridge.setChannel(HUDSON_GUESTS_CHANNEL, (body, sender) => {
    const registry = registries.get(sender);
    if (!registry) throw new Error('This page has no guests');
    const req = (body ?? {}) as Record<string, unknown>;
    if (req.op === 'list') return registry.list();
    if (req.op === 'bind') {
      if (typeof req.guestId !== 'number' || typeof req.instanceId !== 'string') throw new Error('bind needs guestId and instanceId');
      return registry.bind(req.guestId, req.instanceId, typeof req.appId === 'string' ? req.appId : undefined);
    }
    throw new Error('Unknown hudson.guests op');
  });
}

/**
 * Apply the guest policy to a window. `createHudsonWindow` calls this when
 * `guests` is set; the window must also have `webviewTag: true`.
 */
export function installGuests(win: BrowserWindow, bridge: HudsonBridge, options: HudsonGuestOptions = {}): HudsonGuestRegistry {
  const existing = registries.get(win.webContents);
  if (existing) return existing;
  const registry = new GuestRegistryImpl(win.webContents, bridge, options);
  registries.set(win.webContents, registry);
  registry.install();
  serveGuestChannel(bridge);
  return registry;
}

/** The guest registry of a window, if it has guests. */
export function guestRegistry(win: BrowserWindow): HudsonGuestRegistry | undefined {
  return registries.get(win.webContents);
}
