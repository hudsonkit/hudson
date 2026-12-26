// ---------------------------------------------------------------------------
// BrowserView: one web page in a tab, with a dev-ready browser toolbar.
//
// The page is a <webview> guest under @hudsonkit/electron's guest policy
// (HUD-016 §6) in a browser partition (installBrowser). The element never
// moves: TabArea keeps a tab's panel in place and hides it with display:none,
// so a guest isn't destroyed when tabs are reordered, split or docked.
//
// What it does for the app:
// - Address bar with port shorthand & omnibox suggestions, back/forward/reload
//   (Shift+click for hard reload)/stop, loading line, load errors.
// - DevTools toggle (button + ⌥⌘I), console error/warning pill + popover
//   (with Copy, DevTools, and optional Send to chat…), find in page (⌘F),
//   responsive viewport preset (desktop/tablet/mobile), zoom, open external.
// - Binds its guest to the tab, so links open as tabs of the same app, and
//   tells main when the tab is shown or hidden (the page's real visibility).
// - Crash recovery: remounts up to 3 times in 30 s (250 ms, 500 ms, 1 s),
//   then shows a Reload state. The tab stays open (HUD-016 §7).
// - Shows who drives the page (an agent holding its debugger) and lets the
//   person take it back. A driven tab stays awake.
// - Grab: pick an element, a region or the page, for `onGrab`.
//
// Outside Electron (a plain browser, WKWebView) there's no <webview>; it
// shows a message instead.
// ---------------------------------------------------------------------------
import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { usePlatform, useTab, type PlatformChannelBridge } from 'hudsonkit/context';
import {
  HUDSON_BROWSER_CHANNEL,
  HUDSON_ELECTRON_GLOBAL,
  HUDSON_GUESTS_CHANNEL,
  type HudsonBrowserDriver,
  type HudsonBrowserEvent,
  type HudsonElementPick,
  type HudsonGrabKind,
  type HudsonGrabResult,
  type HudsonGuestsEvent,
} from 'hudsonkit/bridge-protocol';
import { displayAddress, DUCKDUCKGO_SEARCH, normalizeAddress } from './address';
import { describeConsoleEntries, type BrowserConsoleEntry } from './describe';

export type BrowserGrab = NonNullable<HudsonGrabResult>;

export type BrowserViewportPreset = 'desktop' | 'tablet' | 'mobile';

/** Where BrowserView renders the active agent-driver notice and Take over button. */
export type BrowserDriverPlacement = 'toolbar' | 'header' | 'overlay' | 'none';

export interface BrowserDriverControls {
  driver: HudsonBrowserDriver;
  takeOver: () => void;
}

export interface BrowserSuggestion {
  url: string;
  title?: string;
  tag?: string;
}

export interface BrowserViewProps {
  /** The page to show. A new value navigates; the view reports its own navigations with `onNavigate`. */
  url: string;
  /** A browser partition, e.g. `persist:hudson-myapp-browser`. Electron reads it once, when the guest attaches. */
  partition: string;
  /** The tab app, so the page's links open as tabs of it (HUD-016 §6). */
  appId?: string;
  /** Free text in the address bar becomes this search. `null` turns search off. Default DuckDuckGo. */
  search?: ((query: string) => string) | null;
  /** Recent URLs, active local servers, or agent trace URLs for omnibox autocomplete. */
  suggestions?: readonly BrowserSuggestion[];
  onNavigate?: (url: string) => void;
  onTitle?: (title: string) => void;
  onFavicon?: (url: string | null) => void;
  /** Called when a page settles with a URL/title so the app can record history. */
  onVisit?: (entry: { url: string; title: string }) => void;
  /** Use the shared, lightweight element picker for the element button, even when onGrab is also set. */
  onElementPick?: (pick: HudsonElementPick) => void;
  /** Enable rich element, region and page grabs. onElementPick takes precedence for elements. */
  onGrab?: (grab: BrowserGrab) => void;
  /** Optional handler for sending captured console output to chat. */
  onSendConsole?: (entries: readonly BrowserConsoleEntry[], page: { url: string; title: string }) => void;
  /** App actions at the end of the toolbar. */
  actions?: ReactNode;
  /**
   * Where to render the active automation driver notice ("<driver> is using this page" + Take over).
   * - `toolbar` (default): compact pill inside the browser toolbar (falls back to `header` if `toolbar={false}`), never covering page chrome.
   * - `header`: thin docked strip between the toolbar and the webview, pushing the page down cleanly without overlap.
   * - `overlay`: floating bar positioned over the top of the webview.
   * - `none`: hidden (pair with `onDriverChange` to render the indicator in the host's tab bar or title bar).
   */
  driverPlacement?: BrowserDriverPlacement;
  /** Optional custom renderer for the active driver indicator (replaces built-in pill/bar markup). */
  renderDriver?: (controls: BrowserDriverControls) => ReactNode;
  /** Called whenever an automation driver attaches or detaches, with a stable `takeOver` action. */
  onDriverChange?: (driver: HudsonBrowserDriver | null, controls: { takeOver: () => void }) => void;
  /** Overlays above the page (an app's own banner). */
  children?: ReactNode;
  toolbar?: boolean;
  className?: string;
  style?: CSSProperties;
}

type WebviewElement = HTMLElement & {
  getWebContentsId(): number;
  getURL(): string;
  loadURL(url: string): Promise<void>;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  reloadIgnoringCache?(): void;
  stop(): void;
  focus(): void;
  openDevTools?(): void;
  closeDevTools?(): void;
  isDevToolsOpened?(): boolean;
  findInPage?(text: string, options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }): number;
  stopFindInPage?(action: 'clearSelection' | 'keepSelection' | 'activateSelection'): void;
  setZoomFactor?(factor: number): void;
  getZoomFactor?(): number;
};

type LoadError = { code: number; description: string; url: string };

const CRASH_WINDOW_MS = 30_000;
const CRASH_DELAYS = [250, 500, 1000];
const ERR_ABORTED = -3;
const SHELL_DIALOG = '[data-hudson-command-palette], [data-hudson-settings]';
const MAX_CONSOLE_ENTRIES = 60;
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const VIEWPORT_WIDTHS: Record<BrowserViewportPreset, number | null> = {
  desktop: null,
  tablet: 768,
  mobile: 390,
};
const VIEWPORT_ORDER: readonly BrowserViewportPreset[] = ['desktop', 'tablet', 'mobile'];

const color = (token: string, alpha?: number) => (alpha === undefined ? `oklch(var(--${token}))` : `oklch(var(--${token}) / ${alpha})`);

function isElectronWebviewAvailable(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return typeof (document.createElement('webview') as Partial<WebviewElement>).getWebContentsId === 'function';
  } catch {
    return false;
  }
}

function normalizeConsoleLevel(raw: unknown): BrowserConsoleEntry['level'] {
  if (raw === 3 || raw === 'error') return 'error';
  if (raw === 2 || raw === 'warning' || raw === 'warn') return 'warning';
  if (raw === 1 || raw === 'info') return 'info';
  return 'log';
}

function shortSource(sourceId: unknown): string | undefined {
  if (typeof sourceId !== 'string' || !sourceId.trim()) return undefined;
  try {
    const u = new URL(sourceId);
    return u.pathname.split('/').filter(Boolean).pop() || u.host;
  } catch {
    return sourceId.split('/').filter(Boolean).pop() || sourceId;
  }
}

function filterSuggestions(suggestions: readonly BrowserSuggestion[] | undefined, rawQuery: string, currentUrl: string): BrowserSuggestion[] {
  if (!suggestions?.length) return [];
  const terms = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  const matches: BrowserSuggestion[] = [];
  for (const item of suggestions) {
    if (!item.url || seen.has(item.url)) continue;
    if (!terms.length && item.url === currentUrl) continue;
    const hay = `${item.title ?? ''} ${item.url} ${item.tag ?? ''}`.toLowerCase();
    if (terms.length === 0 || terms.every((t) => hay.includes(t))) {
      seen.add(item.url);
      matches.push(item);
      if (matches.length >= 8) break;
    }
  }
  return matches;
}

/** Why browser tabs can't work in this window, in words a developer can act on. */
const NOT_GUEST_WINDOW = "This window can't show web pages: it was created without a guest policy. Pass `guests` to createHudsonWindow (HUD-016 §6).";
const NO_BRIDGE = 'There is no host bridge: give the app an Electron platform adapter (createElectronAdapter) in <PlatformProvider>.';
const NOT_INSTALLED = "The main process doesn't serve browser tabs: call installBrowser({ bridge }) before the window loads.";

type BrowserSupport = { state: 'web' } | { state: 'checking' } | { state: 'ready' } | { state: 'unavailable'; reason: string };

const reported = new Set<string>();

function isElectronPage(): boolean {
  return typeof window !== 'undefined' && HUDSON_ELECTRON_GLOBAL in window;
}

/**
 * Whether this window can show a browser tab. Outside Electron the answer is
 * a placeholder. Inside Electron, a missing `<webview>` tag, host bridge,
 * `installBrowser` or guest policy is a setup error: say which, loudly, rather
 * than show a page that never loads.
 */
function useBrowserSupport(channels: PlatformChannelBridge | undefined): BrowserSupport {
  const [webview] = useState(isElectronWebviewAvailable);
  const [support, setSupport] = useState<BrowserSupport>(() => {
    if (!webview) return isElectronPage() ? { state: 'unavailable', reason: NOT_GUEST_WINDOW } : { state: 'web' };
    return channels ? { state: 'checking' } : { state: 'unavailable', reason: NO_BRIDGE };
  });
  useEffect(() => {
    if (!webview || !channels) return;
    let live = true;
    const settle = (next: BrowserSupport) => {
      if (live) setSupport(next);
    };
    channels
      .has(HUDSON_BROWSER_CHANNEL)
      .then(async (served) => {
        if (!served) return settle({ state: 'unavailable', reason: NOT_INSTALLED });
        // Main answers only for a window it installed a guest policy in.
        await channels.channel(HUDSON_GUESTS_CHANNEL).request({ op: 'list' });
        settle({ state: 'ready' });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        settle({ state: 'unavailable', reason: `${NOT_GUEST_WINDOW} (${detail})` });
      });
    return () => {
      live = false;
    };
  }, [webview, channels]);
  useEffect(() => {
    if (support.state !== 'unavailable' || reported.has(support.reason)) return;
    reported.add(support.reason);
    console.error(`BrowserView: ${support.reason}`);
  }, [support]);
  return support;
}

export function BrowserView(props: BrowserViewProps) {
  const support = useBrowserSupport(usePlatform().channels);
  const { className, style } = props;
  // TabArea can restore before the guest policy check returns. Transfer focus
  // only if the placeholder still owns it when React removes that node.
  const pendingFocus = useRef(false);
  const checkingRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      pendingFocus.current = node.ownerDocument.activeElement === node;
    };
  }, []);
  if (support.state === 'ready') return <BrowserViewReady {...props} pendingFocus={pendingFocus} />;
  if (support.state === 'checking') {
    const target = props.toolbar === false ? {} : { ref: checkingRef, tabIndex: -1, 'data-hudson-restore-focus': '' };
    return <div {...target} className={className} style={{ ...fill, ...style }} />;
  }
  if (support.state === 'web') {
    return (
      <div className={className} style={{ ...fill, ...centered, ...style }}>
        <span style={{ color: color('muted-foreground'), fontSize: 12 }}>Web pages open in the desktop app.</span>
      </div>
    );
  }
  return (
    <div className={className} style={{ ...fill, ...centered, flexDirection: 'column', gap: 8, padding: 24, ...style }} role="alert">
      <div style={{ fontSize: 13, fontWeight: 600, color: color('foreground') }}>{"Browser tabs aren't set up in this window"}</div>
      <div style={{ fontSize: 11, color: color('muted-foreground'), maxWidth: 480, textAlign: 'center', overflowWrap: 'anywhere' }}>{support.reason}</div>
    </div>
  );
}

function BrowserViewReady(props: BrowserViewProps & { pendingFocus: RefObject<boolean> }) {
  const {
    pendingFocus,
    url,
    partition,
    appId,
    suggestions,
    onNavigate,
    onTitle,
    onFavicon,
    onVisit,
    onElementPick,
    onGrab,
    onSendConsole,
    actions,
    driverPlacement = 'toolbar',
    renderDriver,
    onDriverChange,
    children,
    toolbar = true,
    className,
    style,
  } = props;
  const search = props.search === undefined ? DUCKDUCKGO_SEARCH : props.search;
  const tab = useTab();
  const platform = usePlatform();
  const channels = platform.channels;
  const guests = useMemo(() => channels?.channel(HUDSON_GUESTS_CHANNEL), [channels]);
  const browser = useMemo(() => channels?.channel(HUDSON_BROWSER_CHANNEL), [channels]);

  const viewRef = useRef<WebviewElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    const input = inputRef.current;
    if (input && tab.active && tab.visible && input.ownerDocument.activeElement === input.ownerDocument.body) {
      input.focus({ preventScroll: true });
    }
  }, [pendingFocus, tab.active, tab.visible]);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [guestId, setGuestId] = useState<number | null>(null);
  const [generation, setGeneration] = useState(0);
  const [current, setCurrent] = useState(url);
  const [pageTitle, setPageTitle] = useState('');
  const [address, setAddress] = useState<string | null>(null);
  // The field normally discards an unsubmitted address on blur. A shell
  // dialog temporarily borrows focus, so keep a private, one-use edit here.
  const suspendedEdit = useRef<{
    value: string;
    start: number;
    end: number;
    direction: 'forward' | 'backward' | 'none';
  } | null>(null);
  useLayoutEffect(() => {
    if (address === null || !suspendedEdit.current) return;
    // React has put the draft back. Restore the caret before another key
    // can land in the field, even when the next animation frame is delayed.
    const edit = suspendedEdit.current;
    suspendedEdit.current = null;
    const input = inputRef.current;
    if (input && input.ownerDocument.activeElement === input && input.value === edit.value) {
      input.setSelectionRange(edit.start, edit.end, edit.direction);
    }
  }, [address]);
  const [selectedSuggestion, setSelectedSuggestion] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState({ back: false, forward: false });
  const [error, setError] = useState<LoadError | null>(null);
  const [crashed, setCrashed] = useState(false);
  const [driver, setDriver] = useState<HudsonBrowserDriver | null>(null);
  const [grabbing, setGrabbing] = useState<HudsonGrabKind | null>(null);
  const cancelActiveGrab = useRef<(() => void) | null>(null);
  const [devtoolsOpen, setDevtoolsOpen] = useState(false);
  const [pipOpen, setPipOpen] = useState(false);
  const [viewportPreset, setViewportPreset] = useState<BrowserViewportPreset>('desktop');
  const [zoom, setZoom] = useState(1);
  const [consoleEntries, setConsoleEntries] = useState<BrowserConsoleEntry[]>([]);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [consoleCopied, setConsoleCopied] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatches, setFindMatches] = useState<{ active: number; total: number }>({ active: 0, total: 0 });

  const crashes = useRef<number[]>([]);
  // The URL the guest is on, so a remount and a parent's echo of onNavigate don't reload it.
  const shown = useRef(url);
  const latest = useRef({ onNavigate, onTitle, onFavicon, onVisit, onDriverChange });
  latest.current = { onNavigate, onTitle, onFavicon, onVisit, onDriverChange };

  const visibleSuggestions = useMemo(
    () => (address === null ? [] : filterSuggestions(suggestions, address, current)),
    [address, current, suggestions],
  );

  // A new `url` from the app navigates, unless it's where the guest already is.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || url === shown.current) return;
    shown.current = url;
    setCurrent(url);
    setError(null);
    void view.loadURL(url).catch(() => {});
  }, [url]);

  // Bind during commit on every remount. A fast guest can emit dom-ready before passive effects run.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const sync = () => setHistory({ back: view.canGoBack(), forward: view.canGoForward() });
    const navigated = (event: Event & { url?: string; isMainFrame?: boolean }, resetConsole: boolean) => {
      if (event.isMainFrame === false || !event.url) return;
      shown.current = event.url;
      setCurrent(event.url);
      setError(null);
      if (resetConsole) {
        setConsoleEntries([]);
        setConsoleOpen(false);
      }
      sync();
      latest.current.onNavigate?.(event.url);
      latest.current.onVisit?.({ url: event.url, title: '' });
    };
    const handlers: Array<[string, (event: never) => void]> = [
      [
        'dom-ready',
        () => {
          try {
            const id = view.getWebContentsId();
            setGuestId(id);
            void guests?.request({ op: 'bind', guestId: id, instanceId: tab.instanceId, appId }).catch(() => {});
          } catch {}
          sync();
        },
      ],
      ['did-start-loading', () => setLoading(true)],
      ['did-stop-loading', () => (setLoading(false), sync())],
      ['did-navigate', ((e: Event & { url?: string; isMainFrame?: boolean }) => navigated(e, true)) as never],
      ['did-navigate-in-page', ((e: Event & { url?: string; isMainFrame?: boolean }) => navigated(e, false)) as never],
      [
        'page-title-updated',
        ((event: Event & { title?: string }) => {
          const nextTitle = event.title ?? '';
          setPageTitle(nextTitle);
          latest.current.onTitle?.(nextTitle);
          if (nextTitle.trim()) latest.current.onVisit?.({ url: shown.current, title: nextTitle.trim() });
        }) as never,
      ],
      ['page-favicon-updated', ((event: Event & { favicons?: string[] }) => latest.current.onFavicon?.(event.favicons?.[0] ?? null)) as never],
      ['devtools-opened', () => setDevtoolsOpen(true)],
      ['devtools-closed', () => setDevtoolsOpen(false)],
      [
        'console-message',
        ((event: Event & { level?: unknown; message?: string; line?: number; lineNumber?: number; sourceId?: string }) => {
          const level = normalizeConsoleLevel(event.level);
          if (level !== 'error' && level !== 'warning') return;
          const message = String(event.message ?? '').trim();
          if (!message) return;
          const entry: BrowserConsoleEntry = {
            level,
            message: message.slice(0, 800),
            source: shortSource(event.sourceId),
            line: typeof event.line === 'number' ? event.line : typeof event.lineNumber === 'number' ? event.lineNumber : undefined,
            at: Date.now(),
          };
          setConsoleEntries((prev) => [...prev.slice(-(MAX_CONSOLE_ENTRIES - 1)), entry]);
        }) as never,
      ],
      [
        'found-in-page',
        ((event: Event & { result?: { activeMatchOrdinal?: number; matches?: number } }) => {
          const r = event.result;
          if (!r) return;
          setFindMatches({ active: r.activeMatchOrdinal ?? 0, total: r.matches ?? 0 });
        }) as never,
      ],
      [
        'did-fail-load',
        ((event: Event & { errorCode: number; errorDescription: string; validatedURL: string; isMainFrame: boolean }) => {
          if (!event.isMainFrame || event.errorCode === ERR_ABORTED) return;
          setError({ code: event.errorCode, description: event.errorDescription, url: event.validatedURL });
          setLoading(false);
        }) as never,
      ],
      [
        'render-process-gone',
        () => {
          const now = Date.now();
          crashes.current = crashes.current.filter((at) => now - at < CRASH_WINDOW_MS);
          crashes.current.push(now);
          setGuestId(null);
          setDevtoolsOpen(false);
          setLoading(false);
          const attempt = crashes.current.length;
          if (attempt > CRASH_DELAYS.length) {
            setCrashed(true);
            return;
          }
          // Remount by key, not by touching the dead guest's element (HUD-016 §7).
          window.setTimeout(() => setGeneration((g) => g + 1), CRASH_DELAYS[attempt - 1]);
        },
      ],
    ];
    for (const [name, handler] of handlers) view.addEventListener(name, handler as EventListener);
    return () => {
      for (const [name, handler] of handlers) view.removeEventListener(name, handler as EventListener);
    };
  }, [appId, generation, guests, tab.instanceId]);

  // The page's real visibility (HUD-016 §6).
  useEffect(() => {
    if (guestId === null) return;
    void guests?.request({ op: 'visibility', guestId, visible: tab.visible }).catch(() => {});
  }, [guestId, guests, tab.visible]);

  // Sync guest DevTools state reported by main (handles right-click Inspect Element too).
  useEffect(() => {
    if (guestId === null || !guests) return;
    return guests.subscribe((body) => {
      const event = body as HudsonGuestsEvent;
      if (event?.type === 'state' && event.guest.guestId === guestId) {
        setDevtoolsOpen(Boolean(event.guest.devtools));
      }
    });
  }, [guestId, guests]);

  // Who drives the page, and keep the tab awake while someone does.
  useEffect(() => {
    if (guestId === null || !browser) return;
    let live = true;
    const stop = browser.subscribe((body) => {
      const event = body as HudsonBrowserEvent;
      if (event?.type === 'driver' && event.guestId === guestId) setDriver(event.driver);
      if (event?.type === 'pip' && event.guestId === guestId) setPipOpen(Boolean(event.open));
    });
    void browser
      .request({ op: 'drivers' })
      .then((list) => {
        if (!live) return;
        const mine = (list as Array<{ guestId: number; driver: HudsonBrowserDriver }>).find((d) => d.guestId === guestId);
        setDriver(mine?.driver ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
      stop();
    };
  }, [browser, guestId]);

  const { holdAwake } = tab;
  useEffect(() => (driver ? holdAwake(`driven by ${driver.name}`) : undefined), [driver, holdAwake]);

  const navigate = useCallback(
    (next: string) => {
      const view = viewRef.current;
      setAddress(null);
      setSelectedSuggestion(-1);
      setError(null);
      setCrashed(false);
      shown.current = next;
      setCurrent(next);
      if (crashed || !view) {
        crashes.current = [];
        setGeneration((g) => g + 1);
      } else void view.loadURL(next).catch(() => {});
      latest.current.onNavigate?.(next);
    },
    [crashed],
  );

  const toggleDevTools = useCallback(() => {
    if (guestId !== null && browser) {
      void browser
        .request({ op: 'devtools.toggle', guestId })
        .then((open) => {
          if (typeof open === 'boolean') setDevtoolsOpen(open);
        })
        .catch(() => {});
      return;
    }
    const view = viewRef.current;
    if (!view) return;
    if (view.isDevToolsOpened?.()) view.closeDevTools?.();
    else view.openDevTools?.();
  }, [browser, guestId]);

  const applyZoom = useCallback((nextFactor: number) => {
    const clamped = Math.max(0.5, Math.min(2, Number(nextFactor.toFixed(2))));
    try {
      viewRef.current?.setZoomFactor?.(clamped);
    } catch {}
    setZoom(clamped);
  }, []);

  const stepZoom = useCallback(
    (delta: 1 | -1) => {
      const currentIdx = ZOOM_STEPS.findIndex((s) => s >= zoom - 0.01);
      const base = currentIdx === -1 ? ZOOM_STEPS.indexOf(1) : currentIdx;
      const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, base + delta))] ?? 1;
      applyZoom(next);
    },
    [applyZoom, zoom],
  );

  const focusAddress = useCallback(() => {
    setAddress(current);
    setSelectedSuggestion(-1);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [current]);

  const openFind = useCallback(() => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindMatches({ active: 0, total: 0 });
    try {
      viewRef.current?.stopFindInPage?.('clearSelection');
    } catch {}
  }, []);

  const runFind = useCallback((text: string, forward = true, findNext = false) => {
    const view = viewRef.current;
    if (!view?.findInPage) return;
    if (!text) {
      setFindMatches({ active: 0, total: 0 });
      view.stopFindInPage?.('clearSelection');
      return;
    }
    try {
      view.findInPage(text, { forward, findNext });
    } catch {}
  }, []);

  const reload = useCallback(
    (hard = false) => {
      if (crashed || error) navigate(current);
      else if (loading) viewRef.current?.stop();
      else if (hard && viewRef.current?.reloadIgnoringCache) viewRef.current.reloadIgnoringCache();
      else viewRef.current?.reload();
    },
    [crashed, current, error, loading, navigate],
  );

  // The host sends each accelerator to the whole window, even while a
  // <webview> has focus. Only the focused split can act on browser commands.
  useEffect(() => {
    if (!tab.active || !tab.visible || !platform.commands) return;
    return platform.commands.subscribe((command) => {
      if (!command.startsWith('browser.') || document.querySelector(SHELL_DIALOG)) return;
      switch (command) {
        case 'browser.devtools':
          toggleDevTools();
          break;
        case 'browser.address':
          focusAddress();
          break;
        case 'browser.find':
          openFind();
          break;
        case 'browser.reload':
          reload(false);
          break;
        case 'browser.hardReload':
          reload(true);
          break;
        case 'browser.zoomIn':
          stepZoom(1);
          break;
        case 'browser.zoomOut':
          stepZoom(-1);
          break;
        case 'browser.zoomReset':
          applyZoom(1);
          break;
      }
    });
  }, [applyZoom, focusAddress, openFind, platform.commands, reload, stepZoom, tab.active, tab.visible, toggleDevTools]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (selectedSuggestion >= 0 && visibleSuggestions[selectedSuggestion]) {
      navigate(visibleSuggestions[selectedSuggestion].url);
      inputRef.current?.blur();
      return;
    }
    const next = normalizeAddress(address ?? '', search);
    if (next) {
      navigate(next);
      inputRef.current?.blur();
    }
  };

  const onAddressKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      setAddress(null);
      setSelectedSuggestion(-1);
      inputRef.current?.blur();
      return;
    }
    if (event.key === 'ArrowDown' && visibleSuggestions.length > 0) {
      event.preventDefault();
      setSelectedSuggestion((i) => (i + 1) % visibleSuggestions.length);
      return;
    }
    if (event.key === 'ArrowUp' && visibleSuggestions.length > 0) {
      event.preventDefault();
      setSelectedSuggestion((i) => (i <= 0 ? visibleSuggestions.length - 1 : i - 1));
    }
  };

  const onReloadClick = (event: MouseEvent<HTMLButtonElement>) => {
    reload(event.shiftKey);
  };

  // Switching tabs hides the guest without unmounting it.
  useEffect(() => () => cancelActiveGrab.current?.(), [browser, guestId, tab.visible]);

  const grab = async (kind: HudsonGrabKind) => {
    if (guestId === null || !browser) return;
    if (cancelActiveGrab.current) {
      cancelActiveGrab.current();
      return;
    }
    const cancel = () => {
      cancelActiveGrab.current = null;
      setGrabbing(null);
      void browser.request({ op: 'grab.cancel', guestId }).catch(() => {});
    };
    cancelActiveGrab.current = cancel;
    setGrabbing(kind);
    try {
      if (kind === 'element' && onElementPick) {
        const pick = (await browser.request({ op: 'element.pick', guestId })) as HudsonElementPick | null;
        if (pick && cancelActiveGrab.current === cancel) onElementPick(pick);
      } else if (onGrab) {
        const result = (await browser.request({ op: 'grab', guestId, kind })) as HudsonGrabResult;
        if (result && cancelActiveGrab.current === cancel) onGrab(result);
      }
    } catch {
      // The page went away or refused; nothing was picked.
    } finally {
      if (cancelActiveGrab.current === cancel) {
        cancelActiveGrab.current = null;
        setGrabbing(null);
      }
    }
  };

  const takeOver = useCallback(() => {
    if (guestId !== null) void browser?.request({ op: 'takeover', guestId }).catch(() => {});
  }, [browser, guestId]);

  useEffect(() => {
    latest.current.onDriverChange?.(driver, { takeOver });
  }, [driver, takeOver]);

  const togglePip = () => {
    if (guestId === null || !browser) return;
    void browser
      .request({ op: 'pip.toggle', guestId })
      .then((open) => {
        if (typeof open === 'boolean') setPipOpen(open);
      })
      .catch(() => {});
  };

  const openExternal = () => {
    if (browser) {
      void browser.request({ op: 'openExternal', url: current }).catch(() => {});
    } else if (typeof window !== 'undefined') {
      window.open(current, '_blank', 'noopener,noreferrer');
    }
  };

  const cycleViewport = () => {
    const nextIndex = (VIEWPORT_ORDER.indexOf(viewportPreset) + 1) % VIEWPORT_ORDER.length;
    setViewportPreset(VIEWPORT_ORDER[nextIndex] ?? 'desktop');
  };

  const errorCount = consoleEntries.filter((e) => e.level === 'error').length;
  const warningCount = consoleEntries.filter((e) => e.level === 'warning').length;
  const viewportWidth = VIEWPORT_WIDTHS[viewportPreset];

  const copyConsole = () => {
    const text = describeConsoleEntries({ url: current, title: pageTitle }, consoleEntries);
    void navigator.clipboard?.writeText(text).then(() => {
      setConsoleCopied(true);
      window.setTimeout(() => setConsoleCopied(false), 1200);
    });
  };

  const sendConsole = () => {
    if (!onSendConsole || consoleEntries.length === 0) return;
    onSendConsole(consoleEntries, { url: current, title: pageTitle });
    setConsoleOpen(false);
  };

  const effectiveDriverPlacement: BrowserDriverPlacement =
    driverPlacement === 'toolbar' && !toolbar ? 'header' : driverPlacement;

  const renderDriverContent = (placement: Exclude<BrowserDriverPlacement, 'none'>): ReactNode => {
    if (!driver) return null;
    if (renderDriver) return renderDriver({ driver, takeOver });
    if (placement === 'toolbar') {
      return (
        <div role="status" data-hudson-driver="toolbar" style={driverToolbarPill} title={`${driver.name} is using this page`}>
          <span style={{ width: 6, height: 6, borderRadius: 3, background: color('primary'), flex: '0 0 auto' }} />
          <span style={driverToolbarName}>{driver.name}</span>
          <button type="button" onClick={takeOver} style={driverToolbarButton}>
            Take over
          </button>
        </div>
      );
    }
    return (
      <div role="status" data-hudson-driver={placement} style={placement === 'header' ? driverHeaderBar : driverBar}>
        <span style={{ width: 6, height: 6, borderRadius: 3, background: color('primary'), flex: '0 0 auto' }} />
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {driver.name} is using this page
        </span>
        <button type="button" onClick={takeOver} style={textButton}>
          Take over
        </button>
      </div>
    );
  };

  return (
    <div
      className={className}
      style={{ ...fill, display: 'flex', flexDirection: 'column', background: color('background'), ...style }}
      data-hudson-browser=""
    >
      {toolbar ? (
        <div style={{ position: 'relative', flex: '0 0 auto' }}>
          <form onSubmit={submit} style={bar}>
            <ToolButton label="Back" disabled={!history.back} onClick={() => viewRef.current?.goBack()}>
              <path d="M10 3 5 8l5 5" />
            </ToolButton>
            <ToolButton label="Forward" disabled={!history.forward} onClick={() => viewRef.current?.goForward()}>
              <path d="m6 3 5 5-5 5" />
            </ToolButton>
            <ToolButton label={loading ? 'Stop' : 'Reload (Shift-click for hard reload)'} onClick={onReloadClick}>
              {loading ? <path d="m4 4 8 8M12 4l-8 8" /> : <path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5V5h-2.5" />}
            </ToolButton>
            <input
              ref={inputRef}
              data-hudson-restore-focus=""
              aria-label="Address"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              value={address ?? displayAddress(current)}
              onFocus={(e) => {
                const input = e.currentTarget;
                setSelectedSuggestion(-1);
                if (input.hasAttribute('data-hudson-returning-focus') && suspendedEdit.current) {
                  setAddress(suspendedEdit.current.value);
                  return;
                }
                suspendedEdit.current = null;
                setAddress(current);
                requestAnimationFrame(() => {
                  if (input.ownerDocument.activeElement === input && input.value === current) input.select();
                });
              }}
              onBlur={(e) => {
                const input = e.currentTarget;
                suspendedEdit.current = e.relatedTarget instanceof Element && e.relatedTarget.closest(SHELL_DIALOG)
                  ? {
                      value: input.value,
                      start: input.selectionStart ?? 0,
                      end: input.selectionEnd ?? 0,
                      direction: input.selectionDirection ?? 'none',
                    }
                  : null;
                setAddress(null);
                setSelectedSuggestion(-1);
              }}
              onChange={(e) => {
                setAddress(e.target.value);
                setSelectedSuggestion(-1);
              }}
              onKeyDown={onAddressKey}
              style={addressInput}
            />
            {zoom !== 1 ? (
              <button
                type="button"
                title="Reset zoom (⌘0)"
                onClick={() => applyZoom(1)}
                style={pillButton}
              >
                {Math.round(zoom * 100)}%
              </button>
            ) : null}
            {consoleEntries.length > 0 ? (
              <button
                type="button"
                title={errorCount > 0 ? `${errorCount} console error${errorCount === 1 ? '' : 's'}` : `${warningCount} console warning${warningCount === 1 ? '' : 's'}`}
                aria-pressed={consoleOpen || undefined}
                onClick={() => setConsoleOpen((open) => !open)}
                style={{
                  ...pillButton,
                  color: errorCount > 0 ? color('destructive') : color('foreground'),
                  borderColor: errorCount > 0 ? color('destructive', 0.35) : color('border'),
                  background: consoleOpen ? color('muted') : errorCount > 0 ? color('destructive', 0.1) : color('muted', 0.5),
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    background: errorCount > 0 ? color('destructive') : color('primary'),
                  }}
                />
                {errorCount > 0 ? errorCount : warningCount}
              </button>
            ) : null}
            {onElementPick || onGrab ? (
              <ToolButton label={grabbing === 'element' ? 'Cancel pick' : 'Pick an element'} active={grabbing === 'element'} disabled={guestId === null} onClick={() => void grab('element')}>
                <path d="M3 3l4.5 10 1.5-4 4-1.5z" />
              </ToolButton>
            ) : null}
            {onGrab ? (
              <>
                <ToolButton label={grabbing === 'region' ? 'Cancel area' : 'Capture an area'} active={grabbing === 'region'} disabled={guestId === null} onClick={() => void grab('region')}>
                  <path d="M2.5 5V2.5H5M11 2.5h2.5V5M13.5 11v2.5H11M5 13.5H2.5V11" />
                </ToolButton>
                <ToolButton label="Capture the page" disabled={guestId === null || !!grabbing} onClick={() => void grab('page')}>
                  <path d="M2.5 4.5h2l1-1.5h5l1 1.5h2v8h-11z" />
                  <circle cx="8" cy="8.5" r="2.25" />
                </ToolButton>
              </>
            ) : null}
            <ToolButton
              label={`Viewport: ${viewportPreset}${viewportWidth ? ` (${viewportWidth}px)` : ' (full)'}`}
              active={viewportPreset !== 'desktop'}
              onClick={cycleViewport}
            >
              {viewportPreset === 'mobile' ? (
                <>
                  <rect x="4.5" y="2" width="7" height="12" rx="1.2" />
                  <path d="M7 12h2" />
                </>
              ) : viewportPreset === 'tablet' ? (
                <>
                  <rect x="3" y="2.5" width="10" height="11" rx="1.2" />
                  <path d="M7 11.5h2" />
                </>
              ) : (
                <>
                  <rect x="2" y="3" width="12" height="8.5" rx="1.2" />
                  <path d="M5.5 13.5h5M8 11.5v2" />
                </>
              )}
            </ToolButton>
            <ToolButton label={pipOpen ? 'Close Picture-in-Picture' : 'Picture-in-Picture preview'} active={pipOpen} disabled={guestId === null} onClick={togglePip}>
              <rect x="2" y="3" width="12" height="10" rx="1.3" />
              <rect x="7.5" y="7" width="5" height="4" rx="0.7" fill="currentColor" stroke="none" />
            </ToolButton>
            <ToolButton label={devtoolsOpen ? 'Close DevTools (⌥⌘I)' : 'Open DevTools (⌥⌘I)'} active={devtoolsOpen} disabled={guestId === null} onClick={toggleDevTools}>
              <path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M9 3.5l-2 9" />
            </ToolButton>
            <ToolButton label="Open in default browser" onClick={openExternal}>
              <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9v3.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H7" />
            </ToolButton>
            {driver && effectiveDriverPlacement === 'toolbar' ? renderDriverContent('toolbar') : null}
            {actions}
          </form>
          {visibleSuggestions.length > 0 ? (
            <div role="listbox" aria-label="Suggestions" style={suggestionBox}>
              {visibleSuggestions.map((item, idx) => (
                <button
                  key={item.url}
                  type="button"
                  role="option"
                  aria-selected={idx === selectedSuggestion}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    navigate(item.url);
                    inputRef.current?.blur();
                  }}
                  style={{
                    ...suggestionRow,
                    background: idx === selectedSuggestion ? color('muted') : 'transparent',
                  }}
                >
                  <span style={suggestionTitle}>{item.title?.trim() || displayAddress(item.url)}</span>
                  <span style={suggestionUrl}>{displayAddress(item.url)}</span>
                  {item.tag ? <span style={suggestionTag}>{item.tag}</span> : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {driver && effectiveDriverPlacement === 'header' ? renderDriverContent('header') : null}
      <div
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          display: 'flex',
          justifyContent: 'center',
          background: viewportWidth ? color('muted', 0.35) : color('background'),
        }}
      >
        {loading ? <div style={loadingLine} aria-hidden /> : null}
        <div
          style={{
            position: 'relative',
            flex: viewportWidth ? '0 0 auto' : 1,
            width: viewportWidth ? `min(100%, ${viewportWidth}px)` : '100%',
            height: '100%',
            minWidth: 0,
            minHeight: 0,
            borderLeft: viewportWidth ? `1px solid ${color('border')}` : undefined,
            borderRight: viewportWidth ? `1px solid ${color('border')}` : undefined,
            background: 'white',
          }}
        >
          {crashed ? null : (
            // <webview> isn't in React's JSX types. partition must be set before
            // the element attaches, which is when Electron reads it.
            createElement('webview', {
              key: generation,
              ref: viewRef,
              partition,
              src: shown.current,
              allowpopups: 'true',
              // Switching to a loaded page resumes it. Startup restore and
              // guests that cannot take input yet retain the address target.
              'data-hudson-command-focus': guestId !== null && !error && !loading ? '' : undefined,
              style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'flex', background: 'white' },
            })
          )}
        </div>
        {crashed ? (
          <Notice title="This page crashed" detail={displayAddress(current)} action="Reload" onAction={() => navigate(current)} />
        ) : error ? (
          <Notice title="This page didn't load" detail={`${error.description || 'Error'} (${error.code}) · ${displayAddress(error.url || current)}`} action="Try again" onAction={() => navigate(error.url || current)} />
        ) : null}
        {driver && effectiveDriverPlacement === 'overlay' ? renderDriverContent('overlay') : null}
        {findOpen ? (
          <div role="search" aria-label="Find in page" style={findBar}>
            <input
              ref={findInputRef}
              value={findQuery}
              placeholder="Find in page"
              aria-label="Find in page"
              onChange={(e) => {
                const next = e.target.value;
                setFindQuery(next);
                runFind(next, true, false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  closeFind();
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  runFind(findQuery, !e.shiftKey, true);
                }
              }}
              style={findInput}
            />
            {findQuery ? (
              <span style={{ fontSize: 11, color: color('muted-foreground'), fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                {findMatches.total > 0 ? `${findMatches.active}/${findMatches.total}` : '0/0'}
              </span>
            ) : null}
            <ToolButton label="Previous match" disabled={!findQuery} onClick={() => runFind(findQuery, false, true)}>
              <path d="m4 10 4-4 4 4" />
            </ToolButton>
            <ToolButton label="Next match" disabled={!findQuery} onClick={() => runFind(findQuery, true, true)}>
              <path d="m4 6 4 4 4-4" />
            </ToolButton>
            <ToolButton label="Close find" onClick={closeFind}>
              <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
            </ToolButton>
          </div>
        ) : null}
        {consoleOpen && consoleEntries.length > 0 ? (
          <div role="dialog" aria-label="Page console messages" style={consoleCard}>
            <div style={consoleHeader}>
              <span style={{ fontWeight: 600, fontSize: 12, color: color('foreground') }}>
                Console ({errorCount} error{errorCount === 1 ? '' : 's'}
                {warningCount > 0 ? `, ${warningCount} warning${warningCount === 1 ? '' : 's'}` : ''})
              </span>
              <div style={{ display: 'flex', gap: 4 }}>
                {onSendConsole ? (
                  <button type="button" onClick={sendConsole} style={primaryTextButton}>
                    Send to chat…
                  </button>
                ) : null}
                <button type="button" onClick={copyConsole} style={textButton}>
                  {consoleCopied ? 'Copied' : 'Copy'}
                </button>
                <button type="button" onClick={toggleDevTools} style={textButton}>
                  DevTools
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConsoleEntries([]);
                    setConsoleOpen(false);
                  }}
                  style={textButton}
                >
                  Clear
                </button>
                <button type="button" onClick={() => setConsoleOpen(false)} style={textButton}>
                  Dismiss
                </button>
              </div>
            </div>
            <div style={consoleList}>
              {consoleEntries
                .slice(-20)
                .reverse()
                .map((entry, idx) => (
                  <div key={`${entry.at}-${idx}`} style={consoleRow}>
                    <span
                      style={{
                        flex: '0 0 auto',
                        fontSize: 10,
                        fontWeight: 600,
                        textTransform: 'uppercase',
                        color: entry.level === 'error' ? color('destructive') : color('muted-foreground'),
                        width: 44,
                      }}
                    >
                      {entry.level === 'warning' ? 'warn' : entry.level}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word', fontFamily: 'ui-monospace, SFMono-Regular, monospace', fontSize: 11 }}>
                      {entry.message}
                    </span>
                    {entry.source ? (
                      <span style={{ flex: '0 0 auto', fontSize: 10, color: color('muted-foreground'), fontFamily: 'ui-monospace, SFMono-Regular, monospace' }}>
                        {entry.source}
                        {entry.line ? `:${entry.line}` : ''}
                      </span>
                    ) : null}
                  </div>
                ))}
            </div>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}

function ToolButton(props: { label: string; disabled?: boolean; active?: boolean; onClick: (event: MouseEvent<HTMLButtonElement>) => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.label}
      disabled={props.disabled}
      aria-pressed={props.active || undefined}
      onClick={props.onClick}
      style={{
        ...iconButton,
        opacity: props.disabled ? 0.35 : 1,
        background: props.active ? color('primary', 0.18) : 'transparent',
        color: props.active ? color('primary') : color('muted-foreground'),
      }}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {props.children}
      </svg>
    </button>
  );
}

function Notice(props: { title: string; detail: string; action: string; onAction: () => void }) {
  return (
    <div style={{ ...fill, ...centered, position: 'absolute', inset: 0, flexDirection: 'column', gap: 8, background: color('background') }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: color('foreground') }}>{props.title}</div>
      <div style={{ fontSize: 11, color: color('muted-foreground'), maxWidth: 420, textAlign: 'center', overflowWrap: 'anywhere' }}>{props.detail}</div>
      <button type="button" onClick={props.onAction} style={{ ...textButton, marginTop: 4, border: `1px solid ${color('border')}` }}>
        {props.action}
      </button>
    </div>
  );
}

const fill: CSSProperties = { width: '100%', height: '100%', minWidth: 0, minHeight: 0 };
const centered: CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'center' };
const bar: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 2,
  height: 36,
  flex: '0 0 auto',
  padding: '0 6px',
  borderBottom: `1px solid ${color('border')}`,
  background: color('background'),
};
const iconButton: CSSProperties = {
  ...centered,
  width: 26,
  height: 26,
  flex: '0 0 auto',
  border: 0,
  borderRadius: 6,
  cursor: 'default',
};
const pillButton: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  height: 22,
  padding: '0 7px',
  margin: '0 2px',
  border: `1px solid ${color('border')}`,
  borderRadius: 999,
  background: color('muted', 0.5),
  color: color('foreground'),
  font: '500 11px/1 ui-sans-serif, system-ui, -apple-system, sans-serif',
  fontVariantNumeric: 'tabular-nums',
  cursor: 'default',
};
const addressInput: CSSProperties = {
  flex: 1,
  minWidth: 0,
  height: 26,
  margin: '0 4px',
  padding: '0 10px',
  border: `1px solid ${color('border')}`,
  borderRadius: 7,
  outline: 'none',
  background: color('muted', 0.5),
  color: color('foreground'),
  font: '12px/26px ui-sans-serif, system-ui, -apple-system, sans-serif',
};
const textButton: CSSProperties = {
  border: 0,
  borderRadius: 6,
  padding: '3px 10px',
  background: color('muted'),
  color: color('foreground'),
  font: '500 11px/18px ui-sans-serif, system-ui, -apple-system, sans-serif',
  cursor: 'default',
};
const primaryTextButton: CSSProperties = {
  ...textButton,
  background: color('primary'),
  color: color('primary-foreground'),
};
const suggestionBox: CSSProperties = {
  position: 'absolute',
  left: 88,
  right: 88,
  top: 35,
  zIndex: 20,
  display: 'flex',
  flexDirection: 'column',
  padding: 4,
  borderRadius: 8,
  border: `1px solid ${color('border')}`,
  background: color('card'),
  boxShadow: '0 8px 24px rgb(0 0 0 / 0.24)',
};
const suggestionRow: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  height: 28,
  padding: '0 8px',
  border: 0,
  borderRadius: 6,
  textAlign: 'left',
  cursor: 'default',
  color: color('foreground'),
  font: '12px/1 ui-sans-serif, system-ui, -apple-system, sans-serif',
};
const suggestionTitle: CSSProperties = {
  flex: '0 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontWeight: 500,
};
const suggestionUrl: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 11,
  color: color('muted-foreground'),
};
const suggestionTag: CSSProperties = {
  flex: '0 0 auto',
  fontSize: 10,
  color: color('muted-foreground'),
  fontFamily: 'ui-monospace, SFMono-Regular, monospace',
};
const driverHeaderBar: CSSProperties = {
  flex: '0 0 auto',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  height: 28,
  padding: '0 8px 0 10px',
  borderBottom: `1px solid ${color('border')}`,
  background: color('muted', 0.45),
  color: color('foreground'),
  font: '11px/18px ui-sans-serif, system-ui, -apple-system, sans-serif',
};
const driverToolbarPill: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  flex: '0 0 auto',
  height: 24,
  padding: '0 4px 0 8px',
  margin: '0 2px',
  borderRadius: 999,
  border: `1px solid ${color('border')}`,
  background: color('muted', 0.55),
  color: color('foreground'),
  font: '500 11px/1 ui-sans-serif, system-ui, -apple-system, sans-serif',
};
const driverToolbarName: CSSProperties = {
  maxWidth: 110,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};
const driverToolbarButton: CSSProperties = {
  border: 0,
  borderRadius: 999,
  height: 18,
  padding: '0 7px',
  background: color('card'),
  color: color('foreground'),
  font: '500 10px/18px ui-sans-serif, system-ui, -apple-system, sans-serif',
  cursor: 'default',
};
const driverBar: CSSProperties = {
  position: 'absolute',
  left: 8,
  right: 8,
  top: 8,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '5px 6px 5px 10px',
  borderRadius: 8,
  border: `1px solid ${color('border')}`,
  background: color('card', 0.94),
  color: color('foreground'),
  font: '12px/18px ui-sans-serif, system-ui, -apple-system, sans-serif',
  boxShadow: '0 4px 16px rgb(0 0 0 / 0.18)',
};
const findBar: CSSProperties = {
  position: 'absolute',
  right: 10,
  top: 10,
  zIndex: 15,
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  padding: '4px 6px',
  borderRadius: 8,
  border: `1px solid ${color('border')}`,
  background: color('card', 0.96),
  boxShadow: '0 6px 20px rgb(0 0 0 / 0.22)',
};
const findInput: CSSProperties = {
  width: 170,
  height: 24,
  padding: '0 8px',
  border: `1px solid ${color('border')}`,
  borderRadius: 6,
  outline: 'none',
  background: color('muted', 0.5),
  color: color('foreground'),
  font: '12px/24px ui-sans-serif, system-ui, -apple-system, sans-serif',
};
const consoleCard: CSSProperties = {
  position: 'absolute',
  left: 10,
  right: 10,
  bottom: 10,
  zIndex: 16,
  display: 'flex',
  flexDirection: 'column',
  maxHeight: '46%',
  borderRadius: 10,
  border: `1px solid ${color('border')}`,
  background: color('card', 0.97),
  color: color('foreground'),
  boxShadow: '0 10px 30px rgb(0 0 0 / 0.28)',
  overflow: 'hidden',
};
const consoleHeader: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '6px 10px',
  borderBottom: `1px solid ${color('border')}`,
};
const consoleList: CSSProperties = {
  overflowY: 'auto',
  padding: '4px 10px',
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
};
const consoleRow: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 8,
  padding: '3px 0',
  borderBottom: `1px solid ${color('border', 0.5)}`,
};
const loadingLine: CSSProperties = {
  position: 'absolute',
  left: 0,
  top: 0,
  height: 2,
  width: '100%',
  zIndex: 1,
  background: `linear-gradient(90deg, transparent, ${color('primary')}, transparent)`,
  backgroundSize: '40% 100%',
  backgroundRepeat: 'no-repeat',
  animation: 'hudson-browser-loading 1.1s ease-in-out infinite',
};

// The loading line's keyframes, once per document.
if (typeof document !== 'undefined' && !document.getElementById('hudson-browser-keyframes')) {
  const style = document.createElement('style');
  style.id = 'hudson-browser-keyframes';
  style.textContent = '@keyframes hudson-browser-loading{from{background-position:-40% 0}to{background-position:140% 0}}';
  document.head.appendChild(style);
}
