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
import { flushSync } from 'react-dom';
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
import type { TabWindowIdentity, TabWindowTransfer } from '../../types/tabWindows';
import {
  activateTab,
  addTab,
  allGroups,
  cycleTab,
  detachMovedTab,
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
import { useTabWindowActions, useTabWindowConnection, type PrepareTabWindowDrop, type TabWindowActions, type TabWindowPlacement } from './tabWindows';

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
  /** Enable eligible app tabs to move among native windows in this workspace. */
  tabWindows?: boolean;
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
  windowTransfer: TabWindowActions | null;
  outgoingTabs: ReadonlySet<string>;
  windowFocus: { id: string; received: boolean } | null;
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
    onTransfer(instanceId: string, snapshot: () => unknown): () => void;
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
const TAB_RETURN_KEY = 'hudson.tabReturns.v1';
const TAB_HOME_ORDER_KEY = 'hudson.tabHomeOrder.v1';
const NO_OUTGOING_TABS: ReadonlySet<string> = new Set();

type DockBack = NonNullable<TabWindowTransfer['dockBack']>;

function tabReturnHints(ws: TabWorkspaceState): Record<string, DockBack> {
  const value = ws.hostState?.[TAB_RETURN_KEY];
  return value && typeof value === 'object' ? value as Record<string, DockBack> : {};
}

function withReturnHints(ws: TabWorkspaceState, hints: Record<string, DockBack>): TabWorkspaceState {
  const hostState = { ...ws.hostState };
  if (Object.keys(hints).length > 0) hostState[TAB_RETURN_KEY] = hints;
  else delete hostState[TAB_RETURN_KEY];
  return { ...ws, hostState };
}

type HomeStripOrder = { windowId: string; order: string[]; away: string[] };
type HomeOrders = Record<string, HomeStripOrder>;

function homeOrders(ws: TabWorkspaceState, windowId: string): HomeOrders {
  // The home store survives a restart. Old native windows and their
  // outstanding departures belong to the previous host lifetime.
  const value = ws.hostState?.[TAB_HOME_ORDER_KEY];
  if (!value || typeof value !== 'object') return {};
  const ids = (list: unknown) => Array.isArray(list) && list.every(id => typeof id === 'string');
  return Object.fromEntries(Object.entries(value as HomeOrders).filter(([, entry]) =>
    entry?.windowId === windowId && ids(entry.order) && ids(entry.away)));
}

function withHomeOrders(ws: TabWorkspaceState, orders: HomeOrders): TabWorkspaceState {
  const hostState = { ...ws.hostState };
  if (Object.keys(orders).length > 0) hostState[TAB_HOME_ORDER_KEY] = orders;
  else delete hostState[TAB_HOME_ORDER_KEY];
  return { ...ws, hostState };
}

function homeStripKey(groupId: string, dock?: TabDock): string {
  return dock ? `dock:${dock}` : `group:${groupId}`;
}

function reconcileHomeOrder(previous: HomeStripOrder | undefined, live: readonly string[]): string[] {
  if (!previous) return [...live];
  const present = new Set(live);
  const away = new Set(previous.away);
  const before = new Map<string, string[]>();
  let waiting: string[] = [];
  // Keep a run of away tabs anchored to the next live peer, and follow
  // the live ordering of those peers if the user has rearranged the strip.
  for (const id of previous.order) {
    if (present.has(id)) {
      if (waiting.length > 0) before.set(id, waiting);
      waiting = [];
    } else if (away.has(id)) {
      waiting.push(id);
    }
  }
  return [...live.flatMap(id => [...(before.get(id) ?? []), id]), ...waiting];
}

function recordHomeDepartures(ws: TabWorkspaceState, ids: ReadonlySet<string>, windowId: string): TabWorkspaceState {
  const orders = { ...homeOrders(ws, windowId) };
  for (const group of allGroups(ws.layout)) {
    const departing = group.tabs.filter(id => ids.has(id));
    if (!departing.length) continue;
    const key = homeStripKey(group.id, dockOf(ws.layout, group.id));
    const previous = orders[key];
    orders[key] = {
      windowId,
      order: reconcileHomeOrder(previous, group.tabs),
      away: [...new Set([...(previous?.away ?? []), ...departing])],
    };
  }
  return withHomeOrders(ws, orders);
}

function recordHomeReturns(ws: TabWorkspaceState, ids: ReadonlySet<string>, windowId: string): TabWorkspaceState {
  const orders = homeOrders(ws, windowId);
  if (!Object.keys(orders).length) return ws;
  const remaining: HomeOrders = {};
  for (const [key, order] of Object.entries(orders)) {
    const away = order.away.filter(id => !ids.has(id));
    if (away.length > 0) remaining[key] = { ...order, away };
  }
  return withHomeOrders(ws, remaining);
}

function dropTransferredTabs(ws: TabWorkspaceState, ids: ReadonlySet<string>): TabWorkspaceState {
  let layout = ws.layout;
  const hints = { ...tabReturnHints(ws) };
  for (const id of ids) {
    if (locateTab(layout, id)) layout = detachMovedTab(layout, id);
    delete hints[id];
  }
  return withReturnHints({ ...ws, layout, instances: ws.instances.filter(tab => !ids.has(tab.instanceId)) }, hints);
}

function transferGeneration(tab: AppInstance): number {
  const value = tab.transferGeneration;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

// A crash can leave both the prepared destination and the original tab on
// disk. Remove losers only after finding a surviving owner. A retired window
// is a backup for an interrupted return, never a window to reopen.
async function reconcileWindows(
  store: TabStore, key: TabStoreKey, identity: TabWindowIdentity, home: TabWorkspaceState | null,
  restore: (saved: TabWorkspaceState | null) => TabWorkspaceState | null, current: () => boolean, newId: NewId,
) {
  const { windowIds, owners, retiredWindowIds } = identity.recovery!;
  const retired = new Set(retiredWindowIds);
  const snapshots = new Map<string, TabWorkspaceState | null>([[identity.windowId, home]]);
  for (const windowId of windowIds) {
    if (!current()) return;
    if (windowId === key.windowId || snapshots.has(windowId)) throw new Error('Conflicting window storage keys');
    snapshots.set(windowId, restore(await store.load({ ...key, windowId })));
  }
  if (retired.has(identity.windowId) || [...retired].some(id => !snapshots.has(id))) {
    throw new Error('Conflicting retired windows');
  }
  const winner = new Map<string, string>();
  const closed = new Map<string, string>();
  for (const [windowId, ws] of snapshots) {
    if (!ws || retired.has(windowId)) continue;
    for (const { instanceId } of ws.instances) {
      if (!winner.has(instanceId) || owners[instanceId] === windowId) winner.set(instanceId, windowId);
    }
    for (const { instance } of ws.recentlyClosed) closed.set(instance.instanceId, windowId);
  }

  // Keep the old copy until a later cold load observes the transfer. A save
  // may resolve before Chromium has flushed localStorage to disk.
  const retained = new Set<string>();
  // A second detach/return can happen before the first backup is pruned.
  // A newer draft or explicit close supersedes the older backup.
  for (const windowId of [...retired].reverse()) {
    const child = snapshots.get(windowId);
    if (!child) continue;
    for (const { instance } of child.recentlyClosed) {
      if (!closed.has(instance.instanceId)) closed.set(instance.instanceId, windowId);
    }
    const survivors = new Map(child.instances.filter(tab =>
      !winner.has(tab.instanceId) && !closed.has(tab.instanceId)).map(tab => [tab.instanceId, tab]));
    // Two consecutive crashes can leave the original Home copy on disk
    // alongside a retired child that captured a newer draft on tear-off.
    // Keep the Home slot and selection. A tie belongs to the live copy.
    const replacements = new Map<string, AppInstance>();
    const byId = new Map(child.instances.map(tab => [tab.instanceId, tab]));
    for (const local of home?.instances ?? []) {
      const id = local.instanceId;
      const backup = byId.get(id);
      if (winner.get(id) === identity.windowId && !closed.has(id) && backup?.appId === local.appId &&
          transferGeneration(backup) > transferGeneration(local)) replacements.set(id, backup);
    }
    if (!survivors.size && !replacements.size) continue;
    retained.add(windowId);
    // A retained backup can also contain a tab closed in a newer window.
    // Keep that close record as long as it still suppresses a stale copy.
    for (const { instanceId } of child.instances) {
      const closedBy = closed.get(instanceId);
      if (closedBy && retired.has(closedBy)) retained.add(closedBy);
    }
    home ??= emptyTabState(newId);
    const orders = homeOrders(home, identity.windowId);
    const hints = tabReturnHints(child);
    let layout = home.layout;
    for (const id of allGroups(child.layout).flatMap(group => group.tabs)) {
      if (!survivors.has(id)) continue;
      const hint = hints[id];
      const back = hint?.windowId === identity.windowId && typeof hint.groupId === 'string' &&
        (hint.dock === undefined || hint.dock === 'right' || hint.dock === 'bottom') ? hint : undefined;
      const placement = transferPlacement(layout, homePlacement(layout, back, orders, id), false);
      if (!placement) throw new Error('Cannot restore a retired tab');
      layout = addTab(layout, id, placement, newId, { activate: false });
      winner.set(id, identity.windowId);
    }
    const active = findGroup(child.layout, child.layout.focusedGroup)?.active;
    if (!home.instances.length && active && survivors.has(active)) layout = activateTab(layout, active);
    const instances = home.instances.map(tab => replacements.get(tab.instanceId) ?? tab);
    instances.push(...survivors.values());
    home = recordHomeReturns({ ...home, layout, instances },
      new Set([...survivors.keys(), ...replacements.keys()]), identity.windowId);
  }

  // Home is first in the map. A failed Home write must leave every backup intact.
  snapshots.set(identity.windowId, home);
  const ids: string[] = [];
  for (const [id, ws] of snapshots) {
    if (!ws || retained.has(id)) continue;
    const lost = new Set(ws.instances.map(tab => tab.instanceId).filter(tab => winner.get(tab) !== id));
    const isHome = id === identity.windowId;
    const next = lost.size ? dropTransferredTabs(isHome ? recordHomeDepartures(ws, lost, id) : ws, lost) : ws;
    if (next !== ws || (isHome && retained.size)) {
      if (!current()) return;
      await store.save(isHome ? key : { ...key, windowId: id }, next);
    }
    if (isHome) home = next;
    else if (!retired.has(id) && next.instances.length) ids.push(id);
  }
  return { home, ids, retainRetiredWindowIds: [...retired].filter(id => retained.has(id)) };
}

// A reload can interrupt either renderer between a successful transfer and
// deletion of the other copy. Check the owner's store before dropping ours.
async function reconcileReload(
  store: TabStore, key: TabStoreKey, identity: TabWindowIdentity, homeStoreId: string, ws: TabWorkspaceState,
  restore: (saved: TabWorkspaceState | null) => TabWorkspaceState | null, current: () => boolean,
) {
  const owners = new Map(Object.entries(identity.liveOwners ?? {}));
  const checked = new Map<string, Set<string>>();
  const lost = new Set<string>();
  for (const { instanceId } of ws.instances) {
    const owner = owners.get(instanceId);
    if (!owner || owner === identity.windowId) continue;
    const windowId = owner === identity.homeWindowId ? homeStoreId : owner;
    if (windowId === key.windowId) throw new Error('Conflicting window storage keys');
    if (!checked.has(owner)) {
      if (!current()) return;
      const peer = restore(await store.load({ ...key, windowId }));
      checked.set(owner, new Set(peer?.instances.map(tab => tab.instanceId)));
    }
    if (checked.get(owner)?.has(instanceId)) lost.add(instanceId);
  }
  if (!lost.size) return ws;
  if (!current()) return;
  const next = dropTransferredTabs(identity.detached ? ws : recordHomeDepartures(ws, lost, identity.windowId), lost);
  await store.save(key, next);
  return next;
}

function transferPlacement(layout: TabLayoutSnapshot, drop: TabWindowPlacement, visible: boolean): LayoutPlacement | null {
  const { placement, before } = drop;
  if (placement.kind === 'dock') return placement;
  const group = findGroup(layout, placement.group);
  if (!group || (visible && !visibleGroups(layout).some(candidate => candidate.id === placement.group))) return null;
  if (placement.kind === 'split') return dockOf(layout, placement.group) ? null : placement;
  if (before === undefined) return placement;
  const index = before === null ? group.tabs.length : group.tabs.indexOf(before);
  return index === -1 ? null : { ...placement, index };
}

function homePlacement(layout: TabLayoutSnapshot, home: DockBack | undefined, orders: HomeOrders, id: string): TabWindowPlacement {
  const group = home && (findGroup(layout, home.groupId) ?? (home.dock && layout.docks[home.dock]?.group));
  const previous = home && orders[homeStripKey(home.groupId, home.dock)];
  if (previous?.away.includes(id) && (group || !home?.dock)) {
    const target = group ?? findGroup(layout, lastMainFocus(layout) ?? layout.focusedGroup);
    if (target) {
      const order = reconcileHomeOrder(previous, target.tabs);
      const before = order.slice(order.indexOf(id) + 1).find(peer => target.tabs.includes(peer)) ?? null;
      return { placement: { kind: 'group', group: target.id }, before };
    }
  }
  if (home && group) {
    const before = home.before === null || group.tabs.includes(home.before) ? home.before : undefined;
    return { placement: { kind: 'group', group: group.id, index: home.index }, before };
  }
  if (home?.dock) return { placement: { kind: 'dock', dock: home.dock } };
  return { placement: { kind: 'group', group: lastMainFocus(layout) ?? layout.focusedGroup } };
}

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

function adoptHold(holds: Map<string, Map<symbol, string>>, inherited: Map<string, Set<symbol>>, id: string, label: string, changed: () => void) {
  const tokens = inherited.get(id);
  const map = holds.get(id);
  if (tokens && map) {
    for (const [token, stored] of map) {
      if (stored !== label || !tokens.delete(token)) continue;
      map.delete(token);
      if (tokens.size === 0) inherited.delete(id);
      break;
    }
  }
  return addHold(holds, id, label, changed);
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
  const homeStoreId = options.storeKey?.windowId ?? 'main';
  const windows = useTabWindowConnection(options.tabWindows ?? false, workspaceId, store ? homeStoreId : undefined);
  const windowId = windows.identity?.detached ? windows.identity.windowId : homeStoreId;
  const newGroupId = options.newGroupId ?? defaultNewGroupId;
  const newInstanceId = options.newInstanceId ?? ((appId: string) => `${appId}-${shortId()}`);

  const apps = useMemo(() => new Map(appList.map((a) => [a.id, a])), [appList]);
  const [state, setState] = useState<ControllerState>(() => initialControllerState(newGroupId));
  // A -> B -> A starts a new load even if B never finished. Reset before
  // rendering children so they never see another workspace's tabs or dialog.
  const [source, setSource] = useState(() => ({ store, workspaceId, windowId, waiting: windows.waiting, identity: windows.identity, detached: !!windows.identity?.detached }));
  const [recovered, setRecovered] = useState<{ scope: object; ids: string[]; retainRetiredWindowIds: string[] }>();
  const [status, setStatus] = useState<'loading' | 'fresh' | 'restored'>(store ? 'loading' : 'fresh');
  const [pendingClose, setPendingClose] = useState<string | null>(null);
  if (source.store !== store || source.workspaceId !== workspaceId || source.windowId !== windowId ||
      source.waiting !== windows.waiting || source.identity !== windows.identity) {
    setSource({ store, workspaceId, windowId, waiting: windows.waiting, identity: windows.identity, detached: !!windows.identity?.detached });
    setState(initialControllerState(newGroupId));
    setStatus(store ? 'loading' : 'fresh');
    setPendingClose(null);
  }
  const ready = status !== 'loading' && !windows.waiting;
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
  const transferHandlersRef = useRef(new Map<string, () => unknown>());
  const inheritedHolds = useRef(new Map<string, Set<symbol>>());
  const outgoingTabs = useRef(new Map<object, Set<string>>());
  const [outgoingView, setOutgoingView] = useState<{ scope: object; ids: Set<string> } | null>(null);
  const setOutgoing = useCallback((scope: object, ids: Set<string> | null) => {
    setOutgoingView(previous => ids ? { scope, ids } : previous?.scope === scope ? null : previous);
  }, []);
  const incomingLayoutLock = useRef<object | null>(null);
  const saver = useRef<TabSaver | null>(null);
  const [windowFocus, setWindowFocus] = useState<{ scope: object; id: string; received: boolean } | null>(null);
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
    transferHandlersRef.current.clear();
    inheritedHolds.current.clear();
  }, [source]);

  /** Apply a change to the controller state; keeps the mounted set current. */
  const update = useCallback((fn: (s: ControllerState) => ControllerState) => {
    setState((prev) => {
      const next = fn(prev);
      if (next === prev) return prev;
      if (incomingLayoutLock.current === sourceRef.current && next.ws.layout !== prev.ws.layout) return prev;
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
      if (outgoingTabs.current.get(sourceRef.current)?.has(instanceId) || incomingLayoutLock.current === sourceRef.current) return;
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
      transferHandlersRef.current.delete(instanceId);
      inheritedHolds.current.delete(instanceId);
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
        const hints = { ...tabReturnHints(ws) };
        if (Object.prototype.hasOwnProperty.call(hints, instanceId)) {
          delete hints[instanceId];
          return withoutTab({ ...s, ws: withReturnHints(ws, hints) }, instanceId);
        }
        return withoutTab({ ...s, ws }, instanceId);
      });
    },
    [update],
  );

  const close = useCallback(
    (instanceId: string) => {
      if (outgoingTabs.current.get(sourceRef.current)?.has(instanceId) || incomingLayoutLock.current === sourceRef.current) return;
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
        if (outgoingTabs.current.get(sourceRef.current)?.has(instanceId)) return ws;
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
        if (outgoingTabs.current.get(sourceRef.current)?.has(instanceId)) return ws;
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

  const canTransfer = useCallback((id: string) => {
    const current = stateRef.current;
    const instance = current.ws.instances.find(tab => tab.instanceId === id);
    return !!instance && !!appsRef.current.get(instance.appId)?.tab?.transfer &&
      !current.tombstones.has(id) && !optsRef.current.pendingClose && !optsRef.current.panelsDisabled &&
      (!sourceRef.current.store || !!saver.current);
  }, []);

  const snapshotWindowTabs = useCallback((ids: string[] | undefined, identity: TabWindowIdentity) => {
    const { ws } = stateRef.current;
    if (optsRef.current.pendingClose || optsRef.current.panelsDisabled) return null;
    const result: TabWindowTransfer[] = [];
    for (const id of ids ?? allGroups(ws.layout).flatMap(group => group.tabs)) {
      const instance = ws.instances.find(tab => tab.instanceId === id);
      const loc = locateTab(ws.layout, id);
      if (!instance || !loc || !canTransfer(id)) return null;
      const capture = transferHandlersRef.current.get(id);
      try {
        const generation = transferGeneration(instance) + 1;
        if (!Number.isSafeInteger(generation)) return null;
        const params = capture ? capture() : instance.params;
        const dockBack = identity.detached ? tabReturnHints(ws)[id] : {
          windowId: identity.windowId,
          groupId: loc.group.id,
          before: loc.group.tabs[loc.index + 1] ?? null,
          index: loc.index,
          dock: loc.dock,
        };
        result.push(structuredClone({
          instance: { ...instance, params, transferGeneration: generation },
          holds: [...(holdsRef.current.get(id)?.values() ?? [])],
          awakeHolds: [...(awakeHoldsRef.current.get(id)?.values() ?? [])],
          dockBack,
        }));
      } catch {
        // A snapshot can refuse the move or contain an unavailable live value.
        return null;
      }
    }
    return result;
  }, [canTransfer]);

  const captureRelease = useCallback((identity: TabWindowIdentity) => {
    const origin = sourceRef.current;
    const originalSaver = saver.current;
    const key = { workspaceId: origin.workspaceId, windowId: origin.windowId };
    return async (tabs: TabWindowTransfer[]) => {
      const ids = new Set(tabs.map(tab => tab.instance.instanceId));
      const release = (ws: TabWorkspaceState) => dropTransferredTabs(origin.detached ? ws : recordHomeDepartures(ws, ids, identity.windowId), ids);
      const current = sourceRef.current;
      const sameWindow = current.store === origin.store && current.workspaceId === key.workspaceId && current.windowId === key.windowId;
      if (!sameWindow || (origin.store && !saver.current)) {
        // The move reserved these IDs in the origin workspace. Its saver may
        // already have disposed because the user opened a different workspace.
        if (origin.store) {
          await originalSaver?.flush();
          const persisted = await origin.store.load(key);
          if (persisted) await origin.store.save(key, release(persisted));
        }
        return false;
      }
      for (const id of ids) {
        closeHandlersRef.current.delete(id);
        sleepHandlersRef.current.delete(id);
        transferHandlersRef.current.delete(id);
        holdsRef.current.delete(id);
        awakeHoldsRef.current.delete(id);
        inheritedHolds.current.delete(id);
      }
      flushSync(() => {
        update(state => {
          let next = state;
          for (const id of ids) next = withoutTab(next, id);
          return { ...next, ws: release(next.ws) };
        });
        setHoldsVersion(version => version + 1);
      });
      const layout = stateRef.current.ws.layout;
      const id = findGroup(layout, layout.focusedGroup)?.active;
      if (id) setWindowFocus({ scope: current, id, received: false });
      await saver.current?.flush();
      return stateRef.current.ws.instances.length === 0;
    };
  }, [update]);

  const prepareWindowDrop = useCallback<PrepareTabWindowDrop>((event, identity, hitTest) => {
    const scope = sourceRef.current;
    if (scope.store && !saver.current) return null;
    const pointDrop = event.point ? hitTest?.(event.point) : undefined;
    if (event.point && !pointDrop) return null;
    const incoming = new Set(event.tabs.map(tab => tab.instance.instanceId));
    const plan = (ws: TabWorkspaceState) => {
      let layout = ws.layout;
      const orders = homeOrders(ws, identity.windowId);
      const ids = new Set(ws.instances.map(tab => tab.instanceId));
      if (!event.tabs.length || (pointDrop && event.tabs.length !== 1)) return null;
      for (const { instance, dockBack } of event.tabs) {
        if (ids.has(instance.instanceId) || !appsRef.current.get(instance.appId)?.tab?.transfer) return null;
        ids.add(instance.instanceId);
        const home = event.home && dockBack?.windowId === identity.windowId ? dockBack : undefined;
        const placement = transferPlacement(layout, pointDrop ?? homePlacement(layout, home, orders, instance.instanceId), !!pointDrop);
        if (!placement) return null;
        layout = addTab(layout, instance.instanceId, placement, optsRef.current.newGroupId);
      }
      return layout;
    };
    // Validate without mounting anything. Recheck the exact group and anchor when the host applies.
    if (optsRef.current.pendingClose || optsRef.current.panelsDisabled || !plan(stateRef.current.ws)) return null;
    return () => {
      if (sourceRef.current !== scope || optsRef.current.pendingClose || optsRef.current.panelsDisabled) return null;
      const before = stateRef.current.ws;
      const layout = plan(before);
      if (!layout) return null;
      incomingLayoutLock.current = scope;
      const targetSaver = saver.current;
      let imported = false;
      const commit = async () => {
        if (sourceRef.current !== scope || incomingLayoutLock.current !== scope) return false;
        const inherit = (id: string, labels: string[], to: Map<string, Map<symbol, string>>) => {
          if (!labels.length) return;
          const tokens = inheritedHolds.current.get(id) ?? new Set<symbol>();
          const added = new Map(labels.map(label => {
            const token = Symbol(label);
            tokens.add(token);
            return [token, label];
          }));
          to.set(id, added);
          inheritedHolds.current.set(id, tokens);
        };
        for (const { instance, holds, awakeHolds } of event.tabs) {
          inherit(instance.instanceId, holds, holdsRef.current);
          inherit(instance.instanceId, awakeHolds, awakeHoldsRef.current);
        }
        incomingLayoutLock.current = null;
        flushSync(() => {
          updateWs(ws => {
            const hints = { ...tabReturnHints(ws) };
            for (const { instance, dockBack } of event.tabs) {
              if (identity.detached && dockBack) hints[instance.instanceId] = dockBack;
            }
            const received = withReturnHints({ ...ws, layout, instances: [...ws.instances, ...event.tabs.map(tab => tab.instance)] }, hints);
            return event.home ? recordHomeReturns(received, incoming, identity.windowId) : received;
          });
          setHoldsVersion(version => version + 1);
        });
        imported = true;
        incomingLayoutLock.current = scope;
        return await targetSaver?.flush() ?? true;
      };
      return {
        commit,
        settle(committed, disconnected) {
          const locked = incomingLayoutLock.current === scope;
          if (locked) incomingLayoutLock.current = null;
          if (committed) {
            const id = event.tabs.at(-1)?.instance.instanceId;
            if (imported && id && !disconnected && sourceRef.current === scope) setWindowFocus({ scope, id, received: true });
            return;
          }
          if (!imported) return;
          const rollback = (ws: TabWorkspaceState) => {
            const restored = { ...dropTransferredTabs(ws, incoming), layout: before.layout };
            return event.home ? withHomeOrders(restored, homeOrders(before, identity.windowId)) : restored;
          };
          if (disconnected || sourceRef.current !== scope || (scope.store && !saver.current)) {
            if (scope.store) {
              const key = { workspaceId: scope.workspaceId, windowId: scope.windowId };
              const store = scope.store;
              void targetSaver?.flush().then(async () => {
                const persisted = await store.load(key);
                if (persisted) await store.save(key, rollback(persisted));
              }).catch(() => {});
            }
            return;
          }
          for (const id of incoming) {
            inheritedHolds.current.delete(id);
            holdsRef.current.delete(id);
            awakeHoldsRef.current.delete(id);
          }
          flushSync(() => {
            update(state => {
              let next = state;
              for (const id of incoming) next = withoutTab(next, id);
              return { ...next, ws: rollback(next.ws) };
            });
            setHoldsVersion(version => version + 1);
          });
          void targetSaver?.flush();
        },
      };
    };
  }, [update, updateWs]);

  const windowTransfer = useTabWindowActions(windows, {
    restoreWindowIds: recovered?.scope === source ? recovered.ids : undefined,
    retainRetiredWindowIds: recovered?.scope === source ? recovered.retainRetiredWindowIds : undefined,
    ready, scope: source, outgoing: outgoingTabs, setOutgoing, canMove: canTransfer,
    snapshot: snapshotWindowTabs, captureRelease, prepare: prepareWindowDrop,
  });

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
        case 'tabs.detach':
        case 'tabs.dock-back': {
          const returning = command === 'tabs.dock-back';
          if (!current || !windowTransfer?.canMove(current) || (returning && !windowTransfer.identity.detached)) return false;
          void windowTransfer.move(current, { kind: returning ? 'home' : 'new' });
          return true;
        }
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
    [close, focus, focusedTabId, move, open, reopen, updatePanels, updateWs, windowTransfer],
  );

  const commands = useMemo<CommandOption[]>(() => {
    const layout = state.ws.layout;
    const current = findGroup(layout, layout.focusedGroup)?.active;
    const source = current ? locateTab(layout, current) : undefined;
    const hasTab = !!source;
    const instance = state.ws.instances.find(tab => tab.instanceId === current);
    const transferable = !!windowTransfer && !!instance && !state.tombstones.has(instance.instanceId) && !!apps.get(instance.appId)?.tab?.transfer;
    const entries: Array<[id: string, label: string, enabled: boolean]> = [
      ['tabs.switch', 'Switch Tab…', !!onSwitch && tabs.length > 0],
      ['tabs.close', 'Close Tab', hasTab],
      ['tabs.reopen', 'Reopen Closed Tab', state.ws.recentlyClosed.length > 0],
      ['tabs.next', 'Next Tab', tabs.length > 1],
      ['tabs.previous', 'Previous Tab', tabs.length > 1],
      ['tabs.detach', 'Move Tab to New Window', transferable],
      ['tabs.dock-back', 'Dock Tab Back', transferable && !!windowTransfer?.identity.detached],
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
  }, [apps, onSwitch, runCommand, state.tombstones, state.ws.instances, state.ws.layout, state.ws.recentlyClosed.length, tabs.length, windowTransfer]);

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
      holdWork: (id, label) => adoptHold(holdsRef.current, inheritedHolds.current, id, label, () => setHoldsVersion((v) => v + 1)),
      onClose: (id, handler) => addHandler(closeHandlersRef.current, id, handler),
      holds: (id) => [...(holdsRef.current.get(id)?.values() ?? [])],
      holdAwake: (id, reason) => adoptHold(awakeHoldsRef.current, inheritedHolds.current, id, reason, () => setHoldsVersion((v) => v + 1)),
      onSleep: (id, handler) => addHandler(sleepHandlersRef.current, id, handler),
      onTransfer: (id, snapshot) => {
        transferHandlersRef.current.set(id, snapshot);
        return () => {
          if (transferHandlersRef.current.get(id) === snapshot) transferHandlersRef.current.delete(id);
        };
      },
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

  useEffect(() => {
    const { store, workspaceId, windowId } = source;
    if (!store || source.waiting) return;
    const key = { workspaceId, windowId };
    let cancelled = false;
    const load = async () => {
      let snapshot: ReturnType<typeof restoreTabState> | null = null;
      let hasChildren = false;
      const current = () => !cancelled && sourceRef.current === source;
      const restore = (saved: TabWorkspaceState | null) => {
        if (saved === null) return null;
        assertSupportedTabLayout(saved);
        if (!Array.isArray(saved?.instances)) throw new Error('Missing workspace instances');
        return restoreTabState(saved, appsRef.current, optsRef.current.newGroupId);
      };
      try {
        const saved = await store.load(key);
        if (!current()) return;
        snapshot = restore(saved);
        if (!source.detached && source.identity?.recovery) {
          const result = await reconcileWindows(store, key, source.identity, snapshot?.state ?? null,
            child => restore(child)?.state ?? null, current, optsRef.current.newGroupId);
          if (!current() || !result) return;
          snapshot = restore(result.home);
          hasChildren = !!result.ids.length;
          setRecovered({ scope: source, ids: result.ids, retainRetiredWindowIds: result.retainRetiredWindowIds });
        } else if (source.identity?.liveOwners && snapshot) {
          const state = await reconcileReload(store, key, source.identity, homeStoreId, snapshot.state,
            peer => restore(peer)?.state ?? null, current);
          if (!current() || !state) return;
          snapshot = restore(state);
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
      if (saver.current && !snapshot && !hasChildren && !early.length && !source.detached) {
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
  }, [source, homeStoreId, openInto, update]);

  // Memory-only controllers seed once.
  const seeded = useRef<typeof source | null>(null);
  useEffect(() => {
    if (source.store || source.waiting || source.detached || seeded.current === source) return;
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

  const flush = useCallback(() => { void saver.current?.flush(); }, []);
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
    ready, dragScope: source, restored, state, apps, api, commands, panels, windowTransfer,
    outgoingTabs: outgoingView?.scope === source ? outgoingView.ids : NO_OUTGOING_TABS,
    windowFocus: windowFocus?.scope === source ? windowFocus : null,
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
  /** Provide the latest params for a cross-window move. Throw to refuse the move. */
  onTransfer(snapshot: () => unknown): () => void;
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
        onTransfer: () => noop,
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
      onTransfer: (snapshot: () => unknown) => tab.onTransfer(instanceId, snapshot),
    } satisfies Omit<TabHandle, 'instanceId' | 'visible' | 'active' | 'state' | 'params'>;
  }, [closeNow, inTab, instanceId, tab]);

  return useMemo(
    () => ({ ...actions, instanceId, visible, active, state: visible ? ('visible' as const) : ('hidden' as const), params }),
    [actions, instanceId, params, visible, active],
  );
}

