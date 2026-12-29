import { BrowserWindow, app, dialog, screen, type WebContents } from 'electron';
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
import { sessionFile, TabWindowRecovery } from './tab-window-recovery';

export interface HudsonWorkspaceTabWindowOptions {
  /** Opt in for workspaces with a durable store. Use an app-private directory under userData. */
  recoveryDirectory?: string;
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
  session?: TabWindowRecovery;
  focusedAt: number;
  registered: boolean;
  ready: boolean;
  transfer?: Transfer;
  closeRequested: boolean;
  allowClose: boolean;
  retire?: boolean;
  closingForQuit?: QuitAttempt;
  restoreFocus?: boolean;
  closePromptPending?: boolean;
  returnTimer?: ReturnType<typeof setTimeout>;
  cleanup(): void;
}

interface QuitAttempt {
  cancelled: boolean;
  closed: Set<WorkspaceWindow>;
  stop(): void;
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

function visibleBounds(saved: Electron.Rectangle): Electron.Rectangle {
  const area = screen.getDisplayMatching(saved).workArea;
  const width = Math.min(area.width, Math.max(240, saved.width));
  const height = Math.min(area.height, Math.max(120, saved.height));
  const x = Math.min(area.x + area.width - width, Math.max(area.x, saved.x));
  const y = Math.min(area.y + area.height - height, Math.max(area.y, saved.y));
  return { x, y, width, height };
}

function allowedTabs(tabs: TabWindowTransfer[]): boolean {
  if (!Array.isArray(tabs) || tabs.length === 0) return false;
  const ids = new Set<string>();
  for (const tab of tabs) {
    const id = tab?.instance?.instanceId;
    const generation = tab?.instance?.transferGeneration;
    if (typeof id !== 'string' || id.length === 0 || ids.has(id) ||
      (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1)) ||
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
  // A workspace switch can release the last native reference to a session.
  // Reopening it still reads the same Chromium cache, not a cold snapshot.
  const loadedSessions = new Set<string>();
  const hovers = new Map<WorkspaceWindow, { source: WorkspaceWindow; target: WorkspaceWindow; point: TabWindowPoint }>();
  let focusSequence = 0;
  let quitRequested = false;
  let quitting: QuitAttempt | undefined;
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
      if (response === 1) {
        entry.retire = true;
        entry.window.destroy();
      } else stopClose(entry);
    }, () => {
      entry.closePromptPending = false;
      if (!disposed) stopClose(entry);
    });
  }

  function needsDrain(entry: WorkspaceWindow): boolean {
    return !!entry.transfer || (entry.home !== entry &&
      (!entry.session || !!entry.returnTimer || entry.closeRequested || entry.home.closeRequested));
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
        const next = children.find((entry) => (quitRequested && !entry.session) || home.closeRequested || entry.closeRequested);
        if (!next || next.transfer) continue;
        if (!home.ready || !valid(home) || !next.ready || !valid(next) || next.workspaceId !== home.workspaceId) {
          returnFailed(next);
          continue;
        }
        next.returnTimer = setTimeout(() => returnFailed(next), PHASE_TIMEOUT_MS * 5);
        next.returnTimer.unref();
        if (!send(next, { event: 'return' })) returnFailed(next);
      }
      if (quitRequested && ![...windows.values()].some(needsDrain)) {
        quitRequested = false;
        app.quit();
      }
    });
  }

  function reopenAfterVeto(entry: WorkspaceWindow): void {
    const { home, session } = entry;
    if (disposed || !session || session !== home.session || home.window.isDestroyed() ||
      [...windows.values()].some(other => other.session === session && other.id === entry.id)) return;
    const saved = session.savedWindow(entry.id);
    if (saved) openSavedWindows(home, [saved]);
  }

  function watchQuit(event: Electron.Event): void {
    // A close handler or renderer beforeunload can still cancel app.quit()
    // after another window has closed. Observe every app window, including
    // any unrelated windows whose veto keeps this workspace alive.
    const watched = BrowserWindow.getAllWindows().map(window => ({ window, contents: window.webContents }));
    const attempt: QuitAttempt = {
      cancelled: false, closed: new Set(),
      stop() {
        if (quitting !== attempt) return;
        quitting = undefined;
        app.removeListener('will-quit', attempt.stop);
        for (const { window, contents } of watched) {
          window.removeListener('close', checkClose);
          contents.removeListener('will-prevent-unload', checkUnload);
        }
      },
    };
    function cancelQuit() {
      if (quitting !== attempt) return;
      attempt.cancelled = true;
      attempt.stop();
      for (const entry of attempt.closed) reopenAfterVeto(entry);
      attempt.closed.clear();
    }
    // Check once all other listeners have had their say. On
    // will-prevent-unload, preventDefault overrides the renderer's veto.
    function checkClose(e: Electron.Event) {
      setImmediate(() => { if (e.defaultPrevented) cancelQuit(); });
    }
    function checkUnload(e: Electron.Event) {
      setImmediate(() => { if (!e.defaultPrevented) cancelQuit(); });
    }
    quitting?.stop();
    quitting = attempt;
    app.once('will-quit', attempt.stop);
    for (const { window, contents } of watched) {
      window.on('close', checkClose);
      contents.on('will-prevent-unload', checkUnload);
    }
    checkClose(event);
  }

  function onQuit(event: Electron.Event): void {
    if (event.defaultPrevented) return;
    if (![...windows.values()].some(needsDrain)) {
      watchQuit(event);
      for (const entry of windows.values()) {
        if (entry !== entry.home) entry.session?.place(entry.id, entry.window.getNormalBounds());
      }
      return;
    }
    event.preventDefault();
    quitRequested = true;
    scheduleClosures();
  }

  function enroll(window: BrowserWindow, url: string, home?: WorkspaceWindow, fixedWorkspaceId?: string, id?: string): WorkspaceWindow {
    if (disposed || window.isDestroyed() || windows.has(window)) throw new Error('Tab window cannot be enrolled');
    const contents = window.webContents;
    const entry: WorkspaceWindow = {
      window, contents, url, fixedWorkspaceId, workspaceId: fixedWorkspaceId, id: id ?? randomUUID(), session: home?.session,
      get home() { return home ?? entry; },
      focusedAt: 0, registered: false, ready: false, closeRequested: false, allowClose: false,
      cleanup() {
        if (placementTimer) clearTimeout(placementTimer);
        window.removeListener('move', onPlacement);
        window.removeListener('resize', onPlacement);
        window.removeListener('show', onShow);
        window.removeListener('focus', onFocus);
        window.removeListener('close', onClose);
        window.removeListener('closed', forget);
        contents.removeListener('did-start-navigation', onNavigation);
        contents.removeListener('render-process-gone', reset);
      },
    };
    let placementTimer: ReturnType<typeof setTimeout> | undefined;
    function onPlacement(): void {
      if (placementTimer) clearTimeout(placementTimer);
      placementTimer = setTimeout(() => {
        placementTimer = undefined;
        if (!window.isDestroyed()) entry.session?.place(entry.id, window.getNormalBounds());
      }, 200);
      placementTimer.unref();
    }
    function onFocus(): void {
      entry.focusedAt = ++focusSequence;
      if (!quitting) entry.session?.place(entry.id, undefined, true);
    }
    function onShow(): void {
      if (entry.restoreFocus && entry.session === entry.home.session) focusDestination(entry.home, entry);
      entry.restoreFocus = false;
    }
    function onClose(event: Electron.Event): void {
      clearHover(entry);
      entry.closingForQuit = undefined;
      entry.retire = false;
      if (entry.allowClose) {
        entry.allowClose = false;
        entry.retire = true;
        clearReturn(entry);
        return;
      }
      if (quitting && (entry.session || entry === entry.home)) {
        if (entry !== entry.home) entry.closingForQuit = quitting;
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
      if (entry.retire) entry.session?.remove(entry.id);
      entry.cleanup();
      windows.delete(window);
      pages.delete(contents);
      const attempt = entry.closingForQuit;
      if (attempt?.cancelled) reopenAfterVeto(entry);
      else if (attempt) attempt.closed.add(entry);
      scheduleClosures();
    }
    windows.set(window, entry);
    pages.set(contents, entry);
    bridge.attach(contents);
    if (home?.session) {
      window.on('move', onPlacement);
      window.on('resize', onPlacement);
      window.once('show', onShow);
    }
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
      target.workspaceId !== workspaceId || target.session !== source.session || source.session !== home.session ||
      !target.ready || !valid(target) || !valid(home) ||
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

  function sessionFor(entry: WorkspaceWindow, workspaceId: string, storeId?: string): TabWindowRecovery | undefined {
    if (!options.recoveryDirectory) return;
    if (storeId === undefined) {
      if (entry !== entry.home && entry.session) throw new HudsonBridgeError('not_allowed');
      return;
    }
    if (typeof storeId !== 'string' || !storeId.length || storeId.length > 512) throw new HudsonBridgeError('not_allowed');
    const file = sessionFile(options.recoveryDirectory, entry.url, workspaceId, storeId);
    if (entry !== entry.home) {
      if (entry.session?.file !== file) throw new HudsonBridgeError('not_allowed');
      return entry.session;
    }
    // Reuse a live family on reload or when switching back to a workspace.
    const existing = [...windows.values()].find(other => other.session?.file === file);
    if (existing && existing.home !== entry) throw new HudsonBridgeError('not_allowed');
    const session = existing?.session ?? TabWindowRecovery.open(file, !loadedSessions.has(file));
    if (!session) throw new HudsonBridgeError('not_allowed');
    return session;
  }

  function openSavedWindows(home: WorkspaceWindow, saved: { id: string; bounds: Electron.Rectangle }[]): void {
    const { workspaceId, session } = home;
    if (!workspaceId || home !== home.home || !session) throw new HudsonBridgeError('not_allowed');
    const focused = session.focusedId;
    let destination: WorkspaceWindow | undefined;
    for (const child of saved) {
      try {
        const window = options.openWindow({ source: home.window, home: home.window, workspaceId });
        if (!window || window.isDestroyed() || windows.has(window)) continue;
        const entry = enroll(window, home.url, home, workspaceId, child.id);
        if (child.id === focused) destination = entry;
        window.setBounds(visibleBounds(child.bounds));
      } catch {
        // Keep the saved window in the index if its factory cannot open it this time.
      }
    }
    // createHudsonWindow shows the page asynchronously on ready-to-show.
    if (destination?.window.isVisible()) focusDestination(home, destination);
    else if (destination && BrowserWindow.getFocusedWindow() === home.window) destination.restoreFocus = true;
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
    const session = source.session;
    if (!workspaceId || source.transfer || !valid(home) || session !== home.session || !destination || !allowedTabs(tabs)) return rejected;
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
    if (session !== target.session || target.transfer || (target !== home && (target.closeRequested || target.returnTimer)) ||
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
      // Either renderer can disappear between its durable save and our reply.
      // Until the destination ACK, the source wins any duplicate on restart.
      const ids = tabs.map(tab => tab.instance.instanceId);
      if (session && !session.claim(ids, source.id,
        created ? { id: target.id, bounds: target.window.getNormalBounds() } : undefined)) return rejected;
      if (!await waitFor(transfer, 'commit', { event: 'finish', transferId, committed: true })) return rejected;
      if (transfer.cancelled || !valid(source) || !valid(target)) return rejected;
      if (session && !session.claim(ids, target.id)) return rejected;
      committed = true;
      send(target, { event: 'settled', transferId });
      if (canHandoffFocus) focusDestination(source, target);
      return { status: 'moved' };
    } finally {
      if (!committed) send(target, { event: 'finish', transferId: transfer.id, committed: false });
      source.transfer = undefined;
      target.transfer = undefined;
      if (created && !committed) {
        session?.remove(target.id);
        if (!target.window.isDestroyed()) target.window.destroy();
      }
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
      const session = sessionFor(entry, workspaceId, request.homeStoreId);
      // A new destination's first registration is part of the transfer.
      // Every later registration supersedes any outstanding renderer ACK.
      const transfer = entry.transfer;
      if (transfer && (transfer.target !== entry || transfer.waiting?.phase !== 'ready')) cancel(transfer);
      if (entry.workspaceId !== workspaceId || entry.session !== session) {
        clearHover(entry);
        cancel(entry.transfer);
        entry.ready = false;
        entry.workspaceId = workspaceId;
        if (entry === entry.home) entry.id = session?.homeId ?? (entry.session ? randomUUID() : entry.id);
        entry.session = session;
      }
      entry.registered = true;
      const recovery = entry === entry.home && session?.recovery;
      const liveOwners = session?.liveOwners(new Set([...windows.values()]
        .filter(other => other !== entry && other.home === entry.home && other.session === session && !other.window.isDestroyed())
        .map(other => other.id)));
      return {
        windowId: entry.id, homeWindowId: session?.homeId ?? entry.home.id, detached: entry !== entry.home,
        ...(recovery ? { recovery } : {}),
        ...(liveOwners ? { liveOwners } : {}),
      } satisfies TabWindowIdentity;
    }
    if (!entry.registered) throw new HudsonBridgeError('not_allowed');
    if (request?.op === 'ready') {
      if (request.restoreWindowIds !== undefined) {
        if (entry !== entry.home || !entry.session) throw new HudsonBridgeError('not_allowed');
        const saved = entry.session.confirm(request.restoreWindowIds, request.retainRetiredWindowIds);
        if (!saved) throw new HudsonBridgeError('not_allowed');
        openSavedWindows(entry, saved);
      }
      // The renderer can display its home after a child read fails. Do not
      // admit a new move until it has reconciled the saved owners.
      if (entry.session?.recovery) return rejected;
      if (entry === entry.home && entry.session) loadedSessions.add(entry.session.file);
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
      quitting?.stop();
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
      loadedSessions.clear();
    },
  };
}
