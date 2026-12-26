import { BrowserWindow, app, dialog, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import {
  WORKSPACE_TAB_WINDOWS_CHANNEL,
  type TabWindowEvent,
  type TabWindowIdentity,
  type TabWindowMoveResult,
  type TabWindowPoint,
  type TabWindowRequest,
  type TabWindowTransfer,
} from 'hudsonkit/bridge-protocol';
import { HudsonBridgeError, type HudsonBridge } from './bridge';

export interface HudsonWorkspaceTabWindowOptions {
  /** Create a same-document window using the same bridge and app policies. */
  openWindow(options: { source: BrowserWindow; home: BrowserWindow; workspaceId: string; point?: TabWindowPoint }): BrowserWindow | null;
}

export interface HudsonWorkspaceTabWindows {
  /** Enroll a home window with the exact app page it is allowed to load. */
  attach(window: BrowserWindow, documentUrl: string): void;
  dispose(): void;
}

type Phase = 'ready' | 'prepare' | 'apply' | 'commit';

interface WorkspaceWindow {
  window: BrowserWindow;
  contents: WebContents;
  id: string;
  home: WorkspaceWindow;
  url: string;
  fixedWorkspaceId?: string;
  workspaceId?: string;
  focusedAt: number;
  registered: boolean;
  ready: boolean;
  transfer?: Transfer;
  closeRequested: boolean;
  allowClose: boolean;
  closePromptPending?: boolean;
  returnTimer?: ReturnType<typeof setTimeout>;
  cleanup(): void;
}

interface Transfer {
  id: string;
  target: WorkspaceWindow;
  cancelled: boolean;
  waiting?: { phase: Phase; reply(accepted: boolean): void };
}

const PHASE_TIMEOUT_MS = 8_000;
const TRANSFER_MAX_BYTES = 2 * 1024 * 1024;
const rejected = { status: 'rejected' } as const;
const installed = new WeakSet<HudsonBridge>();

function documentUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

function contains(bounds: Electron.Rectangle, { x, y }: TabWindowPoint): boolean {
  return x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height;
}

function allowedTabs(tabs: TabWindowTransfer[]): boolean {
  if (!Array.isArray(tabs) || tabs.length === 0) return false;
  const ids = new Set<string>();
  for (const tab of tabs) {
    const id = tab?.instance?.instanceId;
    if (typeof id !== 'string' || id.length === 0 || ids.has(id) ||
      typeof tab.instance.appId !== 'string' || tab.instance.appId.length === 0 ||
      !Array.isArray(tab.holds) || !tab.holds.every((hold) => typeof hold === 'string') ||
      !Array.isArray(tab.awakeHolds) || !tab.awakeHolds.every((hold) => typeof hold === 'string')) return false;
    const hint = tab.dockBack;
    if (hint !== undefined && (!hint || typeof hint.windowId !== 'string' || typeof hint.groupId !== 'string' ||
      (hint.before !== null && typeof hint.before !== 'string') ||
      (hint.index !== undefined && (!Number.isSafeInteger(hint.index) || hint.index < 0)) ||
      (hint.dock !== undefined && hint.dock !== 'right' && hint.dock !== 'bottom'))) return false;
    ids.add(id);
  }
  try {
    return Buffer.byteLength(JSON.stringify(tabs)) <= TRANSFER_MAX_BYTES;
  } catch {
    return false;
  }
}

/** Coordinate tab transfers among explicitly enrolled windows of one bridge. */
export function installWorkspaceTabWindows(
  bridge: HudsonBridge,
  options: HudsonWorkspaceTabWindowOptions,
): HudsonWorkspaceTabWindows {
  if (installed.has(bridge)) throw new Error('Workspace tab windows are already installed for this bridge');
  installed.add(bridge);
  const windows = new Map<BrowserWindow, WorkspaceWindow>();
  const pages = new Map<WebContents, WorkspaceWindow>();
  const hovers = new Map<WorkspaceWindow, { source: WorkspaceWindow; target: WorkspaceWindow; point: TabWindowPoint }>();
  let focusSequence = 0;
  let quitRequested = false;
  let closeTask: ReturnType<typeof setImmediate> | undefined;
  let disposed = false;

  function valid(entry: WorkspaceWindow): boolean {
    return pages.get(entry.contents) === entry && !entry.contents.isDestroyed() &&
      documentUrl(entry.contents.getURL()) === entry.url;
  }

  function send(entry: WorkspaceWindow, event: TabWindowEvent): boolean {
    if (!entry.registered || !valid(entry)) return false;
    try {
      bridge.emit(WORKSPACE_TAB_WINDOWS_CHANNEL, event, entry.contents);
      return true;
    } catch {
      return false;
    }
  }

  function clearHover(entry: WorkspaceWindow, receiving = true): void {
    const hover = hovers.get(entry.home);
    if (!hover || (hover.source !== entry && (!receiving || hover.target !== entry))) return;
    hovers.delete(entry.home);
    send(hover.target, { event: 'hover', point: null });
  }

  function cancel(transfer: Transfer | undefined): void {
    if (!transfer) return;
    transfer.cancelled = true;
    transfer.waiting?.reply(false);
  }

  function clearReturn(entry: WorkspaceWindow): void {
    if (entry.returnTimer) clearTimeout(entry.returnTimer);
    entry.returnTimer = undefined;
  }

  function stopClose(entry: WorkspaceWindow): void {
    entry.closeRequested = false;
    entry.home.closeRequested = false;
    quitRequested = false;
    scheduleClosures();
  }

  function returnFailed(entry: WorkspaceWindow): void {
    cancel(entry.transfer);
    clearReturn(entry);
    if (entry.closePromptPending) return;
    const parent = [entry, entry.home].find(({ window, contents }) =>
      !window.isDestroyed() && window.isVisible() && !contents.isDestroyed() && !contents.isOffscreen());
    if (!parent || disposed) {
      stopClose(entry);
      return;
    }
    entry.closePromptPending = true;
    void dialog.showMessageBox(parent.window, {
      type: 'warning',
      message: 'Some tabs could not return to the workspace',
      detail: 'Keep this window open to preserve those tabs. Closing it now may discard their current state.',
      buttons: ['Keep Window Open', 'Close Window'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }).then(({ response }) => {
      entry.closePromptPending = false;
      if (disposed || entry.window.isDestroyed()) return;
      if (response === 1) entry.window.destroy();
      else stopClose(entry);
    }, () => {
      entry.closePromptPending = false;
      if (!disposed) stopClose(entry);
    });
  }

  function scheduleClosures(): void {
    if (disposed || closeTask) return;
    closeTask = setImmediate(() => {
      closeTask = undefined;
      const entries = [...windows.values()];
      for (const home of entries.filter((entry) => entry.home === entry)) {
        const children = entries.filter((entry) => entry !== home && entry.home === home);
        if (!children.length && home.closeRequested && !home.transfer && !quitRequested) {
          home.closeRequested = false;
          home.window.close();
          continue;
        }
        if (home.transfer || children.some((entry) => entry.returnTimer || entry.closePromptPending)) continue;
        const next = children.find((entry) => quitRequested || home.closeRequested || entry.closeRequested);
        if (!next || next.transfer) continue;
        if (!home.ready || !valid(home) || !next.ready || !valid(next) || next.workspaceId !== home.workspaceId) {
          returnFailed(next);
          continue;
        }
        next.returnTimer = setTimeout(() => returnFailed(next), PHASE_TIMEOUT_MS * 5);
        next.returnTimer.unref();
        if (!send(next, { event: 'return' })) returnFailed(next);
      }
      if (quitRequested && ![...windows.values()].some((entry) => entry.home !== entry || entry.transfer)) {
        quitRequested = false;
        app.quit();
      }
    });
  }

  function onQuit(event: Electron.Event): void {
    if (![...windows.values()].some((entry) => entry.home !== entry || entry.transfer)) return;
    event.preventDefault();
    quitRequested = true;
    scheduleClosures();
  }

  function enroll(window: BrowserWindow, url: string, home?: WorkspaceWindow, fixedWorkspaceId?: string): WorkspaceWindow {
    if (disposed || window.isDestroyed() || windows.has(window)) throw new Error('Tab window cannot be enrolled');
    const contents = window.webContents;
    const entry: WorkspaceWindow = {
      window, contents, url, fixedWorkspaceId, workspaceId: fixedWorkspaceId, id: randomUUID(),
      get home() { return home ?? entry; },
      focusedAt: 0, registered: false, ready: false, closeRequested: false, allowClose: false,
      cleanup() {
        window.removeListener('focus', onFocus);
        window.removeListener('close', onClose);
        window.removeListener('closed', forget);
        contents.removeListener('did-start-navigation', onNavigation);
        contents.removeListener('render-process-gone', reset);
      },
    };
    function onFocus(): void { entry.focusedAt = ++focusSequence; }
    function onClose(event: Electron.Event): void {
      clearHover(entry);
      if (entry.allowClose) {
        entry.allowClose = false;
        clearReturn(entry);
        return;
      }
      if (entry.home === entry && !entry.transfer &&
        ![...windows.values()].some((child) => child !== entry && child.home === entry)) return;
      event.preventDefault();
      entry.closeRequested = true;
      scheduleClosures();
    }
    function reset(): void {
      clearHover(entry);
      entry.ready = false;
      entry.registered = false;
      cancel(entry.transfer);
      if (entry.returnTimer) returnFailed(entry);
    }
    function onNavigation(details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      _url: string, inPlace: boolean, main: boolean): void {
      // A new window expects a navigation before its first registration.
      if (entry.registered && (details.isMainFrame ?? main) && !(details.isSameDocument ?? inPlace)) reset();
    }
    function forget(): void {
      reset();
      entry.cleanup();
      windows.delete(window);
      pages.delete(contents);
      scheduleClosures();
    }
    windows.set(window, entry);
    pages.set(contents, entry);
    bridge.attach(contents);
    window.on('focus', onFocus);
    window.on('close', onClose);
    window.once('closed', forget);
    contents.on('did-start-navigation', onNavigation);
    contents.on('render-process-gone', reset);
    return entry;
  }

  function windowAt(point: TabWindowPoint): BrowserWindow | undefined {
    const focused = BrowserWindow.getFocusedWindow();
    return BrowserWindow.getAllWindows().filter((window) =>
      !window.isDestroyed() && !window.isMinimized() &&
      (window.isVisible() || (windows.has(window) && window.webContents.isOffscreen())) &&
      contains(window.getBounds(), point))
      .sort((a, b) =>
        Number(b.isAlwaysOnTop()) - Number(a.isAlwaysOnTop()) ||
        Number(b === focused) - Number(a === focused) ||
        // An unregistered window of this app can cover workspace targets.
        Number(!windows.has(b)) - Number(!windows.has(a)) ||
        (windows.get(b)?.focusedAt ?? 0) - (windows.get(a)?.focusedAt ?? 0))[0];
  }

  function contentPoint(target: WorkspaceWindow, point: TabWindowPoint): TabWindowPoint | undefined {
    const bounds = target.window.getContentBounds();
    if (!contains(bounds, point)) return;
    const zoom = target.contents.getZoomFactor();
    return { x: (point.x - bounds.x) / zoom, y: (point.y - bounds.y) / zoom };
  }

  function updateHover(source: WorkspaceWindow, point: TabWindowPoint | null): void {
    const { home, workspaceId } = source;
    const window = point && Number.isFinite(point.x) && Number.isFinite(point.y) ? windowAt(point) : undefined;
    const target = window && windows.get(window);
    if (!point || !workspaceId || !target || target === source || target.home !== home ||
      target.workspaceId !== workspaceId || !target.ready || !valid(target) || !valid(home) ||
      source.transfer || target.transfer || quitRequested || home.closeRequested ||
      source.closeRequested || source.returnTimer || target.closeRequested || target.returnTimer) {
      clearHover(source, false);
      return;
    }
    const local = contentPoint(target, point);
    if (!local) {
      clearHover(source, false);
      return;
    }
    const previous = hovers.get(home);
    if (previous?.source === source && previous.target === target &&
      previous.point.x === local.x && previous.point.y === local.y) return;
    if (previous && previous.target !== target) clearHover(previous.source);
    if (send(target, { event: 'hover', point: local })) hovers.set(home, { source, target, point: local });
  }

  function focusDestination(source: WorkspaceWindow, target: WorkspaceWindow): void {
    const { window, contents } = target;
    try {
      if (!quitRequested && !source.home.closeRequested && BrowserWindow.getFocusedWindow() === source.window &&
        !window.isDestroyed() && window.isVisible() && !window.isMinimized() && !contents.isOffscreen() &&
        (typeof window.isFocusable !== 'function' || window.isFocusable())) window.focus();
    } catch {
      // Focus is an optional UI handoff after ownership has committed.
    }
  }

  function waitFor(transfer: Transfer, phase: Phase, event?: TabWindowEvent): Promise<boolean> {
    if (transfer.cancelled) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => reply(false), PHASE_TIMEOUT_MS);
      timer.unref();
      function reply(accepted: boolean): void {
        clearTimeout(timer);
        transfer.waiting = undefined;
        resolve(accepted);
      }
      transfer.waiting = { phase, reply };
      if (event && !send(transfer.target, event)) reply(false);
    });
  }

  async function move(source: WorkspaceWindow, request: Extract<TabWindowRequest, { op: 'move' }>): Promise<TabWindowMoveResult> {
    clearHover(source);
    const { home } = source;
    const { workspaceId } = source;
    const { tabs, target: destination } = request;
    if (!workspaceId || source.transfer || !valid(home) || !destination || !allowedTabs(tabs)) return rejected;
    if ((quitRequested || home.closeRequested || source.closeRequested || source.returnTimer) &&
      destination.kind !== 'home') return rejected;
    const canHandoffFocus = BrowserWindow.getFocusedWindow() === source.window;

    let target: WorkspaceWindow | undefined;
    let point: TabWindowPoint | undefined;
    let outside: TabWindowPoint | undefined;
    let created = false;
    switch (destination.kind) {
      case 'point': {
        const { x, y } = destination;
        if (!Number.isFinite(x) || !Number.isFinite(y) || tabs.length !== 1) return rejected;
        const window = windowAt({ x, y });
        if (window === source.window) return { status: 'local' };
        if (!window) {
          outside = { x, y };
          break;
        }
        target = windows.get(window);
        if (!target || target.home !== home) return rejected;
        point = contentPoint(target, { x, y });
        if (!point) return rejected;
        break;
      }
      case 'home':
        if (source === home) return rejected;
        target = home;
        break;
      case 'new':
        if (tabs.length !== 1) return rejected;
        break;
      default:
        return rejected;
    }
    if (!target) {
      try {
        const window = options.openWindow({ source: source.window, home: home.window, workspaceId, point: outside });
        if (!window || window.isDestroyed() || windows.has(window)) return rejected;
        target = enroll(window, home.url, home, workspaceId);
        created = true;
      } catch {
        return rejected;
      }
    }
    if (target.transfer || (target !== home && (target.closeRequested || target.returnTimer)) ||
      (!created && (!target.ready || !valid(target) || target.workspaceId !== workspaceId))) return rejected;
    clearHover(target);

    const transfer: Transfer = { id: randomUUID(), target, cancelled: false };
    source.transfer = transfer;
    target.transfer = transfer;
    let committed = false;
    try {
      if (!target.ready && !await waitFor(transfer, 'ready')) return rejected;
      const transferId = transfer.id;
      if (!await waitFor(transfer, 'prepare', {
        event: 'prepare', transferId, tabs, fromWindowId: source.id, home: target === home, ...(point ? { point } : {}),
      })) return rejected;
      if (!await waitFor(transfer, 'apply', { event: 'apply', transferId })) return rejected;
      if (transfer.cancelled || !valid(source) || !valid(target)) return rejected;
      if (!await waitFor(transfer, 'commit', { event: 'finish', transferId, committed: true })) return rejected;
      if (transfer.cancelled || !valid(source) || !valid(target)) return rejected;
      committed = true;
      send(target, { event: 'settled', transferId });
      if (canHandoffFocus) focusDestination(source, target);
      return { status: 'moved' };
    } finally {
      if (!committed) send(target, { event: 'finish', transferId: transfer.id, committed: false });
      source.transfer = undefined;
      target.transfer = undefined;
      if (created && !committed && !target.window.isDestroyed()) target.window.destroy();
      scheduleClosures();
    }
  }

  bridge.setChannel(WORKSPACE_TAB_WINDOWS_CHANNEL, (body, sender) => {
    const entry = pages.get(sender);
    if (!entry || !valid(entry)) throw new HudsonBridgeError('not_allowed');
    const request = body as TabWindowRequest | null;
    if (request?.op === 'register') {
      const { workspaceId } = request;
      if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 512 ||
        (entry.fixedWorkspaceId !== undefined && entry.fixedWorkspaceId !== workspaceId)) {
        throw new HudsonBridgeError('not_allowed');
      }
      if (entry.workspaceId !== workspaceId) {
        clearHover(entry);
        cancel(entry.transfer);
        entry.ready = false;
        entry.workspaceId = workspaceId;
      }
      entry.registered = true;
      return { windowId: entry.id, homeWindowId: entry.home.id, detached: entry !== entry.home } satisfies TabWindowIdentity;
    }
    if (!entry.registered) throw new HudsonBridgeError('not_allowed');
    if (request?.op === 'ready') {
      entry.ready = true;
      const transfer = entry.transfer;
      if (transfer?.target === entry && transfer.waiting?.phase === 'ready') transfer.waiting.reply(true);
      scheduleClosures();
      return true;
    }
    if (!entry.ready) return rejected;
    switch (request?.op) {
      case 'hover':
        updateHover(entry, request.point);
        return null;
      case 'move':
        return move(entry, request);
      case 'ack': {
        const transfer = entry.transfer;
        const waiting = transfer?.waiting;
        const { phase, transferId, accepted } = request;
        if (typeof accepted !== 'boolean' || (phase !== 'prepare' && phase !== 'apply' && phase !== 'commit') ||
          transfer?.target !== entry || transfer.id !== transferId || !waiting || waiting.phase !== phase) return false;
        waiting.reply(accepted);
        return true;
      }
      case 'cancelReturn':
        if (entry.returnTimer) returnFailed(entry);
        return null;
      case 'close':
        if (entry.home !== entry && !entry.transfer) {
          entry.allowClose = true;
          entry.window.close();
        }
        return null;
      default:
        throw new HudsonBridgeError('malformed_request');
    }
  }, (sender) => {
    const entry = pages.get(sender);
    return !!entry && valid(entry);
  });
  app.on('before-quit', onQuit);

  return {
    attach(window, url) {
      const key = documentUrl(url);
      if (!key) throw new Error('A tab window requires an absolute document URL');
      enroll(window, key);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (closeTask) clearImmediate(closeTask);
      app.removeListener('before-quit', onQuit);
      bridge.setChannel(WORKSPACE_TAB_WINDOWS_CHANNEL, null);
      installed.delete(bridge);
      for (const entry of windows.values()) {
        clearHover(entry);
        clearReturn(entry);
        const transfer = entry.transfer;
        if (transfer?.target === entry) send(entry, { event: 'finish', transferId: transfer.id, committed: false });
        cancel(entry.transfer);
        entry.cleanup();
      }
      windows.clear();
      pages.clear();
    },
  };
}
