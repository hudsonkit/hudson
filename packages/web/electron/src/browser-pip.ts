// ---------------------------------------------------------------------------
// Floating Picture-in-Picture preview for a browser guest.
//
// Gives Scout Desktop's in-app browser the same always-on-top live PiP
// supervision experience as Scout Computer — without needing Screen Recording
// permissions, Accessibility permissions, or a virtual display. Main captures
// frames straight from the guest's WebContents (stayHidden: true) while
// holding background throttling off, and streams them into a frameless,
// draggable, always-on-top BrowserWindow.
// ---------------------------------------------------------------------------
import { BrowserWindow, screen } from 'electron';
import type { HudsonBrowserDriver } from 'hudsonkit/bridge-protocol';
import { findGuest, type HudsonGuestAttached } from './guests';

const PIP_WIDTH = 396;
const PIP_HEIGHT = 264;
const PIP_MARGIN = 20;
const FRAME_INTERVAL_MS = 450;
const MAX_FRAME_WIDTH = 2400;
const BAR_HEIGHT = 40;
const MIN_WIDTH = 280;
const MIN_HEIGHT = 186;
const STRIP_WIDTH = 340;
const STRIP_HEIGHT = 48;

export interface BrowserPipControllerOptions {
  recovery?: {
    hint: string;
    onChange: (hiddenGuestId: number | null) => void;
  };
  onFocusGuest: (guest: HudsonGuestAttached) => void;
  onTakeover: (guestId: number) => void;
  onStateChange: (guestId: number, open: boolean, host: Electron.WebContents) => void;
  getDriver: (guestId: number) => HudsonBrowserDriver | null;
}

export interface BrowserPipController {
  open(guestId: number, options?: { source?: 'manual' | 'agent'; note?: string }): boolean;
  close(guestId?: number): boolean;
  toggle(guestId: number): boolean;
  isOpen(guestId: number): boolean;
  setNote(guestId: number, note: string | null): void;
  syncDriver(guestId: number, driver: HudsonBrowserDriver | null): void;
  onAgentEnd(guestId: number): void;
  dispose(): void;
}

interface ActivePip {
  guestId: number;
  host: Electron.WebContents;
  win: BrowserWindow;
  source: 'manual' | 'agent';
  note: string;
  holdId: string | null;
  timer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
  lastFrameLength: number;
  frameAspect: number | null;
  compactBounds: Electron.Rectangle | null;
  beforeMinimize: Electron.Rectangle | null;
  cleanupGuest: () => void;
}

const PIP_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #111214; color: #f4f4f5; font: 12px/1.3 -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; }
  .shell { display: flex; flex-direction: column; width: 100%; height: 100%; border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; overflow: hidden; background: #111214; }
  .bar { -webkit-app-region: drag; display: flex; align-items: center; gap: 6px; height: ${BAR_HEIGHT}px; padding: 0 6px 0 11px; background: #191a1d; border-bottom: 1px solid #303135; flex: none; }
  .meta { flex: 1; min-width: 0; }
  .title, .url { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .title { font-size: 12px; font-weight: 600; }
  .url { font-size: 11px; color: #b2b3ba; }
  .controls { -webkit-app-region: no-drag; display: flex; align-items: center; gap: 2px; }
  button { display: grid; place-items: center; border: 0; border-radius: 6px; background: transparent; color: #c5c6cc; font: 500 11px/1 -apple-system, sans-serif; width: 26px; height: 26px; cursor: pointer; }
  button:hover, button:focus-visible { background: #ffffff1c; color: #fff; }
  button:focus-visible { outline: 2px solid #a3d5ff; outline-offset: -2px; }
  svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
  .takeover { width: auto; padding: 0 9px; background: #ececf0; color: #18191c; font-weight: 600; margin-right: 2px; }
  .takeover:hover, .takeover:focus-visible { background: #fff; color: #111214; }
  .open { width: auto; padding: 0 7px; }
  .window { padding-left: 6px; border-left: 1px solid #ffffff24; }
  @media (max-width: 330px) {
    .bar { gap: 3px; padding: 0 4px 0 8px; }
    .controls { gap: 0; }
    .window { padding-left: 3px; }
    .window button { width: 24px; }
    .takeover, .open { padding: 0 5px; }
  }
  .hint { display: none; position: absolute; z-index: 1; top: ${BAR_HEIGHT + 5}px; right: 6px; max-width: 238px; padding: 7px 10px; border-radius: 6px; background: #242529; color: #eeeef0; font-size: 12px; line-height: 1.4; box-shadow: 0 3px 12px #0005; }
  .close:is(:hover, :focus) + .hint { display: block; }
  .minimized .bar { height: 100%; border: 0; }
  .minimized .stage, .minimized #minimize, .minimized .close { display: none; }
  .minimized #size { background: #ffffff1c; width: 32px; height: 30px; }
  #shrinkIcon, .expanded #expandIcon { display: none; }
  .expanded #shrinkIcon { display: block; }
  .stage { position: relative; flex: 1; min-height: 0; background: #09090b; display: flex; align-items: center; justify-content: center; cursor: pointer; overflow: hidden; }
  img { width: 100%; height: 100%; object-fit: contain; display: block; background: #09090b; }
  .placeholder { font-size: 11px; color: #a1a1aa; }
  .note { position: absolute; left: 8px; right: 8px; bottom: 8px; padding: 4px 8px; border-radius: 6px; background: rgba(17,18,20,0.88); border: 1px solid rgba(255,255,255,0.1); color: #e4e4e7; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; backdrop-filter: blur(8px); }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="shell">
    <div class="bar">
      <div class="meta">
        <span id="title" class="title">Browser</span>
        <span id="url" class="url"></span>
      </div>
      <div class="controls" role="group" aria-label="Browser">
        <button id="takeover" class="takeover hidden" title="Stop the agent driving this tab" onclick="location.href='hudson-pip://takeover'">Take over</button>
        <button class="open" aria-label="Open browser tab" title="Open browser tab" onclick="location.href='hudson-pip://focus'">Open</button>
      </div>
      <div class="controls window" role="group" aria-label="Preview">
        <button id="minimize" aria-label="Minimize preview" title="Minimize preview" onclick="location.href='hudson-pip://minimize'">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10"/></svg>
        </button>
        <button id="size" aria-label="Expand preview" title="Expand preview" onclick="location.href='hudson-pip://size'">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path id="expandIcon" d="M2.5 7V2.5H7M2.5 2.5 6.5 6.5M13.5 9v4.5H9M13.5 13.5 9.5 9.5"/>
            <path id="shrinkIcon" d="M2 6.5h4.5V2M2.5 2.5 6.5 6.5M14 9.5H9.5V14M13.5 13.5 9.5 9.5"/>
          </svg>
        </button>
        <button class="close" aria-label="Hide preview" aria-describedby="hint" onclick="location.href='hudson-pip://close'">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>
        </button>
        <span class="hint" id="hint" role="tooltip">Hide only the preview. <span id="recovery">Reopen it with Picture-in-Picture in the tab’s toolbar or menu.</span></span>
      </div>
    </div>
    <div class="stage" onclick="location.href='hudson-pip://focus'">
      <img id="frame" class="hidden" alt="" />
      <span id="placeholder" class="placeholder">Waiting for frame…</span>
      <div id="note" class="note hidden"></div>
    </div>
  </div>
  <script>
    window.__pipUpdate = function(state) {
      if (!state) return;
      if (state.hint) document.getElementById('recovery').textContent = state.hint;
      document.body.className = state.mode;
      var size = document.getElementById('size');
      size.title = state.mode === 'minimized' ? 'Restore preview' : state.mode === 'expanded' ? 'Shrink preview' : 'Expand preview';
      size.setAttribute('aria-label', size.title);
      var title = document.getElementById('title');
      var url = document.getElementById('url');
      var takeover = document.getElementById('takeover');
      var frame = document.getElementById('frame');
      var placeholder = document.getElementById('placeholder');
      var note = document.getElementById('note');
      title.textContent = state.driver || state.title || 'Browser';
      takeover.classList.toggle('hidden', !state.driver);
      url.textContent = state.mode === 'minimized' && state.note ? state.note : state.url;
      if (typeof state.note === 'string' && state.note.trim()) {
        note.textContent = state.note.trim();
        note.classList.remove('hidden');
      } else if (state.note === '') {
        note.classList.add('hidden');
      }
      if (typeof state.dataUrl === 'string') {
        frame.src = state.dataUrl;
        frame.classList.remove('hidden');
        placeholder.classList.add('hidden');
      }
    };
  </script>
</body>
</html>`;

function shortUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return raw;
  }
}

export function createBrowserPipController(options: BrowserPipControllerOptions): BrowserPipController {
  let active: ActivePip | null = null;
  let savedPosition: { x: number; y: number } | null = null;

  // The host can offer a way back to the exact tab after ×, even if it
  // isn't frontmost. Do not keep the tab alive or revive a dead guest.
  let clearRecovery: (() => void) | undefined;

  function hide(target: ActivePip): void {
    const { guestId } = target;
    close(guestId);
    const contents = findGuest(guestId)?.contents;
    const recovery = options.recovery;
    if (!recovery || !contents || contents.isDestroyed()) return;
    const clear = () => {
      contents.removeListener('destroyed', clear);
      clearRecovery = undefined;
      recovery.onChange(null);
    };
    clearRecovery = clear;
    contents.once('destroyed', clear);
    recovery.onChange(guestId);
  }

  function pushState(target: ActivePip, extra: { dataUrl?: string } = {}): void {
    if (target.win.isDestroyed()) return;
    const guest = findGuest(target.guestId);
    const driver = options.getDriver(target.guestId);
    const payload = {
      hint: options.recovery?.hint,
      mode: target.beforeMinimize ? 'minimized' : target.compactBounds ? 'expanded' : 'compact',
      driver: driver?.name ?? null,
      title: guest && !guest.contents.isDestroyed() ? guest.contents.getTitle() || 'Browser' : 'Browser',
      url: guest ? shortUrl(guest.state.url) : '',
      note: target.note,
      ...extra,
    };
    void target.win.webContents.executeJavaScript(`window.__pipUpdate && window.__pipUpdate(${JSON.stringify(payload)})`, false).catch(() => {});
  }

  async function captureTick(target: ActivePip): Promise<void> {
    if (target.inFlight || target.win.isDestroyed()) return;
    const guest = findGuest(target.guestId);
    if (!guest || guest.contents.isDestroyed()) {
      close(target.guestId);
      return;
    }
    if (target.beforeMinimize) {
      pushState(target);
      return;
    }
    target.inFlight = true;
    try {
      let image = await guest.contents.capturePage(undefined, { stayHidden: true });
      if (active === target && !target.beforeMinimize && !image.isEmpty()) {
        const size = image.getSize();
        target.frameAspect = size.width / size.height;
        const maxWidth = Math.min(MAX_FRAME_WIDTH, target.win.getBounds().width * 2);
        if (size.width > maxWidth) {
          image = image.resize({ width: maxWidth, quality: 'good' });
        }
        const jpeg = image.toJPEG(78);
        if (jpeg.length !== target.lastFrameLength) {
          target.lastFrameLength = jpeg.length;
          pushState(target, { dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}` });
        } else {
          pushState(target);
        }
      }
    } catch {
      // Guest navigated or went away; next tick or destroyed handler cleans up.
    } finally {
      target.inFlight = false;
    }
  }

  // Keep a draggable strip on screen: a taskbar-less window would otherwise
  // have no obvious restore target. Minimizing never changes driver ownership.
  function minimize(target: ActivePip): void {
    if (target.beforeMinimize) return;
    const { win } = target;
    const current = win.getBounds();
    const area = screen.getDisplayMatching(current).workArea;
    const right = current.x + current.width / 2 >= area.x + area.width / 2;
    const bottom = current.y + current.height / 2 >= area.y + area.height / 2;
    target.beforeMinimize = current;
    win.setMinimumSize(MIN_WIDTH, STRIP_HEIGHT);
    win.setBounds({
      x: area.x + (right ? area.width - STRIP_WIDTH - PIP_MARGIN : PIP_MARGIN),
      y: area.y + (bottom ? area.height - STRIP_HEIGHT - PIP_MARGIN : PIP_MARGIN),
      width: STRIP_WIDTH,
      height: STRIP_HEIGHT,
    });
    win.setResizable(false);
    pushState(target);
  }

  function toggleSize(target: ActivePip): void {
    const { win } = target;
    if (target.beforeMinimize) {
      win.setResizable(true);
      win.setBounds(target.beforeMinimize);
      win.setMinimumSize(MIN_WIDTH, MIN_HEIGHT);
      target.beforeMinimize = null;
    } else if (target.compactBounds) {
      win.setBounds(target.compactBounds);
      target.compactBounds = null;
    } else {
      const current = win.getBounds();
      target.compactBounds = current;
      const area = screen.getDisplayMatching(current).workArea;
      const aspect = target.frameAspect ?? current.width / (current.height - BAR_HEIGHT);
      const width = Math.max(MIN_WIDTH, Math.round(Math.min(area.width * 0.72, (area.height * 0.82 - BAR_HEIGHT) * aspect)));
      const height = Math.max(MIN_HEIGHT, Math.round(Math.min(area.height * 0.82, width / aspect + BAR_HEIGHT)));
      win.setBounds({
        x: area.x + Math.round((area.width - width) / 2),
        y: area.y + Math.round((area.height - height) / 2),
        width,
        height,
      });
    }
    pushState(target);
    void captureTick(target);
  }

  function close(guestId?: number): boolean {
    if (!active) return false;
    if (guestId !== undefined && active.guestId !== guestId) return false;
    const closing = active;
    active = null;
    if (closing.timer) clearInterval(closing.timer);
    closing.cleanupGuest();
    if (closing.holdId) {
      const guest = findGuest(closing.guestId);
      guest?.registry.release(closing.holdId);
    }
    if (!closing.win.isDestroyed()) {
      try {
        const { x, y } = closing.compactBounds ?? closing.beforeMinimize ?? closing.win.getBounds();
        savedPosition = { x, y };
      } catch {}
      closing.win.close();
    }
    options.onStateChange(closing.guestId, false, closing.host);
    return true;
  }

  function open(guestId: number, opts: { source?: 'manual' | 'agent'; note?: string } = {}): boolean {
    const guest = findGuest(guestId);
    if (!guest || guest.contents.isDestroyed()) return false;
    const source = opts.source ?? 'manual';

    if (active && active.guestId === guestId && !active.win.isDestroyed()) {
      if (source === 'manual') active.source = 'manual';
      if (opts.note !== undefined) active.note = opts.note;
      if (source === 'manual' && active.beforeMinimize) toggleSize(active);
      else pushState(active);
      return true;
    }

    clearRecovery?.();
    if (active) close();

    const area = savedPosition
      ? screen.getDisplayMatching({ ...savedPosition, width: PIP_WIDTH, height: PIP_HEIGHT }).workArea
      : screen.getPrimaryDisplay().workArea;
    const right = area.x + area.width - PIP_WIDTH;
    const bottom = area.y + area.height - PIP_HEIGHT;
    const x = Math.max(area.x, Math.min(right, savedPosition?.x ?? right - PIP_MARGIN));
    const y = Math.max(area.y, Math.min(bottom, savedPosition?.y ?? bottom - PIP_MARGIN));

    const win = new BrowserWindow({
      x,
      y,
      width: PIP_WIDTH,
      height: PIP_HEIGHT,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      frame: false,
      resizable: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: true,
      show: false,
      backgroundColor: '#111214',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    try {
      win.setAlwaysOnTop(true, 'floating');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {}

    const holdId = guest.registry.hold(guestId, 'pip');
    const onGuestDestroyed = () => close(guestId);
    guest.contents.once('destroyed', onGuestDestroyed);

    const entry: ActivePip = {
      guestId,
      host: guest.host,
      win,
      source,
      note: opts.note ?? '',
      holdId,
      timer: null,
      inFlight: false,
      lastFrameLength: 0,
      frameAspect: null,
      compactBounds: null,
      beforeMinimize: null,
      cleanupGuest: () => {
        try {
          guest.contents.removeListener('destroyed', onGuestDestroyed);
        } catch {}
      },
    };
    active = entry;

    win.webContents.on('will-navigate', (event, targetUrl) => {
      event.preventDefault();
      if (active !== entry) return;
      if (targetUrl === 'hudson-pip://minimize') {
        minimize(entry);
      } else if (targetUrl === 'hudson-pip://size') {
        toggleSize(entry);
      } else if (targetUrl === 'hudson-pip://close') {
        hide(entry);
      } else if (targetUrl === 'hudson-pip://takeover') {
        options.onTakeover(guestId);
      } else if (targetUrl === 'hudson-pip://focus') {
        const current = findGuest(guestId);
        if (current) options.onFocusGuest(current);
      }
    });

    win.on('closed', () => {
      if (active === entry) close(guestId);
    });

    win.webContents.once('did-finish-load', () => {
      if (active !== entry || win.isDestroyed()) return;
      win.showInactive();
      pushState(entry);
      void captureTick(entry);
      entry.timer = setInterval(() => void captureTick(entry), FRAME_INTERVAL_MS);
    });

    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PIP_HTML)}`).catch(() => {
      if (active === entry) close(guestId);
    });
    options.onStateChange(guestId, true, guest.host);
    return true;
  }

  return {
    open,
    close,
    toggle(guestId: number): boolean {
      if (active?.guestId === guestId) {
        hide(active);
        return false;
      }
      return open(guestId, { source: 'manual' });
    },
    isOpen(guestId: number): boolean {
      return active?.guestId === guestId && !active.win.isDestroyed();
    },
    setNote(guestId: number, note: string | null): void {
      if (!active || active.guestId !== guestId) return;
      active.note = note ?? '';
      pushState(active);
    },
    syncDriver(guestId: number, _driver: HudsonBrowserDriver | null): void {
      if (!active || active.guestId !== guestId) return;
      pushState(active);
    },
    onAgentEnd(guestId: number): void {
      if (!active || active.guestId !== guestId) return;
      if (active.source === 'agent') {
        close(guestId);
      } else {
        active.note = '';
        pushState(active);
      }
    },
    dispose(): void {
      clearRecovery?.();
      close();
    },
  };
}
