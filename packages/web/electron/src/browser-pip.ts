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
const MAX_FRAME_WIDTH = 792;

export interface BrowserPipControllerOptions {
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
  .bar { -webkit-app-region: drag; display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 8px 0 10px; background: #18191c; border-bottom: 1px solid rgba(255,255,255,0.08); flex: none; }
  .dot { width: 7px; height: 7px; border-radius: 999px; background: #38bdf8; flex: none; }
  .dot.agent { background: #22c55e; box-shadow: 0 0 8px rgba(34,197,94,0.7); }
  .meta { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 6px; overflow: hidden; }
  .title { font-size: 11px; font-weight: 600; color: #f4f4f5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .url { font-size: 10px; color: #a1a1aa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: ui-monospace, SFMono-Regular, monospace; }
  .controls { -webkit-app-region: no-drag; display: flex; align-items: center; gap: 4px; flex: none; }
  button { border: 1px solid rgba(255,255,255,0.12); border-radius: 5px; background: rgba(255,255,255,0.06); color: #e4e4e7; font: 500 10px/1 -apple-system, sans-serif; height: 20px; padding: 0 7px; cursor: pointer; }
  button:hover { background: rgba(255,255,255,0.14); color: #fff; }
  button.takeover { border-color: rgba(251,191,36,0.4); color: #fde68a; background: rgba(251,191,36,0.12); }
  button.takeover:hover { background: rgba(251,191,36,0.22); }
  button.close { width: 20px; padding: 0; font-size: 13px; border: 0; background: transparent; color: #a1a1aa; }
  button.close:hover { background: rgba(255,255,255,0.12); color: #fff; }
  .stage { position: relative; flex: 1; min-height: 0; background: #09090b; display: flex; align-items: center; justify-content: center; cursor: pointer; overflow: hidden; }
  img { width: 100%; height: 100%; object-fit: contain; display: block; background: #09090b; }
  .placeholder { font-size: 11px; color: #71717a; }
  .note { position: absolute; left: 8px; right: 8px; bottom: 8px; padding: 4px 8px; border-radius: 6px; background: rgba(17,18,20,0.88); border: 1px solid rgba(255,255,255,0.1); color: #e4e4e7; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; backdrop-filter: blur(8px); }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="shell">
    <div class="bar">
      <span id="dot" class="dot"></span>
      <div class="meta">
        <span id="title" class="title">Browser</span>
        <span id="url" class="url"></span>
      </div>
      <div class="controls">
        <button id="takeover" class="takeover hidden" onclick="location.href='hudson-pip://takeover'">Take over</button>
        <button onclick="location.href='hudson-pip://focus'">Open</button>
        <button class="close" aria-label="Close PiP" onclick="location.href='hudson-pip://close'">×</button>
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
      var dot = document.getElementById('dot');
      var title = document.getElementById('title');
      var url = document.getElementById('url');
      var takeover = document.getElementById('takeover');
      var frame = document.getElementById('frame');
      var placeholder = document.getElementById('placeholder');
      var note = document.getElementById('note');
      if (state.driver) {
        dot.className = 'dot agent';
        title.textContent = state.driver;
        takeover.classList.remove('hidden');
      } else {
        dot.className = 'dot';
        title.textContent = state.title || 'Browser';
        takeover.classList.add('hidden');
      }
      if (typeof state.url === 'string') url.textContent = state.url;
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

  function pushState(target: ActivePip, extra: { dataUrl?: string } = {}): void {
    if (target.win.isDestroyed()) return;
    const guest = findGuest(target.guestId);
    const driver = options.getDriver(target.guestId);
    const payload = {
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
    target.inFlight = true;
    try {
      let image = await guest.contents.capturePage(undefined, { stayHidden: true });
      if (!image.isEmpty()) {
        const size = image.getSize();
        if (size.width > MAX_FRAME_WIDTH) {
          image = image.resize({ width: MAX_FRAME_WIDTH, quality: 'good' });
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
        const [x, y] = closing.win.getPosition();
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
      pushState(active);
      return true;
    }

    if (active) close();

    const area = screen.getPrimaryDisplay().workArea;
    const x = savedPosition?.x ?? Math.max(area.x, area.x + area.width - PIP_WIDTH - PIP_MARGIN);
    const y = savedPosition?.y ?? Math.max(area.y, area.y + area.height - PIP_HEIGHT - PIP_MARGIN);

    const win = new BrowserWindow({
      x,
      y,
      width: PIP_WIDTH,
      height: PIP_HEIGHT,
      minWidth: 280,
      minHeight: 186,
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
      cleanupGuest: () => {
        try {
          guest.contents.removeListener('destroyed', onGuestDestroyed);
        } catch {}
      },
    };
    active = entry;

    win.webContents.on('will-navigate', (event, targetUrl) => {
      event.preventDefault();
      if (targetUrl === 'hudson-pip://close') {
        close(guestId);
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

    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PIP_HTML)}`).catch(() => close(guestId));
    options.onStateChange(guestId, true, guest.host);
    return true;
  }

  return {
    open,
    close,
    toggle(guestId: number): boolean {
      if (active?.guestId === guestId) {
        close(guestId);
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
      close();
    },
  };
}
