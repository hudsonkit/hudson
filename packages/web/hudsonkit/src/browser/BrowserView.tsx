// ---------------------------------------------------------------------------
// BrowserView: one web page in a tab, with a browser's toolbar.
//
// The page is a <webview> guest under @hudsonkit/electron's guest policy
// (HUD-016 §6) in a browser partition (installBrowser). The element never
// moves: TabArea keeps a tab's panel in place and hides it with display:none,
// so a guest isn't destroyed when tabs are reordered, split or docked.
//
// What it does for the app:
// - Address bar, back/forward/reload/stop, a loading line, load errors.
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
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { usePlatform } from '../platform/PlatformContext';
import {
  HUDSON_BROWSER_CHANNEL,
  HUDSON_GUESTS_CHANNEL,
  type HudsonBrowserDriver,
  type HudsonBrowserEvent,
  type HudsonGrabKind,
  type HudsonGrabResult,
} from '../platform/bridgeProtocol';
import { useTab } from '../workspace/tabs/controller';
import { displayAddress, DUCKDUCKGO_SEARCH, normalizeAddress } from './address';

export type BrowserGrab = NonNullable<HudsonGrabResult>;

export interface BrowserViewProps {
  /** The page to show. A new value navigates; the view reports its own navigations with `onNavigate`. */
  url: string;
  /** A browser partition, e.g. `persist:hudson-myapp-browser`. Electron reads it once, when the guest attaches. */
  partition: string;
  /** The tab app, so the page's links open as tabs of it (HUD-016 §6). */
  appId?: string;
  /** Free text in the address bar becomes this search. `null` turns search off. Default DuckDuckGo. */
  search?: ((query: string) => string) | null;
  onNavigate?: (url: string) => void;
  onTitle?: (title: string) => void;
  onFavicon?: (url: string | null) => void;
  /** Turns on the grab buttons. Gets what the person picked. */
  onGrab?: (grab: BrowserGrab) => void;
  /** App actions at the end of the toolbar. */
  actions?: ReactNode;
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
  stop(): void;
  focus(): void;
};

type LoadError = { code: number; description: string; url: string };

const CRASH_WINDOW_MS = 30_000;
const CRASH_DELAYS = [250, 500, 1000];
const ERR_ABORTED = -3;

const color = (token: string, alpha?: number) => (alpha === undefined ? `oklch(var(--${token}))` : `oklch(var(--${token}) / ${alpha})`);

function isElectronWebviewAvailable(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return typeof (document.createElement('webview') as Partial<WebviewElement>).getWebContentsId === 'function';
  } catch {
    return false;
  }
}

export function BrowserView(props: BrowserViewProps) {
  const { url, partition, appId, onNavigate, onTitle, onFavicon, onGrab, actions, children, toolbar = true, className, style } = props;
  const search = props.search === undefined ? DUCKDUCKGO_SEARCH : props.search;
  const tab = useTab();
  const platform = usePlatform();
  const channels = platform.channels;
  const guests = useMemo(() => channels?.channel(HUDSON_GUESTS_CHANNEL), [channels]);
  const browser = useMemo(() => channels?.channel(HUDSON_BROWSER_CHANNEL), [channels]);

  const viewRef = useRef<WebviewElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [guestId, setGuestId] = useState<number | null>(null);
  const [generation, setGeneration] = useState(0);
  const [current, setCurrent] = useState(url);
  const [address, setAddress] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState({ back: false, forward: false });
  const [error, setError] = useState<LoadError | null>(null);
  const [crashed, setCrashed] = useState(false);
  const [driver, setDriver] = useState<HudsonBrowserDriver | null>(null);
  const [grabbing, setGrabbing] = useState<HudsonGrabKind | null>(null);
  const crashes = useRef<number[]>([]);
  // The URL the guest is on, so a remount and a parent's echo of onNavigate don't reload it.
  const shown = useRef(url);
  const latest = useRef({ onNavigate, onTitle, onFavicon });
  latest.current = { onNavigate, onTitle, onFavicon };
  const [supported] = useState(isElectronWebviewAvailable);

  // A new `url` from the app navigates, unless it's where the guest already is.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || url === shown.current) return;
    shown.current = url;
    setCurrent(url);
    setError(null);
    void view.loadURL(url).catch(() => {});
  }, [url]);

  // Wire the guest's events. Runs again on each remount (generation).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const sync = () => setHistory({ back: view.canGoBack(), forward: view.canGoForward() });
    const navigated = (event: Event & { url?: string; isMainFrame?: boolean }) => {
      if (event.isMainFrame === false || !event.url) return;
      shown.current = event.url;
      setCurrent(event.url);
      setError(null);
      sync();
      latest.current.onNavigate?.(event.url);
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
      ['did-navigate', navigated as never],
      ['did-navigate-in-page', navigated as never],
      ['page-title-updated', ((event: Event & { title?: string }) => latest.current.onTitle?.(event.title ?? '')) as never],
      ['page-favicon-updated', ((event: Event & { favicons?: string[] }) => latest.current.onFavicon?.(event.favicons?.[0] ?? null)) as never],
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

  // Who drives the page, and keep the tab awake while someone does.
  useEffect(() => {
    if (guestId === null || !browser) return;
    let live = true;
    const stop = browser.subscribe((body) => {
      const event = body as HudsonBrowserEvent;
      if (event?.type === 'driver' && event.guestId === guestId) setDriver(event.driver);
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

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next = normalizeAddress(address ?? '', search);
    if (next) navigate(next);
  };

  const onAddressKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      setAddress(null);
      inputRef.current?.blur();
    }
  };

  const reload = () => {
    if (crashed || error) navigate(current);
    else if (loading) viewRef.current?.stop();
    else viewRef.current?.reload();
  };

  const grab = async (kind: HudsonGrabKind) => {
    if (guestId === null || !browser || !onGrab) return;
    if (grabbing) {
      void browser.request({ op: 'grab.cancel', guestId }).catch(() => {});
      return;
    }
    setGrabbing(kind);
    try {
      const result = (await browser.request({ op: 'grab', guestId, kind })) as HudsonGrabResult;
      if (result) onGrab(result);
    } catch {
      // The page went away or refused; nothing was picked.
    } finally {
      setGrabbing(null);
    }
  };

  const takeOver = () => {
    if (guestId !== null) void browser?.request({ op: 'takeover', guestId }).catch(() => {});
  };

  if (!supported) {
    return (
      <div className={className} style={{ ...fill, ...centered, ...style }}>
        <span style={{ color: color('muted-foreground'), fontSize: 12 }}>Web pages open in the desktop app.</span>
      </div>
    );
  }

  return (
    <div className={className} style={{ ...fill, display: 'flex', flexDirection: 'column', background: color('background'), ...style }} data-hudson-browser="">
      {toolbar ? (
        <form onSubmit={submit} style={bar}>
          <ToolButton label="Back" disabled={!history.back} onClick={() => viewRef.current?.goBack()}>
            <path d="M10 3 5 8l5 5" />
          </ToolButton>
          <ToolButton label="Forward" disabled={!history.forward} onClick={() => viewRef.current?.goForward()}>
            <path d="m6 3 5 5-5 5" />
          </ToolButton>
          <ToolButton label={loading ? 'Stop' : 'Reload'} onClick={reload}>
            {loading ? <path d="m4 4 8 8M12 4l-8 8" /> : <path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5V5h-2.5" />}
          </ToolButton>
          <input
            ref={inputRef}
            aria-label="Address"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            value={address ?? displayAddress(current)}
            onFocus={(e) => {
              setAddress(current);
              requestAnimationFrame(() => e.target.select());
            }}
            onBlur={() => setAddress(null)}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={onAddressKey}
            style={addressInput}
          />
          {onGrab ? (
            <>
              <ToolButton label={grabbing === 'element' ? 'Cancel pick' : 'Pick an element'} active={grabbing === 'element'} disabled={guestId === null} onClick={() => void grab('element')}>
                <path d="M3 3l4.5 10 1.5-4 4-1.5z" />
              </ToolButton>
              <ToolButton label={grabbing === 'region' ? 'Cancel area' : 'Capture an area'} active={grabbing === 'region'} disabled={guestId === null} onClick={() => void grab('region')}>
                <path d="M2.5 5V2.5H5M11 2.5h2.5V5M13.5 11v2.5H11M5 13.5H2.5V11" />
              </ToolButton>
              <ToolButton label="Capture the page" disabled={guestId === null || !!grabbing} onClick={() => void grab('page')}>
                <path d="M2.5 4.5h2l1-1.5h5l1 1.5h2v8h-11z" />
                <circle cx="8" cy="8.5" r="2.25" />
              </ToolButton>
            </>
          ) : null}
          {actions}
        </form>
      ) : null}
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        {loading ? <div style={loadingLine} aria-hidden /> : null}
        {crashed ? null : (
          // <webview> isn't in React's JSX types. partition must be set before
          // the element attaches, which is when Electron reads it.
          createElement('webview', {
            key: generation,
            ref: viewRef,
            partition,
            src: shown.current,
            allowpopups: 'true',
            style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'flex', background: 'white' },
          })
        )}
        {crashed ? (
          <Notice title="This page crashed" detail={displayAddress(current)} action="Reload" onAction={() => navigate(current)} />
        ) : error ? (
          <Notice title="This page didn't load" detail={`${error.description || 'Error'} (${error.code}) · ${displayAddress(error.url || current)}`} action="Try again" onAction={() => navigate(error.url || current)} />
        ) : null}
        {driver ? (
          <div role="status" style={driverBar}>
            <span style={{ width: 6, height: 6, borderRadius: 3, background: color('primary') }} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{driver.name} is using this page</span>
            <button type="button" onClick={takeOver} style={textButton}>
              Take over
            </button>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}

function ToolButton(props: { label: string; disabled?: boolean; active?: boolean; onClick: () => void; children: ReactNode }) {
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
