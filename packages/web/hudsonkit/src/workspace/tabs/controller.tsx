'use client';

// ---------------------------------------------------------------------------
// Tab controller (HUD-015 §5–§9): state, persistence, useTabs and useTab.
//
// One controller backs one TabArea. It owns the saved workspace (instances,
// layout, recently closed) plus UI-only tab state (icon, status, badge,
// holds), which is never persisted.
// ---------------------------------------------------------------------------
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { CommandOption } from '../../components/overlays/CommandPalette';
import type { HudsonApp } from '../../types/app';
import type {
  ClosedTab,
  OpenTabOptions,
  OpenTabPlacement,
  OpenTabRequest,
  TabCycleScope,
  TabDock,
  TabLayoutSnapshot,
  TabSelectTarget,
  TabStatus,
  TabStore,
  TabStoreKey,
  TabSummary,
  TabWorkspaceState,
} from '../../types/tabs';
import type { AppInstance } from '../../types/workspace';
import {
  activateTab,
  addTab,
  allGroups,
  cycleTab,
  dockOf,
  equaliseSplit,
  findGroup,
  focusGroup,
  lastMainFocus,
  locateTab,
  moveTab,
  removeTab,
  selectByNumber,
  setDockSize,
  setDockVisible,
  setSplitSizes,
  visibleGroups,
  type LayoutPlacement,
  type NewId,
} from './layout';
import { PANEL_COMMANDS, readPanels, resetPanels, resizePanel, togglePanel, type PanelId, type PanelState } from './panels';
import {
  RECENTLY_CLOSED_LIMIT,
  emptyTabState,
  reopenPlacement,
  resolvePlacement,
  restoreTabState,
  type TombstoneReason,
} from './restore';
import { assertSupportedTabLayout, createTabSaver, type TabSaver } from './store';

// --- ids -------------------------------------------------------------------

function shortId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID().slice(0, 8);
  return Math.random().toString(36).slice(2, 10);
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const defaultNewGroupId: NewId = () => `g-${shortId()}`;

// --- public types ----------------------------------------------------------

export interface TabsApi {
  /** Open a tab and return its instanceId (or the reused tab's). */
  open(request: OpenTabRequest, options?: OpenTabOptions): string;
  /** Close a tab as the user would: asks first if it holds session work. */
  close(instanceId: string): void;
  /** Reopen the most recently closed tab. */
  reopen(): void;
  focus(instanceId: string): void;
  /** Move an open tab. A group index is counted after removing the source tab. */
  move(instanceId: string, to: OpenTabPlacement): void;
  /** The open tab for this app and reuse key, if any. */
  find(appId: string, reuseKey: string): TabSummary | undefined;
  /** Every open tab, in layout order. */
  tabs: ReadonlyArray<TabSummary>;
}

/** What a TabArea's `ref` receives: the TabsApi plus host-facing extras. */
export interface TabsHandle extends TabsApi {
  /** Run a tab command by ID (`tabs.close`, `tabs.open`, …), as the command bridge does. */
  runCommand(command: string, args?: unknown): boolean;
  /** Session work that would end on quit, for a native quit prompt. */
  heldWork(): Array<{ instanceId: string; title: string; label: string }>;
  /** Write any pending save now (call on native quit). */
  flush(): void;
}

export interface TabsControllerOptions {
  apps: readonly HudsonApp[];
  /** Keep the store stable. Changing it or its key loads another workspace. Omit for in-memory tabs. */
  store?: TabStore;
  storeKey?: Partial<TabStoreKey>;
  /** Tabs to open when nothing was saved. */
  initialTabs?: ReadonlyArray<OpenTabRequest & { placement?: OpenTabPlacement }>;
  selectTarget?: TabSelectTarget;
  cycleScope?: TabCycleScope;
  /** Opens a tab switcher; the `tabs.switch` command calls it. */
  onSwitch?: () => void;
  /** Toggles the host's command palette, when available. */
  onTogglePalette?: () => void;
  /** Opens the shell's Settings dialog, when available. */
  onOpenSettings?: () => void;
  /** Panel content supplied by the shell for the focused app. */
  availablePanels?: (appId: string | undefined) => ReadonlySet<PanelId>;
  panelsDisabled?: boolean;
  /** Injected for tests. */
  newGroupId?: NewId;
  newInstanceId?: (appId: string) => string;
}

interface TabMeta {
  icon: string | null;
  status: TabStatus | null;
  badge: number | null;
}

interface ControllerState {
  ws: TabWorkspaceState;
  /** Tabs that have rendered at least once (lazy restore, §5). */
  mounted: ReadonlySet<string>;
  /** Tabs the sleep policy unmounted (HUD-016 §1). Disjoint from `mounted`. */
  sleeping: ReadonlySet<string>;
  tombstones: ReadonlyMap<string, TombstoneReason>;
  meta: ReadonlyMap<string, TabMeta>;
}

interface TabMoveOrigin {
  scope?: object;
  group: string;
  /** The tab to insert before. Null means the end of the target strip. */
  before?: string | null;
}

const TAB_MOVE_COMMANDS = [
  { id: 'tabs.move-left', label: 'Move Tab Left', step: -1 },
  { id: 'tabs.move-right', label: 'Move Tab Right', step: 1 },
  { id: 'tabs.move-to-main', label: 'Move Tab to Main Area' },
  { id: 'tabs.move-to-right-dock', label: 'Move Tab to Right Dock', dock: 'right' },
  { id: 'tabs.move-to-bottom-dock', label: 'Move Tab to Bottom Dock', dock: 'bottom' },
] as const;

function commandMovePlacement(
  command: typeof TAB_MOVE_COMMANDS[number],
  source: ReturnType<typeof locateTab>,
  layout: TabLayoutSnapshot,
): OpenTabPlacement | undefined {
  if (!source) return;
  if ('dock' in command) return source.dock === command.dock ? undefined : { dock: command.dock };
  if (command.id === 'tabs.move-to-main') {
    const group = source.dock && lastMainFocus(layout);
    return group ? { group } : undefined;
  }
  const index = source.index + command.step;
  if (index >= 0 && index < source.group.tabs.length) return { group: source.group.id, index };
}

export interface TabsController {
  ready: boolean;
  /** Internal identity of the current store and window load. */
  dragScope?: object;
  /** A saved workspace was loaded for the current store and key. */
  restored: boolean;
  /** Changes whenever a work or awake hold is added or released. */
  holdsVersion: number;
  state: ControllerState;
  apps: ReadonlyMap<string, HudsonApp>;
  api: TabsHandle;
  commands: CommandOption[];
  panels: PanelState;
  pendingClose: string | null;
  confirmClose(): void;
  cancelClose(): void;
  /** Internal operations used by TabArea. */
  ops: {
    moveTo(instanceId: string, placement: LayoutPlacement, origin?: TabMoveOrigin): void;
    focusGroup(groupId: string): void;
    setSizes(splitId: string, sizes: number[]): void;
    equalise(splitId: string): void;
    setDockSize(dock: TabDock, size: number): void;
    toggleDock(dock: TabDock): void;
    resizePanel(panel: PanelId, size: number): void;
    resetPanel(panel: PanelId): void;
    closeNow(instanceId: string): void;
    /** Run the tabs' onSleep handlers, then unmount them (HUD-016 §4). */
    sleep(instanceIds: readonly string[]): void;
  };
  tab: {
    instance(instanceId: string): AppInstance | undefined;
    setTitle(instanceId: string, title: string): void;
    setMeta(instanceId: string, patch: Partial<TabMeta>): void;
    setParams(instanceId: string, params: unknown): void;
    holdWork(instanceId: string, label: string): () => void;
    onClose(instanceId: string, handler: () => void): () => void;
    holds(instanceId: string): string[];
    /** Keep the tab mounted while hidden (HUD-016 §4). */
    holdAwake(instanceId: string, reason: string): () => void;
    onSleep(instanceId: string, handler: () => void): () => void;
    /** The tab's holdAwake reasons. */
    awakeHolds(instanceId: string): string[];
  };
}

// --- state helpers -----------------------------------------------------------

/** Add every tab that is on screen to the mounted set. */
function withMounted(state: ControllerState): ControllerState {
  const visibleActive = visibleGroups(state.ws.layout)
    .map((g) => g.active)
    .filter((id): id is string => !!id);
  if (visibleActive.every((id) => state.mounted.has(id))) return state;
  const sleeping = visibleActive.some((id) => state.sleeping.has(id))
    ? new Set([...state.sleeping].filter((id) => !visibleActive.includes(id)))
    : state.sleeping;
  return { ...state, mounted: new Set([...state.mounted, ...visibleActive]), sleeping };
}

function withoutTab(state: ControllerState, instanceId: string): ControllerState {
  const mounted = new Set(state.mounted);
  mounted.delete(instanceId);
  const sleeping = new Set(state.sleeping);
  sleeping.delete(instanceId);
  const meta = new Map(state.meta);
  meta.delete(instanceId);
  const tombstones = new Map(state.tombstones);
  tombstones.delete(instanceId);
  return { ...state, mounted, sleeping, meta, tombstones };
}

/** Strip tabs whose app says they don't persist. */
export function serializableState(ws: TabWorkspaceState, apps: ReadonlyMap<string, HudsonApp>): TabWorkspaceState {
  const transient = ws.instances.filter((i) => apps.get(i.appId)?.tab?.persists === false).map((i) => i.instanceId);
  if (transient.length === 0) return ws;
  let layout = ws.layout;
  for (const id of transient) layout = removeTab(layout, id);
  return { ...ws, instances: ws.instances.filter((i) => !transient.includes(i.instanceId)), layout };
}

function initialControllerState(newId: NewId): ControllerState {
  return { ws: emptyTabState(newId), mounted: new Set(), sleeping: new Set(), tombstones: new Map(), meta: new Map() };
}

const DEFAULT_META: TabMeta = { icon: null, status: null, badge: null };
const PANEL_PREFS_KEY = 'hudson.panels.v1';

/** Add a counted, labelled hold; the returned function releases it once. */
function addHold(holds: Map<string, Map<symbol, string>>, id: string, label: string, changed: () => void): () => void {
  const token = Symbol(label);
  const map = holds.get(id) ?? new Map<symbol, string>();
  map.set(token, label);
  holds.set(id, map);
  changed();
  return () => {
    const m = holds.get(id);
    if (m?.delete(token)) {
      if (m.size === 0) holds.delete(id);
      changed();
    }
  };
}

function addHandler(handlers: Map<string, Set<() => void>>, id: string, handler: () => void): () => void {
  const set = handlers.get(id) ?? new Set<() => void>();
  set.add(handler);
  handlers.set(id, set);
  return () => {
    handlers.get(id)?.delete(handler);
  };
}

// --- the hook ------------------------------------------------------------------

export function useTabsController(options: TabsControllerOptions): TabsController {
  const {
    apps: appList,
    store,
    selectTarget = 'tab',
    cycleScope = 'workspace',
    initialTabs,
    onSwitch,
    onTogglePalette,
    onOpenSettings,
    availablePanels,
    panelsDisabled,
  } = options;
  const workspaceId = options.storeKey?.workspaceId ?? 'default';
  const windowId = options.storeKey?.windowId ?? 'main';
  const newGroupId = options.newGroupId ?? defaultNewGroupId;
  const newInstanceId = options.newInstanceId ?? ((appId: string) => `${appId}-${shortId()}`);

  const apps = useMemo(() => new Map(appList.map((a) => [a.id, a])), [appList]);
  const [state, setState] = useState<ControllerState>(() => initialControllerState(newGroupId));
  // A -> B -> A starts a new load even if B never finished. Reset before
  // rendering children so they never see another workspace's tabs or dialog.
  const [source, setSource] = useState(() => ({ store, workspaceId, windowId }));
  const [status, setStatus] = useState<'loading' | 'fresh' | 'restored'>(store ? 'loading' : 'fresh');
  const [pendingClose, setPendingClose] = useState<string | null>(null);
  if (source.store !== store || source.workspaceId !== workspaceId || source.windowId !== windowId) {
    setSource({ store, workspaceId, windowId });
    setState(initialControllerState(newGroupId));
    setStatus(store ? 'loading' : 'fresh');
    setPendingClose(null);
  }
  const ready = status !== 'loading';
  const restored = status === 'restored';

  // Queue opens until this load completes. Keep them through StrictMode
  // effect replay, but discard them when switching workspaces.
  type EarlyOpen = { request: OpenTabRequest; opts: OpenTabOptions; instanceId: string };
  const sourceRef = useRef(source);
  const earlyOpensRef = useRef<EarlyOpen[] | null>(store ? [] : null);

  // Latest values for callbacks that must stay stable.
  // stateRef is also advanced inside `update`, so callbacks in the same tick see the newest state.
  const stateRef = useRef(state);
  const appsRef = useRef(apps);
  const opts = { initialTabs, onSwitch, onTogglePalette, onOpenSettings, pendingClose, availablePanels,
    panelsDisabled, newGroupId, newInstanceId, selectTarget, cycleScope };
  const optsRef = useRef(opts);
  useIsomorphicLayoutEffect(() => {
    stateRef.current = state;
    appsRef.current = apps;
    optsRef.current = opts;
  });

  const holdsRef = useRef(new Map<string, Map<symbol, string>>());
  const closeHandlersRef = useRef(new Map<string, Set<() => void>>());
  const awakeHoldsRef = useRef(new Map<string, Map<symbol, string>>());
  const sleepHandlersRef = useRef(new Map<string, Set<() => void>>());
  const [holdsVersion, setHoldsVersion] = useState(0);
  useIsomorphicLayoutEffect(() => {
    if (sourceRef.current === source) return;
    sourceRef.current = source;
    earlyOpensRef.current = source.store ? [] : null;
    // A different workspace can reuse the same tab IDs. Switching does
    // not close or sleep those tabs and must not transfer their handlers.
    holdsRef.current.clear();
    awakeHoldsRef.current.clear();
    closeHandlersRef.current.clear();
    sleepHandlersRef.current.clear();
  }, [source]);

  /** Apply a change to the controller state; keeps the mounted set current. */
  const update = useCallback((fn: (s: ControllerState) => ControllerState) => {
    setState((prev) => {
      const next = fn(prev);
      if (next === prev) return prev;
      const withM = withMounted(next);
      stateRef.current = withM;
      return withM;
    });
  }, []);

  const updateWs = useCallback(
    (fn: (ws: TabWorkspaceState) => TabWorkspaceState) => update((s) => {
      const ws = fn(s.ws);
      return ws === s.ws ? s : { ...s, ws };
    }),
    [update],
  );

  const storedPanels = state.ws.hostState?.[PANEL_PREFS_KEY];
  const panels = useMemo(() => readPanels(storedPanels), [storedPanels]);
  const updatePanels = useCallback((change: (previous: PanelState) => PanelState) => {
    updateWs((ws) => {
      const previous = readPanels(ws.hostState?.[PANEL_PREFS_KEY]);
      const next = change(previous);
      return next === previous ? ws : { ...ws, hostState: { ...ws.hostState, [PANEL_PREFS_KEY]: next } };
    });
  }, [updateWs]);

  // --- opening ---------------------------------------------------------------

  const openInto = useCallback(
    (ws: TabWorkspaceState, request: OpenTabRequest, opts: OpenTabOptions, instanceId: string): TabWorkspaceState => {
      const app = appsRef.current.get(request.appId);
      const tab = app?.tab;
      const placement = resolvePlacement(opts.placement ?? tab?.defaultPlacement, {
        layout: ws.layout,
        size: tab?.defaultSize,
      });
      const instance: AppInstance = {
        instanceId,
        appId: request.appId,
        ...(request.title !== undefined ? { title: request.title } : {}),
        ...(request.params !== undefined ? { params: request.params, paramsVersion: tab?.paramsVersion ?? 1 } : {}),
      };
      const inactive = opts.inactive ?? false;
      const layout = addTab(ws.layout, instanceId, placement, optsRef.current.newGroupId, {
        activate: !inactive,
        focus: !inactive,
      });
      return { ...ws, instances: [...ws.instances, instance], layout };
    },
    [],
  );

  const reuseKeyOf = useCallback((instance: AppInstance): string | null => {
    const fn = appsRef.current.get(instance.appId)?.tab?.reuseKey;
    if (!fn) return null;
    try {
      return fn(instance.params);
    } catch {
      return null;
    }
  }, []);

  const findInstance = useCallback(
    (appId: string, key: string): AppInstance | undefined =>
      stateRef.current.ws.instances.find((i) => i.appId === appId && reuseKeyOf(i) === key),
    [reuseKeyOf],
  );

  const open = useCallback(
    (request: OpenTabRequest, opts: OpenTabOptions = {}): string => {
      if (opts.reuse && !earlyOpensRef.current) {
        const fn = appsRef.current.get(request.appId)?.tab?.reuseKey;
        const key = fn ? fn(request.params) : null;
        const existing = key !== null ? findInstance(request.appId, key) : undefined;
        if (existing) {
          if (!opts.inactive) updateWs((ws) => ({ ...ws, layout: activateTab(ws.layout, existing.instanceId) }));
          return existing.instanceId;
        }
      }
      const instanceId = optsRef.current.newInstanceId(request.appId);
      if (earlyOpensRef.current) earlyOpensRef.current.push({ request, opts, instanceId });
      else updateWs((ws) => openInto(ws, request, opts, instanceId));
      return instanceId;
    },
    [findInstance, openInto, updateWs],
  );

  // --- closing -----------------------------------------------------------------

  const closeNow = useCallback(
    (instanceId: string) => {
      const current = stateRef.current;
      const instance = current.ws.instances.find((i) => i.instanceId === instanceId);
      const loc = locateTab(current.ws.layout, instanceId);
      if (!instance || !loc) return;

      // onClose runs on close only, never on unmount, move or quit (§7).
      const handlers = closeHandlersRef.current.get(instanceId);
      closeHandlersRef.current.delete(instanceId);
      handlers?.forEach((h) => {
        try {
          h();
        } catch (error) {
          console.error('[Hudson] tab onClose handler failed:', error);
        }
      });
      sleepHandlersRef.current.delete(instanceId);
      const releasedWork = holdsRef.current.delete(instanceId);
      const releasedAwake = awakeHoldsRef.current.delete(instanceId);
      if (releasedWork || releasedAwake) setHoldsVersion((v) => v + 1);

      const persists = appsRef.current.get(instance.appId)?.tab?.persists !== false;
      update((s) => {
        const closed: ClosedTab = { instance, from: { group: loc.group.id, index: loc.index, ...(loc.dock ? { dock: loc.dock } : {}) } };
        const ws: TabWorkspaceState = {
          ...s.ws,
          instances: s.ws.instances.filter((i) => i.instanceId !== instanceId),
          layout: removeTab(s.ws.layout, instanceId),
          recentlyClosed: persists ? [closed, ...s.ws.recentlyClosed].slice(0, RECENTLY_CLOSED_LIMIT) : s.ws.recentlyClosed,
        };
        return withoutTab({ ...s, ws }, instanceId);
      });
    },
    [update],
  );

  const close = useCallback(
    (instanceId: string) => {
      if ((holdsRef.current.get(instanceId)?.size ?? 0) > 0) setPendingClose(instanceId);
      else closeNow(instanceId);
    },
    [closeNow],
  );

  const reopen = useCallback(() => {
    update((s) => {
      const [closed, ...rest] = s.ws.recentlyClosed;
      if (!closed) return s;
      const app = appsRef.current.get(closed.instance.appId);
      const placement = reopenPlacement(closed, s.ws.layout, app?.tab?.defaultPlacement, app?.tab?.defaultSize);
      const layout = addTab(s.ws.layout, closed.instance.instanceId, placement, optsRef.current.newGroupId);
      return { ...s, ws: { ...s.ws, instances: [...s.ws.instances, closed.instance], layout, recentlyClosed: rest } };
    });
  }, [update]);

  const focus = useCallback(
    (instanceId: string) => updateWs((ws) => (locateTab(ws.layout, instanceId) ? { ...ws, layout: activateTab(ws.layout, instanceId) } : ws)),
    [updateWs],
  );

  const moveToLayout = useCallback(
    (instanceId: string, placement: LayoutPlacement, origin?: TabMoveOrigin) =>
      updateWs((ws) => {
        if (origin && (optsRef.current.pendingClose || sourceRef.current !== origin.scope)) return ws;
        const loc = locateTab(ws.layout, instanceId);
        if (!loc || (origin && loc.group.id !== origin.group)) return ws;
        if (origin && loc.dock && !ws.layout.docks[loc.dock]?.visible) return ws;
        let target = placement;
        if (origin && target.kind !== 'dock') {
          const dock = dockOf(ws.layout, target.group);
          if (dock && !ws.layout.docks[dock]?.visible) return ws;
        }
        if (target.kind === 'group' && origin?.before !== undefined) {
          const group = findGroup(ws.layout, target.group);
          if (!group) return ws;
          const remaining = group.tabs.filter(id => id !== instanceId);
          const index = origin.before === null ? remaining.length : remaining.indexOf(origin.before);
          if (index === -1) return ws;
          target = { ...target, index };
        }
        const layout = moveTab(ws.layout, instanceId, target, optsRef.current.newGroupId);
        return layout === ws.layout ? ws : { ...ws, layout };
      }),
    [updateWs],
  );

  const move = useCallback(
    (instanceId: string, to: OpenTabPlacement) =>
      updateWs((ws) => {
        const source = locateTab(ws.layout, instanceId);
        if (!source) return ws;
        const beside = typeof to === 'object' && 'beside' in to;
        if (beside) {
          const peer = locateTab(ws.layout, to.beside);
          if (!peer || to.beside === instanceId || (to.split && peer.dock)) return ws;
        } else if (typeof to === 'object' && 'group' in to && !findGroup(ws.layout, to.group)) {
          return ws;
        }
        const instance = ws.instances.find((i) => i.instanceId === instanceId);
        const size = instance ? appsRef.current.get(instance.appId)?.tab?.defaultSize : undefined;
        const placement = resolvePlacement(to, { layout: ws.layout, size, requester: instanceId });
        if (beside && placement.kind === 'group' && placement.group === source.group.id &&
            placement.index !== undefined && source.index < placement.index) {
          placement.index -= 1;
        }
        const layout = moveTab(ws.layout, instanceId, placement, optsRef.current.newGroupId);
        return layout === ws.layout ? ws : { ...ws, layout };
      }),
    [updateWs],
  );

  // --- summaries -----------------------------------------------------------------

  const tabs = useMemo<TabSummary[]>(() => {
    const byId = new Map(state.ws.instances.map((i) => [i.instanceId, i]));
    const rows = allGroups(state.ws.layout).flatMap((group) =>
      group.tabs.map((instanceId) => {
        const instance = byId.get(instanceId);
        const app = instance ? apps.get(instance.appId) : undefined;
        const meta = state.meta.get(instanceId) ?? DEFAULT_META;
        return {
          instanceId,
          appId: instance?.appId ?? '',
          title: instance?.title || app?.name || 'Unavailable',
          group: group.id,
          active: group.active === instanceId,
          status: meta.status,
          badge: meta.badge,
          sleeping: state.sleeping.has(instanceId),
        } satisfies TabSummary;
      }),
    );
    // Colliding titles from different apps get the app name as detail.
    const counts = new Map<string, Set<string>>();
    for (const r of rows) counts.set(r.title, (counts.get(r.title) ?? new Set()).add(r.appId));
    return rows.map((r) =>
      (counts.get(r.title)?.size ?? 0) > 1 ? { ...r, detail: apps.get(r.appId)?.name } : r,
    );
  }, [apps, state.meta, state.sleeping, state.ws.instances, state.ws.layout]);

  const tabsRef = useRef(tabs);
  useIsomorphicLayoutEffect(() => {
    tabsRef.current = tabs;
  });

  const find = useCallback(
    (appId: string, key: string) => {
      const instance = findInstance(appId, key);
      return instance ? tabsRef.current.find((t) => t.instanceId === instance.instanceId) : undefined;
    },
    [findInstance],
  );

  // --- commands --------------------------------------------------------------

  const focusedTabId = useCallback(() => {
    const layout = stateRef.current.ws.layout;
    return findGroup(layout, layout.focusedGroup)?.active ?? null;
  }, []);

  const runCommand = useCallback(
    (command: string, args?: unknown): boolean => {
      const layout = stateRef.current.ws.layout;
      const current = focusedTabId();
      const { cycleScope: scope, selectTarget: target } = optsRef.current;
      if (optsRef.current.pendingClose) return false;
      const movement = TAB_MOVE_COMMANDS.find(({ id }) => id === command);
      if (movement) {
        if (!current) return false;
        const placement = commandMovePlacement(movement, locateTab(layout, current), layout);
        if (!placement) return false;
        move(current, placement);
        return true;
      }
      switch (command) {
        case 'settings.open':
          if (!optsRef.current.onOpenSettings) return false;
          optsRef.current.onOpenSettings();
          return true;
        case 'palette.toggle':
          if (!optsRef.current.onTogglePalette) return false;
          optsRef.current.onTogglePalette();
          return true;
        case 'tabs.close':
          if (current) close(current);
          return true;
        case 'tabs.reopen':
          reopen();
          return true;
        case 'tabs.next':
        case 'tabs.previous': {
          const next = cycleTab(layout, command === 'tabs.next' ? 1 : -1, scope);
          if (next) focus(next);
          return true;
        }
        case 'tabs.split-right':
        case 'tabs.split-below':
          if (current) move(current, command === 'tabs.split-right' ? 'right' : 'below');
          return true;
        case 'tabs.dock.right':
        case 'tabs.dock.bottom': {
          const dock: TabDock = command === 'tabs.dock.right' ? 'right' : 'bottom';
          updateWs((ws) => {
            const d = ws.layout.docks[dock];
            return d ? { ...ws, layout: setDockVisible(ws.layout, dock, !d.visible) } : ws;
          });
          return true;
        }
        case 'tabs.switch':
          if (!optsRef.current.onSwitch) return false;
          optsRef.current.onSwitch();
          return true;
        case 'tabs.open': {
          const a = (args ?? {}) as { request?: OpenTabRequest; options?: OpenTabOptions } & Partial<OpenTabRequest>;
          const request = a.request ?? (a.appId ? (a as OpenTabRequest) : null);
          if (!request || !appsRef.current.has(request.appId)) return false;
          open(request, a.options);
          return true;
        }
        default: {
          const panelCommand = PANEL_COMMANDS.find(({ id }) => id === command);
          if (panelCommand) {
            const { availablePanels, panelsDisabled } = optsRef.current;
            if (panelsDisabled || earlyOpensRef.current) return false;
            const appId = stateRef.current.ws.instances.find(tab => tab.instanceId === current)?.appId;
            const available = availablePanels?.(appId);
            const panel = panelCommand.panel;
            if (!available?.size || (panel && !available.has(panel))) return false;
            updatePanels(previous => panel ? togglePanel(previous, panel) : resetPanels(previous));
            return true;
          }
          const m = /^tabs\.select\.([1-9])$/.exec(command);
          if (!m) return false;
          const picked = selectByNumber(layout, Number(m[1]), target);
          if (!picked) return true;
          if (target === 'group') updateWs((ws) => ({ ...ws, layout: focusGroup(ws.layout, picked) }));
          else focus(picked);
          return true;
        }
      }
    },
    [close, focus, focusedTabId, move, open, reopen, updatePanels, updateWs],
  );

  const commands = useMemo<CommandOption[]>(() => {
    const layout = state.ws.layout;
    const current = findGroup(layout, layout.focusedGroup)?.active;
    const source = current ? locateTab(layout, current) : undefined;
    const hasTab = !!source;
    const entries: Array<[id: string, label: string, enabled: boolean]> = [
      ['tabs.switch', 'Switch Tab…', !!onSwitch && tabs.length > 0],
      ['tabs.close', 'Close Tab', hasTab],
      ['tabs.reopen', 'Reopen Closed Tab', state.ws.recentlyClosed.length > 0],
      ['tabs.next', 'Next Tab', tabs.length > 1],
      ['tabs.previous', 'Previous Tab', tabs.length > 1],
      ...TAB_MOVE_COMMANDS.map<[string, string, boolean]>(command => [command.id, command.label, !!commandMovePlacement(command, source, layout)]),
      ['tabs.split-right', 'Move Tab to Split Right', hasTab],
      ['tabs.split-below', 'Move Tab to Split Below', hasTab],
      ['tabs.dock.right', layout.docks.right?.visible ? 'Hide Right Dock' : 'Show Right Dock', !!layout.docks.right],
      ['tabs.dock.bottom', layout.docks.bottom?.visible ? 'Hide Bottom Dock' : 'Show Bottom Dock', !!layout.docks.bottom],
    ];
    const list = entries
      .filter(([, , enabled]) => enabled)
      .map(([id, label]): CommandOption => ({ id, label, action: () => runCommand(id) }));
    return list;
  }, [onSwitch, runCommand, state.ws.layout, state.ws.recentlyClosed.length, tabs.length]);

  // --- per-tab operations ------------------------------------------------------------

  const tab = useMemo<TabsController['tab']>(
    () => ({
      instance: (id) => stateRef.current.ws.instances.find((i) => i.instanceId === id),
      setTitle: (id, title) =>
        updateWs((ws) => {
          const i = ws.instances.findIndex((x) => x.instanceId === id);
          if (i === -1 || ws.instances[i]!.title === title) return ws;
          const instances = [...ws.instances];
          instances[i] = { ...instances[i]!, title };
          return { ...ws, instances };
        }),
      setParams: (id, params) =>
        updateWs((ws) => {
          const i = ws.instances.findIndex((x) => x.instanceId === id);
          if (i === -1) return ws;
          const instances = [...ws.instances];
          const app = appsRef.current.get(instances[i]!.appId);
          instances[i] = { ...instances[i]!, params, paramsVersion: app?.tab?.paramsVersion ?? 1 };
          return { ...ws, instances };
        }),
      setMeta: (id, patch) =>
        update((s) => {
          const prev = s.meta.get(id) ?? DEFAULT_META;
          const next = { ...prev, ...patch };
          if (next.icon === prev.icon && next.status === prev.status && next.badge === prev.badge) return s;
          const meta = new Map(s.meta);
          meta.set(id, next);
          return { ...s, meta };
        }),
      holdWork: (id, label) => addHold(holdsRef.current, id, label, () => setHoldsVersion((v) => v + 1)),
      onClose: (id, handler) => addHandler(closeHandlersRef.current, id, handler),
      holds: (id) => [...(holdsRef.current.get(id)?.values() ?? [])],
      holdAwake: (id, reason) => addHold(awakeHoldsRef.current, id, reason, () => setHoldsVersion((v) => v + 1)),
      onSleep: (id, handler) => addHandler(sleepHandlersRef.current, id, handler),
      awakeHolds: (id) => [...(awakeHoldsRef.current.get(id)?.values() ?? [])],
    }),
    [update, updateWs],
  );

  const heldWork = useCallback(() => {
    const out: Array<{ instanceId: string; title: string; label: string }> = [];
    for (const [instanceId, map] of holdsRef.current) {
      const title = tabsRef.current.find((t) => t.instanceId === instanceId)?.title ?? instanceId;
      for (const label of map.values()) out.push({ instanceId, title, label });
    }
    return out;
  }, []);

  // --- persistence ---------------------------------------------------------------

  const saver = useRef<TabSaver | null>(null);
  useEffect(() => {
    const { store, workspaceId, windowId } = source;
    if (!store) return;
    const key = { workspaceId, windowId };
    let cancelled = false;
    const load = async () => {
      let snapshot: ReturnType<typeof restoreTabState> | null = null;
      try {
        const saved = await store.load(key);
        if (cancelled || sourceRef.current !== source) return;
        assertSupportedTabLayout(saved);
        if (saved !== null) {
          // A custom store may have returned a partial document. Only a
          // confirmed absence permits opening the seed tabs.
          if (!Array.isArray(saved?.instances)) throw new Error('Missing workspace instances');
          snapshot = restoreTabState(saved, appsRef.current, optsRef.current.newGroupId);
        }
        // Own the saver for this successful load only. A failed read must
        // never be overwritten with a new workspace, even on quit.
        saver.current = createTabSaver(store, key, undefined, (e) => console.error('[Hudson] tab save failed:', e));
      } catch (error) {
        if (cancelled || sourceRef.current !== source) return;
        console.error('[Hudson] tab restore failed:', error);
      }
      const { newGroupId: gid, newInstanceId: iid, initialTabs: seed } = optsRef.current;
      const early = earlyOpensRef.current ?? [];
      earlyOpensRef.current = null;
      let ws = snapshot?.state ?? emptyTabState(gid);
      if (saver.current && !snapshot && !early.length) {
        for (const t of seed ?? []) {
          if (appsRef.current.has(t.appId)) ws = openInto(ws, t, { placement: t.placement, inactive: ws.instances.length > 0 }, iid(t.appId));
        }
      }
      for (const e of early) ws = openInto(ws, e.request, e.opts, e.instanceId);
      update(() => ({ ws, mounted: new Set(), sleeping: new Set(), tombstones: snapshot?.tombstones ?? new Map(), meta: new Map() }));
      setStatus(snapshot ? 'restored' : 'fresh');
    };
    void load();
    return () => {
      cancelled = true;
      saver.current?.dispose();
      saver.current = null;
    };
  }, [source, openInto, update]);

  // Memory-only controllers seed once.
  const seeded = useRef<typeof source | null>(null);
  useEffect(() => {
    if (source.store || seeded.current === source) return;
    seeded.current = source;
    const { newInstanceId: iid, initialTabs: seed } = optsRef.current;
    if (!seed?.length) return;
    updateWs((ws) => {
      let next = ws;
      for (const t of seed) {
        if (appsRef.current.has(t.appId)) next = openInto(next, t, { placement: t.placement, inactive: next.instances.length > 0 }, iid(t.appId));
      }
      return next;
    });
  }, [source, openInto, updateWs]);

  useEffect(() => {
    if (ready) saver.current?.schedule(serializableState(state.ws, apps));
  }, [apps, ready, state.ws]);

  const flush = useCallback(() => saver.current?.flush(), []);
  useEffect(() => {
    if (!store) return;
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, [store, flush]);

  // --- assemble ------------------------------------------------------------------

  const api = useMemo<TabsHandle>(
    () => ({ open, close, reopen, focus, move, find, tabs, runCommand, heldWork, flush }),
    [open, close, reopen, focus, move, find, tabs, runCommand, heldWork, flush],
  );

  const ops = useMemo<TabsController['ops']>(
    () => ({
      moveTo: moveToLayout,
      focusGroup: (groupId) => updateWs((ws) => (findGroup(ws.layout, groupId) && ws.layout.focusedGroup !== groupId ? { ...ws, layout: focusGroup(ws.layout, groupId) } : ws)),
      setSizes: (splitId, sizes) => updateWs((ws) => ({ ...ws, layout: setSplitSizes(ws.layout, splitId, sizes) })),
      equalise: (splitId) => updateWs((ws) => ({ ...ws, layout: equaliseSplit(ws.layout, splitId) })),
      setDockSize: (dock, size) => updateWs((ws) => ({ ...ws, layout: setDockSize(ws.layout, dock, size) })),
      toggleDock: (dock) => updateWs((ws) => (ws.layout.docks[dock] ? { ...ws, layout: setDockVisible(ws.layout, dock, !ws.layout.docks[dock]!.visible) } : ws)),
      resizePanel: (panel, size) => updatePanels(previous => resizePanel(previous, panel, size)),
      resetPanel: (panel) => updatePanels(previous => resetPanels(previous, panel)),
      closeNow,
      sleep: (ids) => {
        const current = stateRef.current;
        const targets = ids.filter((id) => current.mounted.has(id));
        if (targets.length === 0) return;
        // onSleep runs on sleep only, never on close (§9). A throwing handler doesn't block the sleep.
        for (const id of targets) {
          const handlers = [...(sleepHandlersRef.current.get(id) ?? [])];
          sleepHandlersRef.current.delete(id);
          for (const h of handlers) {
            try {
              h();
            } catch (error) {
              console.error('[Hudson] tab onSleep handler failed:', error);
            }
          }
        }
        update((s) => {
          const mounted = new Set(s.mounted);
          const sleeping = new Set(s.sleeping);
          for (const id of targets) {
            if (mounted.delete(id)) sleeping.add(id);
          }
          return { ...s, mounted, sleeping };
        });
      },
    }),
    [closeNow, moveToLayout, update, updatePanels, updateWs],
  );

  const confirmClose = useCallback(() => {
    if (pendingClose) closeNow(pendingClose);
    setPendingClose(null);
  }, [closeNow, pendingClose]);
  const cancelClose = useCallback(() => setPendingClose(null), []);

  return {
    ready, dragScope: source, restored, state, apps, api, commands, panels,
    pendingClose, confirmClose, cancelClose, ops, tab, holdsVersion,
  };
}

// --- contexts ------------------------------------------------------------------

const TabsContext = createContext<TabsController | null>(null);

export function TabsControllerProvider({ controller, children }: { controller: TabsController; children: ReactNode }) {
  return <TabsContext.Provider value={controller}>{children}</TabsContext.Provider>;
}

export function useTabsControllerContext(): TabsController | null {
  return useContext(TabsContext);
}

/** The TabsApi of the nearest TabArea or TabShell. */
export function useTabs(): TabsApi {
  const controller = useContext(TabsContext);
  if (!controller) throw new Error('useTabs() must be called inside a <TabArea> or <TabShell>');
  return controller.api;
}

/** Like useTabs, but returns null outside a TabArea. */
export function useOptionalTabs(): TabsApi | null {
  return useContext(TabsContext)?.api ?? null;
}

// --- useTab ------------------------------------------------------------------------

export interface TabHandle {
  instanceId: string;
  /** On screen right now. A rendering hint only (HUD-015 principle 3). */
  visible: boolean;
  /** Selected in the group that owns keyboard navigation. */
  active: boolean;
  /** HUD-016 §1. A mounted tab is only ever visible or hidden. */
  state: 'visible' | 'hidden';
  setTitle(title: string): void;
  /** null restores the app's glyph. */
  setIcon(url: string | null): void;
  setStatus(status: TabStatus | null): void;
  /** Unread count. Unread means badge > 0. */
  setBadge(count: number | null): void;
  params: unknown;
  setParams(params: unknown): void;
  /** Close this tab, e.g. after the user deleted its resource. */
  close(): void;
  /** Hold session work: closing asks first. Returns a release function. */
  holdWork(label: string): () => void;
  /** Runs when the tab is closed, and only then. */
  onClose(handler: () => void): () => void;
  /**
   * Keep this tab mounted while hidden, e.g. for typed text or a scroll
   * position you can't store in params. Closing stays safe (HUD-016 §4).
   * Returns a release function.
   */
  holdAwake(reason: string): () => void;
  /**
   * Runs before the tab sleeps (unmounts while hidden), and only then. Must be
   * synchronous. Save view state with setParams here; the tab wakes from params.
   * The tab is already hidden (display: none), so layout reads such as
   * scrollTop return 0: record those while the tab is visible.
   */
  onSleep(handler: () => void): () => void;
}

interface TabInstanceValue {
  instanceId: string;
  visible: boolean;
}

const TabInstanceContext = createContext<TabInstanceValue | null>(null);

export function TabInstanceProvider({ value, children }: { value: TabInstanceValue; children: ReactNode }) {
  return <TabInstanceContext.Provider value={value}>{children}</TabInstanceContext.Provider>;
}

const noop = () => {};

/**
 * The current tab. Outside a TabArea it still works: setTitle sets the
 * window title, and the strip-only calls do nothing (§7).
 */
export function useTab(): TabHandle {
  const controller = useContext(TabsContext);
  const instance = useContext(TabInstanceContext);
  const instanceId = instance?.instanceId ?? '';
  const visible = instance?.visible ?? true;
  const inTab = !!instance && !!controller;
  const layout = controller?.state.ws.layout;
  const active = !instance || !layout || findGroup(layout, layout.focusedGroup)?.active === instanceId;
  const tab = controller?.tab;
  const closeNow = controller?.ops.closeNow;
  const params = inTab ? tab!.instance(instanceId)?.params : undefined;

  // Callbacks depend only on the tab's identity, so effects that list them
  // (holdWork, onClose) do not re-run when visibility or params change.
  const actions = useMemo(() => {
    if (!inTab || !tab || !closeNow) {
      return {
        setTitle: (title: string) => {
          if (typeof document !== 'undefined') document.title = title;
        },
        setIcon: noop,
        setStatus: noop,
        setBadge: noop,
        setParams: noop,
        close: noop,
        holdWork: () => noop,
        onClose: () => noop,
        holdAwake: () => noop,
        onSleep: () => noop,
      } satisfies Omit<TabHandle, 'instanceId' | 'visible' | 'active' | 'state' | 'params'>;
    }
    return {
      setTitle: (title: string) => tab.setTitle(instanceId, title),
      setIcon: (icon: string | null) => tab.setMeta(instanceId, { icon }),
      setStatus: (status: TabStatus | null) => tab.setMeta(instanceId, { status }),
      setBadge: (badge: number | null) => tab.setMeta(instanceId, { badge }),
      setParams: (p: unknown) => tab.setParams(instanceId, p),
      close: () => closeNow(instanceId),
      holdWork: (label: string) => tab.holdWork(instanceId, label),
      onClose: (handler: () => void) => tab.onClose(instanceId, handler),
      holdAwake: (reason: string) => tab.holdAwake(instanceId, reason),
      onSleep: (handler: () => void) => tab.onSleep(instanceId, handler),
    } satisfies Omit<TabHandle, 'instanceId' | 'visible' | 'active' | 'state' | 'params'>;
  }, [closeNow, inTab, instanceId, tab]);

  return useMemo(
    () => ({ ...actions, instanceId, visible, active, state: visible ? ('visible' as const) : ('hidden' as const), params }),
    [actions, instanceId, params, visible, active],
  );
}

