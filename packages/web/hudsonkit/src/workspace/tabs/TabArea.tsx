'use client';

// ---------------------------------------------------------------------------
// <TabArea> (HUD-015 §2, §4–§10): a split tree of tab groups with docks.
//
// Tab content is rendered in one stable layer, keyed by instanceId and
// positioned over its group's box. Moving a tab between groups or into a
// dock therefore never remounts it: a terminal keeps its session and a web
// guest does not reload. Tabs mount on first view (lazy restore). A hidden
// tab stays mounted unless its app declares `tab.sleeps` and the HUD-016
// sleep policy unmounts it; it remounts from params when shown.
// ---------------------------------------------------------------------------
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import type { CommandOption } from '../../components/overlays/CommandPalette';
import { InstanceProvider } from '../../context/InstanceContext';
import { useCommandShortcuts } from '../../hooks/useCommandShortcuts';
import { createHudsonId } from '../../lib/id';
import { usePlatform } from '../../platform/PlatformContext';
import { activityKey, type ActivitySnapshot, type PlatformActivityBridge } from '../../types/activity';
import type { HudsonApp } from '../../types/app';
import type { TabWindowPoint } from '../../types/tabWindows';
import type { TabDock, TabGroupNode, TabLayoutNode, TabLayoutSnapshot, TabSplitNode } from '../../types/tabs';
import { AppSlotErrorBoundary } from '../shell/AppSlotErrorBoundary';
import { AppProviderStack } from '../shared/appHost';
import { useActivities } from './activities';
import { TabAreaUiContext, useTabAreaUi, type DropCue, type TabAreaUi } from './areaContext';
import {
  TabInstanceProvider,
  TabsControllerProvider,
  useTabsController,
  type TabsController,
  type TabsControllerOptions,
  type TabsHandle,
} from './controller';
import { Docks } from './Docks';
import { dockOf, findGroup, locateTab, mainGroups, visibleGroups, type LayoutPlacement, type SplitEdge } from './layout';
import type { AwakeClock, TabLifecycleOptions } from './lifecycle';
import { TabStrip } from './TabStrip';
import { useTabLifecycle } from './useTabLifecycle';
import type { TabWindowPlacement } from './tabWindows';
import { hasWorkspaceModal } from './workspaceCommands';
import { PANEL_COMMANDS } from './panels';

// --- key bindings ------------------------------------------------------------

/** Native defaults (§9). On the web an app opts in with `keyBindings`. */
export const DEFAULT_TAB_KEY_BINDINGS: Readonly<Record<string, string>> = {
  'tabs.close': 'Cmd+W',
  'tabs.reopen': 'Cmd+Shift+T',
  'tabs.next': 'Ctrl+Tab',
  'tabs.previous': 'Ctrl+Shift+Tab',
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`tabs.select.${i + 1}`, `Cmd+${i + 1}`])),
};
export const DEFAULT_TAB_COMPACT_BELOW = 640;

export interface TabAreaProps extends Omit<TabsControllerOptions, 'apps'> {
  apps: readonly HudsonApp[];
  ref?: Ref<TabsHandle>;
  /**
   * Bind tab keys in the page. Off by default on the web, where browsers
   * reserve ⌘W, ⌘1–9 and friends. `true` uses DEFAULT_TAB_KEY_BINDINGS; an
   * object overrides individual commands (an empty string unbinds one).
   * Ignored when a native command bridge is present: the host owns the keys.
   */
  keyBindings?: boolean | Partial<Record<string, string>>;
  /** Nest the apps' Providers. Turn off when the host already nests them. */
  nestProviders?: boolean;
  /** Shown in an empty main group. */
  emptyState?: ReactNode;
  /** Activity source; defaults to the platform adapter's. */
  activities?: PlatformActivityBridge;
  /** Extra controls at the end of each group's strip. */
  stripActions?: (groupId: string) => ReactNode;
  /** Width below which one group shows at a time. Default 640. */
  compactBelow?: number;
  /** Sleep policy for tabs whose app declares `tab.sleeps` (HUD-016 §3). */
  lifecycle?: TabLifecycleOptions;
  /** Injected for tests: the awake clock the sleep policy reads. */
  lifecycleClock?: AwakeClock;
  className?: string;
}

/** A self-contained tab area: owns its controller. */
export function TabArea({ apps, ref, nestProviders = true, ...props }: TabAreaProps) {
  const controller = useTabsController({ apps, ...props });
  useImperativeHandle(ref, () => controller.api, [controller.api]);
  const view = <TabAreaView controller={controller} {...props} />;
  return nestProviders ? <AppProviderStack apps={apps}>{view}</AppProviderStack> : view;
}

export interface TabAreaViewProps
  extends Pick<
    TabAreaProps,
    'keyBindings' | 'emptyState' | 'activities' | 'stripActions' | 'compactBelow' | 'lifecycle' | 'lifecycleClock' | 'className'
  > {
  controller: TabsController;
  /** The shell preserves the keyboard owner across palette mode changes. */
  paletteFocus?: 'open' | 'commit' | 'app' | 'cancel';
  /** Base compact groups on the shell width when it has independent panels. */
  compactWidth?: number;
  /** Cover the surrounding shell panels during close confirmation. */
  shellCloseOverlay?: boolean;
}

/** Renders a controller. TabShell uses this with a controller it owns. */
export function TabAreaView({
  controller,
  paletteFocus,
  compactWidth,
  shellCloseOverlay,
  keyBindings = false,
  emptyState,
  activities: activityBridge,
  stripActions,
  compactBelow = DEFAULT_TAB_COMPACT_BELOW,
  lifecycle,
  lifecycleClock,
  className,
}: TabAreaViewProps) {
  const platform = usePlatform();
  const rootRef = useRef<HTMLDivElement>(null);
  const measuredWidth = useElementWidth(rootRef, compactWidth === undefined);
  const width = compactWidth ?? measuredWidth;
  const compact = width > 0 && width < compactBelow;
  const activities = useActivities(activityBridge);
  const { state, apps, api } = controller;
  const layout = state.ws.layout;

  // --- group boxes -------------------------------------------------------------
  const bodies = useRef(new Map<string, HTMLElement>());
  const [rects, setRects] = useState<ReadonlyMap<string, GroupBounds>>(new Map());
  const measure = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const origin = root.getBoundingClientRect();
    const next = new Map<string, GroupBounds>();
    for (const [id, el] of bodies.current) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      // Exact sub-pixel boxes: rounding can cover half of a 1px divider.
      const rect = { left: r.left - origin.left, top: r.top - origin.top, width: r.width, height: r.height };
      next.set(id, { rect, active: el.dataset.activeTab });
    }
    setRects((prev) => (sameRects(prev, next) ? prev : next));
  }, []);
  const observer = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    observer.current = ro;
    if (rootRef.current) ro.observe(rootRef.current);
    bodies.current.forEach((el) => ro.observe(el));
    return () => {
      ro.disconnect();
      observer.current = null;
    };
  }, [measure]);
  const registerBody = useCallback(
    (groupId: string, el: HTMLElement | null) => {
      const prev = bodies.current.get(groupId);
      if (prev === el) return;
      if (prev) observer.current?.unobserve(prev);
      if (el) {
        bodies.current.set(groupId, el);
        observer.current?.observe(el);
      } else {
        bodies.current.delete(groupId);
      }
    },
    [],
  );
  // Layout changes can move a box without resizing it, which ResizeObserver
  // misses, so re-measure after every commit. measure() bails out when
  // nothing moved, so this settles in one extra render at most.
  useLayoutEffect(() => measure());
  const drag = useTabDrag(controller, rootRef, paletteFocus === 'open' || !!controller.pendingClose, compact, rects);

  // --- activities ----------------------------------------------------------------
  const activityFor = useCallback(
    (instanceId: string): ActivitySnapshot | null => {
      if (activities.size === 0) return null;
      const instance = controller.tab.instance(instanceId);
      const fn = instance ? apps.get(instance.appId)?.tab?.activityRef : undefined;
      if (!instance || !fn) return null;
      try {
        const ref = fn(instance.params);
        return ref ? activities.get(activityKey(ref)) ?? null : null;
      } catch {
        return null;
      }
    },
    [activities, apps, controller.tab],
  );

  // --- commands: native bridge, or opt-in page bindings ------------------------------
  const runCommand = api.runCommand;
  const flush = api.flush;
  useEffect(() => {
    const bridge = platform.commands;
    if (!bridge) return;
    return bridge.subscribe((command, args) => {
      if (command === 'app.quit' || command === 'app.will-quit') flush();
      else if (command === 'palette.toggle' || command === 'tabs.switch' || command === 'settings.open') runCommand(command, args);
      else if (command.startsWith('tabs.') && paletteFocus !== 'open') runCommand(command, args);
      else if (PANEL_COMMANDS.some(({ id }) => id === command) && paletteFocus !== 'open' && !hasWorkspaceModal()) runCommand(command, args);
    });
  }, [flush, platform.commands, runCommand, paletteFocus]);

  const bindings = useMemo<CommandOption[]>(() => {
    if (!keyBindings || platform.commands) return [];
    const map = { ...DEFAULT_TAB_KEY_BINDINGS, ...(keyBindings === true ? {} : keyBindings) };
    return Object.entries(map)
      .filter(([id, chord]) => !!chord && !PANEL_COMMANDS.some(panel => panel.id === id))
      .map(([id, chord]) => ({ id, label: id, shortcut: chord, action: () => runCommand(id) }));
  }, [keyBindings, platform.commands, runCommand]);
  useCommandShortcuts(bindings, { enabled: bindings.length > 0 && !controller.pendingClose && paletteFocus !== 'open' });

  // On the web, held session work gets the browser's leave prompt (§7).
  const heldWork = api.heldWork;
  useEffect(() => {
    if (platform.commands) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (heldWork().length === 0) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [heldWork, platform.commands]);

  const ui: TabAreaUi = { controller, registerBody, ...drag, compact, activities, activityFor, emptyState };

  // In compact mode only the focused group is shown.
  const focusedGroupId = findGroup(layout, layout.focusedGroup) ? layout.focusedGroup : mainGroups(layout)[0]!.id;
  const shownGroups = compact
    ? new Set([focusedGroupId])
    : new Set(visibleGroups(layout).map((g) => g.id));

  // --- sleep policy (HUD-016) ------------------------------------------------------
  const visibleIds = new Set<string>();
  for (const id of shownGroups) {
    const active = findGroup(layout, id)?.active;
    if (active && state.mounted.has(active)) visibleIds.add(active);
  }
  const focusedTab = useCallback(() => {
    const el = typeof document === 'undefined' ? null : document.activeElement;
    const panel = el instanceof Element ? el.closest('[data-tab-panel]') : null;
    return panel && rootRef.current?.contains(panel) ? panel.getAttribute('data-tab-panel') : null;
  }, []);
  useTabLifecycle({ controller, visibleIds, options: lifecycle, focusedTab, clock: lifecycleClock });

  // Restore once, after the selected panel has a box. A delayed store read
  // must never take the cursor from an editor or an already focused guest.
  const restoredFocus = useRef(false);
  const selectedId = findGroup(layout, focusedGroupId)?.active;
  const measured = rects.has(focusedGroupId);
  useLayoutEffect(() => {
    if (!controller.restored) {
      restoredFocus.current = false;
      return;
    }
    const root = rootRef.current;
    if (!root || restoredFocus.current) return;
    const doc = root.ownerDocument;
    if (!selectedId || doc.activeElement !== doc.body || controller.pendingClose || paletteFocus === 'open') {
      restoredFocus.current = true;
      return;
    }
    if (!measured) return;
    restoredFocus.current = true;
    return focusPanel(root, selectedId, false);
  }, [controller.restored, controller.pendingClose, paletteFocus, selectedId, measured]);

  const appliedWindowFocus = useRef<TabsController['windowFocus']>(null);
  useLayoutEffect(() => {
    const move = controller.windowFocus;
    const root = rootRef.current;
    if (!move || !root || appliedWindowFocus.current === move || !measured) return;
    appliedWindowFocus.current = move;
    if (move.id !== selectedId || controller.pendingClose || paletteFocus === 'open' || hasWorkspaceModal()) return;
    const { activeElement, body } = root.ownerDocument;
    if (activeElement === body || (move.received && activeElement?.closest('[data-tab-area]') === root)) {
      return focusPanel(root, move.id, false);
    }
  }, [controller.windowFocus, controller.pendingClose, paletteFocus, selectedId, measured]);

  // Capture before the palette focuses its input. A switch between search
  // and commands keeps the original owner. Wait for a newly opened dock's
  // first measurement before handing the keyboard to its destination.
  const paletteOrigin = useRef<{
    element: Element | null;
    group: string;
    tab: string | null | undefined;
    hadConfirmation: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const doc = root.ownerDocument;
    if (paletteFocus === 'open') {
      paletteOrigin.current ??= {
        element: doc.activeElement, group: focusedGroupId, tab: selectedId, hadConfirmation: false,
      };
      return;
    }
    const origin = paletteOrigin.current;
    if (!origin) return;
    if (controller.pendingClose) {
      origin.hadConfirmation = true;
      return;
    }
    paletteOrigin.current = null;
    if (doc.activeElement !== doc.body) return;
    const previous = origin.element;
    // An app action can navigate while leaving the old split visible.
    // Restoring that editor would silently reactivate the wrong group.
    const stayed = origin.group === focusedGroupId && origin.tab === selectedId;
    const returnToOrigin = paletteFocus === 'cancel' || (stayed && (paletteFocus === 'app' || origin.hadConfirmation));
    if (returnToOrigin && previous instanceof HTMLElement &&
        previous !== doc.body && previous.isConnected && !previous.closest('[inert], [hidden], [aria-hidden="true"]')) {
      previous.dataset.hudsonReturningFocus = '';
      try {
        previous.focus({ preventScroll: true });
      } finally {
        delete previous.dataset.hudsonReturningFocus;
      }
      if (doc.activeElement !== doc.body) return;
    }
    if (!selectedId) return;
    if (!measured) {
      paletteOrigin.current = origin;
      return;
    }
    return focusPanel(root, selectedId, true);
  }, [paletteFocus, controller.pendingClose, focusedGroupId, selectedId, measured]);

  // Listen for a real close while a tab or its pane owns focus. A move may
  // also remove the button from the DOM, but never runs onClose.
  const returnFocus = useRef<ReturnType<typeof closeOrigin> | null>(null);
  const unwatchClose = useRef<() => void>(undefined);
  const stopWatching = useCallback(() => {
    unwatchClose.current?.();
    unwatchClose.current = undefined;
  }, []);
  useLayoutEffect(() => stopWatching, [stopWatching]);
  const watchTabFocus = (e: React.FocusEvent<HTMLDivElement>) => {
    stopWatching();
    const origin = closeOrigin(e.currentTarget, e.target);
    if (!origin.tabId) return;
    unwatchClose.current = controller.tab.onClose(origin.tabId, () => {
      if (origin.element === origin.element.ownerDocument.activeElement) returnFocus.current = origin;
    });
  };

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const element = root.ownerDocument.activeElement;
    if (controller.pendingClose) {
      // Record the origin before CloseConfirm moves focus to Cancel.
      if (element instanceof HTMLElement) returnFocus.current ??= closeOrigin(root, element);
      return;
    }
    const origin = returnFocus.current;
    returnFocus.current = null;
    // A pane or another control may already have claimed focus.
    if (!origin || element !== root.ownerDocument.body) return;
    if (origin.element.isConnected) {
      origin.element.focus();
    } else if (origin.tabId) {
      const group = (origin.groupId && findGroup(layout, origin.groupId)) || findGroup(layout, focusedGroupId);
      if (group?.active) focusTabButton(root, group.active);
    }
  }, [controller.pendingClose, layout, focusedGroupId]);

  return (
    <TabsControllerProvider controller={controller}>
      <TabAreaUiContext.Provider value={ui}>
        <div
          ref={rootRef}
          data-tab-area=""
          onFocusCapture={watchTabFocus}
          onBlurCapture={stopWatching}
          onPointerMove={drag.movePointer}
          onPointerUp={drag.endPointer}
          onPointerCancel={drag.cancelPointer}
          onLostPointerCapture={drag.cancelPointer}
          onClickCapture={drag.suppressDragClick}
          className={`relative h-full w-full min-h-0 min-w-0 overflow-hidden bg-background ${className ?? ''}`}
        >
          {!controller.ready ? null : compact ? (
            <CompactGroup groupId={focusedGroupId} />
          ) : (
            <Docks
              right={dockSlot(controller, 'right', stripActions)}
              bottom={dockSlot(controller, 'bottom', stripActions)}
            >
              <NodeView node={layout.root} stripActions={stripActions} />
            </Docks>
          )}

          {controller.ready && <ContentLayer rects={rects} shownGroups={shownGroups} />}
          {drag.dragging && <DropLayer key={drag.dragging} rects={rects} shownGroups={shownGroups} />}
          {controller.pendingClose && <CloseConfirm shellOverlay={shellCloseOverlay} />}
        </div>
      </TabAreaUiContext.Provider>
    </TabsControllerProvider>
  );
}

function dockSlot(controller: TabsController, dock: TabDock, stripActions?: (groupId: string) => ReactNode) {
  const d = controller.state.ws.layout.docks[dock];
  if (!d) return undefined;
  return {
    visible: d.visible,
    size: d.size,
    label: dock === 'right' ? 'Right dock' : 'Bottom dock',
    onSizeChange: (size: number) => controller.ops.setDockSize(dock, size),
    content: <GroupView group={d.group} stripActions={stripActions} />,
  };
}

// --- tree --------------------------------------------------------------------------

function NodeView({ node, stripActions }: { node: TabLayoutNode; stripActions?: (groupId: string) => ReactNode }) {
  if (node.type === 'group') return <GroupView group={node} stripActions={stripActions} />;
  return <SplitView node={node} stripActions={stripActions} />;
}

const DIVIDER_STYLE: CSSProperties = { backgroundColor: 'var(--hud-chrome-border, oklch(var(--border) / 0.8))' };

const MIN_SPLIT_SHARE = 0.08;

function SplitView({ node, stripActions }: { node: TabSplitNode; stripActions?: (groupId: string) => ReactNode }) {
  const { controller } = useTabAreaUi();
  const containerRef = useRef<HTMLDivElement>(null);
  const childRefs = useRef<Array<HTMLDivElement | null>>([]);
  const row = node.direction === 'row';

  const onDividerDown = (index: number) => (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const container = containerRef.current;
    if (!container) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const rect = container.getBoundingClientRect();
    const extent = row ? rect.width : rect.height;
    const start = row ? e.clientX : e.clientY;
    const sizes = [...node.sizes];
    const pair = sizes[index]! + sizes[index + 1]!;
    let live = sizes;
    const move = (ev: globalThis.PointerEvent) => {
      const delta = ((row ? ev.clientX : ev.clientY) - start) / extent;
      const a = Math.max(MIN_SPLIT_SHARE, Math.min(pair - MIN_SPLIT_SHARE, sizes[index]! + delta));
      live = [...sizes];
      live[index] = a;
      live[index + 1] = pair - a;
      childRefs.current[index]?.style.setProperty('flex-grow', String(live[index]));
      childRefs.current[index + 1]?.style.setProperty('flex-grow', String(live[index + 1]));
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      if (live !== sizes) controller.ops.setSizes(node.id, live);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  const onDividerKey = (index: number) => (e: React.KeyboardEvent) => {
    const back = row ? 'ArrowLeft' : 'ArrowUp';
    const fwd = row ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== back && e.key !== fwd) return;
    e.preventDefault();
    const sizes = [...node.sizes];
    const pair = sizes[index]! + sizes[index + 1]!;
    const a = Math.max(MIN_SPLIT_SHARE, Math.min(pair - MIN_SPLIT_SHARE, sizes[index]! + (e.key === fwd ? 0.02 : -0.02)));
    sizes[index] = a;
    sizes[index + 1] = pair - a;
    controller.ops.setSizes(node.id, sizes);
  };

  return (
    <div ref={containerRef} className={`flex h-full w-full min-h-0 min-w-0 ${row ? 'flex-row' : 'flex-col'}`}>
      {node.children.map((child, i) => (
        <SplitChild
          key={child.id}
          index={i}
          last={i === node.children.length - 1}
          row={row}
          size={node.sizes[i] ?? 1}
          childRef={(el) => {
            childRefs.current[i] = el;
          }}
          onDividerDown={onDividerDown(i)}
          onDividerKey={onDividerKey(i)}
          onEqualise={() => controller.ops.equalise(node.id)}
        >
          <NodeView node={child} stripActions={stripActions} />
        </SplitChild>
      ))}
    </div>
  );
}

function SplitChild({
  children,
  index,
  last,
  row,
  size,
  childRef,
  onDividerDown,
  onDividerKey,
  onEqualise,
}: {
  children: ReactNode;
  index: number;
  last: boolean;
  row: boolean;
  size: number;
  childRef: (el: HTMLDivElement | null) => void;
  onDividerDown: (e: PointerEvent<HTMLDivElement>) => void;
  onDividerKey: (e: React.KeyboardEvent) => void;
  onEqualise: () => void;
}) {
  return (
    <>
      <div ref={childRef} className="relative min-h-0 min-w-0" style={{ flexGrow: size, flexShrink: 1, flexBasis: 0 }}>
        {children}
      </div>
      {!last && (
        <div
          role="separator"
          aria-label={`Resize split ${index + 1}`}
          aria-orientation={row ? 'vertical' : 'horizontal'}
          aria-valuenow={Math.round(size * 100)}
          tabIndex={0}
          onPointerDown={onDividerDown}
          onKeyDown={onDividerKey}
          onDoubleClick={onEqualise}
          className={`group relative z-10 shrink-0 outline-none ${row ? 'w-px cursor-col-resize' : 'h-px cursor-row-resize'}`}
          style={DIVIDER_STYLE}
        >
          <span
            aria-hidden
            className={`absolute ${row ? '-left-1 -right-1 inset-y-0' : '-top-1 -bottom-1 inset-x-0'} transition-colors group-hover:bg-accent/40 group-focus-visible:bg-accent/60`}
          />
        </div>
      )}
    </>
  );
}

function GroupView({ group, stripActions }: { group: TabGroupNode; stripActions?: (groupId: string) => ReactNode }) {
  const ui = useTabAreaUi();
  const layout = ui.controller.state.ws.layout;
  const focused = layout.focusedGroup === group.id;
  return (
    <div data-tab-group={group.id} className="flex h-full w-full min-h-0 min-w-0 flex-col">
      <TabStrip group={group} focused={focused} actions={stripActions?.(group.id)} />
      <GroupBody groupId={group.id} active={group.active} empty={group.tabs.length === 0} />
    </div>
  );
}

function CompactGroup({ groupId }: { groupId: string }) {
  const { controller } = useTabAreaUi();
  return (
    <div data-tab-group={groupId} className="flex h-full w-full min-h-0 min-w-0 flex-col">
      <TabStrip group={null} focused />
      <GroupBody groupId={groupId} active={findGroup(controller.state.ws.layout, groupId)?.active ?? null} empty={false} />
    </div>
  );
}

function GroupBody({ groupId, active, empty }: { groupId: string; active: string | null; empty: boolean }) {
  const ui = useTabAreaUi();
  const { registerBody } = ui;
  const ref = useCallback((el: HTMLDivElement | null) => registerBody(groupId, el), [groupId, registerBody]);
  return (
    <div
      ref={ref}
      data-active-tab={active ?? undefined}
      className="relative min-h-0 min-w-0 flex-1"
      onPointerDown={() => ui.controller.ops.focusGroup(groupId)}
    >
      {empty && (
        <div className="absolute inset-0 flex items-center justify-center p-6 text-center font-mono text-[11px] text-muted-foreground">
          {ui.emptyState ?? 'No tabs open'}
        </div>
      )}
    </div>
  );
}

// --- content layer -------------------------------------------------------------------

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface GroupBounds {
  rect: Rect;
  active?: string;
}

function focusTabButton(root: HTMLElement, id: string) {
  const buttons = root.querySelectorAll<HTMLElement>('[data-tab-id][aria-selected="true"]');
  const button = Array.from(buttons).find((b) => b.dataset.tabId === id && b.closest('[data-tab-area]') === root);
  button?.focus();
  return button;
}

export function restoreTabAreaFocus(root: HTMLElement, active: string) {
  focusPanel(root, active, false, false);
}

function focusPanel(root: HTMLElement, active: string, command: boolean, wait = true) {
  const doc = root.ownerDocument;
  const panel = Array.from(root.querySelectorAll<HTMLElement>('[data-tab-panel]')).find(
    (p) => p.dataset.tabPanel === active && !p.hidden && p.closest('[data-tab-area]') === root,
  );
  const selectors = command
    ? ['[data-hudson-command-focus]', '[data-hudson-restore-focus]']
    : ['[data-hudson-restore-focus]'];
  const focusMarked = () => {
    const before = doc.activeElement;
    for (const selector of selectors) {
      const target = panel?.querySelector<HTMLElement>(selector);
      if (target && target.closest('[data-tab-area]') === root && !target.closest('[inert], [hidden], [aria-hidden="true"]')) {
        target.focus({ preventScroll: true });
        if (doc.activeElement !== before) return true;
      }
    }
    return false;
  };
  if (focusMarked()) return;
  const fallback = focusTabButton(root, active);
  if (!wait || !panel || typeof MutationObserver === 'undefined') return;

  // A measured panel can still be showing its Suspense fallback. Hand off
  // once when the target mounts, unless the user has already taken control.
  const waiting = () => doc.activeElement === fallback || doc.activeElement === doc.body;
  if (!waiting()) return;
  const events = new AbortController();
  const observer = new MutationObserver(() => {
    if (!panel.isConnected || panel.hidden || !waiting() || focusMarked()) stop();
  });
  function stop() {
    observer.disconnect();
    events.abort();
  }
  observer.observe(panel, {
    subtree: true, childList: true,
    attributeFilter: ['data-hudson-command-focus', 'data-hudson-restore-focus', 'disabled', 'hidden', 'inert', 'aria-hidden'],
  });
  for (const event of ['focusin', 'keydown', 'pointerdown', 'beforeinput']) {
    doc.addEventListener(event, stop, { capture: true, signal: events.signal });
  }
  return stop;
}

function sameRects(a: ReadonlyMap<string, GroupBounds>, b: ReadonlyMap<string, GroupBounds>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, { rect: r, active }] of b) {
    const previous = a.get(k);
    if (!previous || active !== previous.active) return false;
    const p = previous.rect;
    const near = (x: number, y: number) => Math.abs(x - y) < 0.25;
    if (!near(p.left, r.left) || !near(p.top, r.top) || !near(p.width, r.width) || !near(p.height, r.height)) return false;
  }
  return true;
}

function ContentLayer({ rects, shownGroups }: { rects: ReadonlyMap<string, GroupBounds>; shownGroups: ReadonlySet<string> }) {
  const { controller } = useTabAreaUi();
  const { state, apps } = controller;
  const layout = state.ws.layout;
  // Keep an already visible editor or guest displayed until a new destination measures.
  const previous = new Map([...rects.values()].map(({ active, rect }) => [active, rect]));
  return (
    <div className="pointer-events-none absolute inset-0">
      {/* Stable order and keys: a tab's element never moves, so it never remounts. */}
      {state.ws.instances.map((instance) => {
        if (!state.mounted.has(instance.instanceId)) return null;
        const loc = locateTab(layout, instance.instanceId);
        if (!loc) return null;
        const groupShown = shownGroups.has(loc.group.id);
        const rect = rects.get(loc.group.id)?.rect ?? previous.get(instance.instanceId);
        const visible = groupShown && loc.group.active === instance.instanceId && !!rect;
        const app = apps.get(instance.appId);
        const tombstone = state.tombstones.get(instance.instanceId) ?? (app ? undefined : 'unknown-app');
        return (
          <div
            key={instance.instanceId}
            role="tabpanel"
            aria-label={instance.title || app?.name}
            data-tab-panel={instance.instanceId}
            inert={controller.outgoingTabs.has(instance.instanceId)}
            hidden={!visible}
            className="pointer-events-auto absolute overflow-hidden"
            style={visible ? rect : undefined}
            onPointerDownCapture={() => controller.ops.focusGroup(loc.group.id)}
            onFocusCapture={() => controller.ops.focusGroup(loc.group.id)}
          >
            <TabPanelContent
              instanceId={instance.instanceId}
              appId={instance.appId}
              visible={visible}
              app={app}
              tombstone={tombstone}
              title={instance.title || app?.name || instance.appId}
              onClose={controller.ops.closeNow}
            />
          </div>
        );
      })}
    </div>
  );
}

/** One tab's providers and content. Memoised context so useTab() stays stable. */
function TabPanelContent({
  instanceId,
  appId,
  visible,
  app,
  tombstone,
  title,
  onClose,
}: {
  instanceId: string;
  appId: string;
  visible: boolean;
  app: HudsonApp | undefined;
  tombstone: string | undefined;
  title: string;
  onClose: (instanceId: string) => void;
}) {
  const value = useMemo(() => ({ instanceId, visible }), [instanceId, visible]);
  return (
    <InstanceProvider instanceId={instanceId} appId={appId}>
      <TabInstanceProvider value={value}>
        {app && !tombstone ? (
          <AppSlotErrorBoundary appName={app.name} slotName="Content">
            <app.slots.Content />
          </AppSlotErrorBoundary>
        ) : (
          <Tombstone title={title} reason={tombstone ?? 'unknown-app'} onClose={() => onClose(instanceId)} />
        )}
      </TabInstanceProvider>
    </InstanceProvider>
  );
}

function Tombstone({ title, reason, onClose }: { title: string; reason: string; onClose: () => void }) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center font-mono">
      <div className="text-[12px] text-foreground">{title}</div>
      <div className="max-w-[32ch] text-[11px] leading-relaxed text-muted-foreground">
        {reason === 'params-rejected'
          ? 'This tab was saved by an older version and can’t be restored.'
          : 'The app for this tab isn’t available here.'}
      </div>
      <button
        type="button"
        onClick={onClose}
        className="rounded border border-input px-2.5 py-1 text-[11px] text-muted-foreground hover:border-ring/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Close tab
      </button>
    </div>
  );
}

// --- drag and drop -------------------------------------------------------------------

type TabDrag = {
  instanceId: string;
  origin: { group: string; scope?: object };
  mime: string;
  source: HTMLElement;
  previousFocus: Element | null;
  dispose(): void;
};

type WindowDragCandidate = {
  drag: TabDrag;
  pointer: number;
  hover(point: TabWindowPoint | null): void;
  start: TabWindowPoint;
  last?: { point: TabWindowPoint; target: PointDrop | null };
};

function useTabDrag(
  controller: TabsController,
  rootRef: React.RefObject<HTMLDivElement | null>,
  blocked: boolean,
  compact: boolean,
  rects: ReadonlyMap<string, GroupBounds>,
) {
  const [displayed, setDisplayed] = useState<TabDrag | null>(null);
  const [dropCue, setDropCue] = useState<{ mime: string; cue: DropCue } | null>(null);
  const current = useRef<TabDrag | null>(null);
  const candidate = useRef<WindowDragCandidate | null>(null);
  const suppressClick = useRef<HTMLElement | null>(null);
  const handoff = useRef<{ tab: string; element: Element | null; editor: HTMLElement | null } | null>(null);
  const { layout } = controller.state.ws;
  const { dragScope, ready, windowTransfer } = controller;
  const valid = useCallback((drag: TabDrag) => {
    if (blocked || compact || !ready || drag.origin.scope !== dragScope) return false;
    const loc = locateTab(layout, drag.instanceId);
    return loc?.group.id === drag.origin.group && (!loc.dock || !!layout.docks[loc.dock]?.visible);
  }, [blocked, compact, dragScope, layout, ready]);

  // Remote previews have no drag payload. Use the receiver’s own geometry
  // and the same hit test as the final transfer.
  const [external, setExternal] = useState<{ scope: typeof dragScope; cue: DropCue } | null>(null);
  const incoming = !blocked && !displayed && windowTransfer && external && external.scope === dragScope
    ? external.cue : null;
  useLayoutEffect(() => {
    const resolve = (point: TabWindowPoint) => {
      const root = rootRef.current;
      if (!root || blocked || hasWorkspaceModal()) return null;
      return pointDrop(root, layout, rects, point, compact);
    };
    return windowTransfer?.setHitTest(resolve, point => {
      const cue = point && resolve(point)?.cue;
      setExternal(previous => {
        if (!cue) return null;
        if (previous && previous.scope === dragScope && sameDropCue(previous.cue, cue)) return previous;
        return { scope: dragScope, cue };
      });
    });
  }, [blocked, compact, dragScope, layout, rects, rootRef, windowTransfer]);

  const clear = useCallback(() => {
    const drag = current.current ?? candidate.current?.drag;
    current.current = null;
    candidate.current = null;
    drag?.dispose();
  }, []);
  const finish = () => {
    clear();
    setDisplayed(null);
    setDropCue(null);
  };
  const cancel = () => {
    const drag = current.current;
    finish();
    if (drag) restoreDragFocus(drag);
  };
  const restoreDragFocus = (drag: TabDrag) => {
    const { source, previousFocus } = drag;
    const doc = source.ownerDocument;
    if (doc.activeElement !== doc.body && !source.contains(doc.activeElement)) return;
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected &&
        !previousFocus.closest('[hidden], [inert], [aria-hidden="true"]')) {
      previousFocus.focus({ preventScroll: true });
    }
  };
  const shown = displayed && valid(displayed) ? displayed : null;
  if (displayed && !shown) setDisplayed(null);
  useLayoutEffect(() => {
    const drag = current.current;
    if (drag && (!valid(drag) || !drag.source.isConnected)) {
      clear();
      queueMicrotask(() => setDisplayed(latest => latest === drag ? null : latest));
    }
  }, [clear, valid]);
  useLayoutEffect(() => clear, [clear]);

  useLayoutEffect(() => {
    const move = handoff.current;
    const root = rootRef.current;
    if (!move || !root) return;
    if (!blocked && findGroup(layout, layout.focusedGroup)?.active === move.tab && !rects.has(layout.focusedGroup)) return;
    handoff.current = null;
    if (blocked || findGroup(layout, layout.focusedGroup)?.active !== move.tab) return;
    const doc = root.ownerDocument;
    const active = doc.activeElement;
    if (active !== doc.body && active !== move.element) return;
    if (move.editor?.isConnected && !move.editor.closest('[hidden], [inert], [aria-hidden="true"]')) {
      if (active !== move.editor) move.editor.focus({ preventScroll: true });
      if (doc.activeElement === move.editor) return;
    }
    focusTabButton(root, move.tab);
  }, [blocked, layout, rects, rootRef]);

  const matchingDrag = (event: DragEvent) => {
    const drag = current.current;
    if (!drag || !valid(drag) || !drag.source.isConnected || hasWorkspaceModal()) return null;
    const area = (event.target as Element).closest('[data-tab-area]');
    return area === rootRef.current && Array.from(event.dataTransfer.types).includes(drag.mime) ? drag : null;
  };

  const showDropCue = (cue: DropCue | null) => {
    const mime = current.current?.mime;
    setDropCue(previous => {
      if (!cue || !mime) return null;
      if (previous?.mime === mime && sameDropCue(previous.cue, cue)) return previous;
      return { mime, cue };
    });
  };

  const moveLocal = (drag: TabDrag, placement: LayoutPlacement, before?: string | null) => {
    finish();
    const doc = drag.source.ownerDocument;
    const element = doc.activeElement;
    const ownsEditor = (target: Element | null): target is HTMLElement => {
      const panel = target?.closest<HTMLElement>('[data-tab-panel]');
      return target instanceof HTMLElement && panel?.dataset.tabPanel === drag.instanceId &&
        panel.closest('[data-tab-area]') === rootRef.current;
    };
    if (element === doc.body || drag.source.contains(element) || ownsEditor(element)) {
      const editor = ownsEditor(element) ? element : ownsEditor(drag.previousFocus) ? drag.previousFocus : null;
      handoff.current = { tab: drag.instanceId, element, editor };
    }
    controller.ops.moveTo(drag.instanceId, placement, { ...drag.origin, before });
  };

  const finishPointer = (event: PointerEvent, aborted: boolean) => {
    const pending = candidate.current;
    if (!pending || pending.pointer !== event.pointerId) return;
    const { drag } = pending;
    if (current.current !== drag) {
      candidate.current = null;
      drag.dispose();
      return;
    }
    if (aborted || !valid(drag) || hasWorkspaceModal()) {
      cancel();
      return;
    }
    const root = rootRef.current;
    if (!root) return cancel();
    const point = { x: event.clientX, y: event.clientY };
    if (!inRect(root.getBoundingClientRect(), point)) {
      finish();
      void windowTransfer?.move(drag.instanceId, { kind: 'point', x: event.screenX, y: event.screenY }).then(moved => {
        if (!moved) restoreDragFocus(drag);
      });
      return;
    }
    const same = pending.last?.point.x === point.x && pending.last.point.y === point.y;
    const target = same ? pending.last?.target : pointDrop(root, layout, rects, point, compact, drag.instanceId);
    if (!target || (target.placement.kind === 'group' && target.before != null && !findGroup(layout, target.placement.group)?.tabs.includes(target.before))) {
      cancel();
      return;
    }
    moveLocal(drag, target.placement, target.before);
  };

  return {
    dragging: shown?.mime ?? (incoming ? 'external' : null),
    dropCue: shown && dropCue?.mime === shown.mime ? dropCue.cue : incoming,
    showDropCue,
    leaveDropCue(kind: DropCue['kind'], target: string) {
      setDropCue(previous => previous?.cue.kind === kind && previous.cue.target === target ? null : previous);
    },
    startDrag(event: DragEvent<HTMLElement>, instanceId: string, groupId: string, previousFocus?: Element | null) {
      const loc = locateTab(layout, instanceId);
      if (!loc || loc.group.id !== groupId || blocked || compact || !ready || hasWorkspaceModal()) {
        event.preventDefault();
        return;
      }
      clear();
      const source = event.currentTarget;
      const doc = source.ownerDocument;
      const mime = `application/x-hudson-tab.${createHudsonId('', 32)}`;
      event.dataTransfer.setData(mime, instanceId);
      event.dataTransfer.effectAllowed = 'move';
      event.stopPropagation();
      const events = new AbortController();
      const drag: TabDrag = {
        instanceId,
        origin: { group: groupId, scope: dragScope },
        mime,
        source,
        previousFocus: previousFocus ?? doc.activeElement,
        dispose() {
          clearTimeout(timer);
          unwatchClose();
          events.abort();
        },
      };
      current.current = drag;
      // Mutating the source strip during native dragstart can cancel the browser drag.
      const timer = setTimeout(() => {
        if (current.current === drag) setDisplayed(drag);
      }, 0);
      const unwatchClose = controller.tab.onClose(instanceId, finish);
      doc.defaultView?.addEventListener('blur', finish, { signal: events.signal });
      doc.addEventListener('keydown', (key) => {
        if (key.key === 'Escape') cancel();
      }, { capture: true, signal: events.signal });
    },
    startWindowDrag(event: PointerEvent<HTMLElement>, instanceId: string, groupId: string) {
      if (event.button !== 0 || event.pointerType === 'touch' || blocked || compact ||
          !windowTransfer?.canMove(instanceId) || hasWorkspaceModal()) return;
      clear();
      suppressClick.current = null;
      const source = event.currentTarget;
      const doc = source.ownerDocument;
      const pointer = event.pointerId;
      const events = new AbortController();
      // Coalesce desktop coordinates to one message per frame. A clear
      // must supersede queued motion even when no more frames are painted.
      let frame: number | undefined;
      let latest: TabWindowPoint | null = null;
      let hovering = false;
      const hover = (point: TabWindowPoint | null) => {
        latest = point;
        if (!point) {
          if (frame !== undefined) cancelAnimationFrame(frame);
          frame = undefined;
          if (hovering) windowTransfer.hover(null);
          hovering = false;
        } else if (frame === undefined) {
          frame = requestAnimationFrame(() => {
            frame = undefined;
            hovering = true;
            windowTransfer.hover(latest);
          });
        }
      };
      const drag: TabDrag = {
        instanceId,
        origin: { group: groupId, scope: dragScope },
        mime: createHudsonId('tab-pointer-', 12),
        source,
        previousFocus: doc.activeElement,
        dispose() {
          events.abort();
          hover(null);
          unwatchClose();
          if (source.hasPointerCapture?.(pointer)) source.releasePointerCapture(pointer);
        },
      };
      const stop = () => {
        if (current.current === drag) cancel();
        else if (candidate.current?.drag === drag) {
          candidate.current = null;
          drag.dispose();
        }
      };
      const unwatchClose = controller.tab.onClose(instanceId, stop);
      candidate.current = { drag, pointer, hover, start: { x: event.clientX, y: event.clientY } };
      try { source.setPointerCapture?.(pointer); } catch { stop(); }
      doc.addEventListener('keydown', key => {
        if (key.key !== 'Escape') return;
        stop();
      }, { capture: true, signal: events.signal });
      doc.defaultView?.addEventListener('blur', stop, { signal: events.signal });
    },
    movePointer(event: PointerEvent) {
      const pending = candidate.current;
      const root = rootRef.current;
      if (!pending || pending.pointer !== event.pointerId || !root) return;
      const { drag, start } = pending;
      if (!valid(drag) || hasWorkspaceModal()) return finishPointer(event, true);
      const point = { x: event.clientX, y: event.clientY };
      if (current.current !== drag) {
        if (Math.max(Math.abs(point.x - start.x), Math.abs(point.y - start.y)) <= 4) return;
        current.current = drag;
        suppressClick.current = drag.source;
        setDisplayed(drag);
      }
      event.preventDefault();
      const inside = inRect(root.getBoundingClientRect(), point);
      pending.hover(inside ? null : { x: event.screenX, y: event.screenY });
      const target = inside ? pointDrop(root, layout, rects, point, compact, drag.instanceId) : null;
      pending.last = { point, target };
      showDropCue(target?.cue ?? null);
    },
    endPointer: (event: PointerEvent) => finishPointer(event, false),
    cancelPointer: (event: PointerEvent) => finishPointer(event, true),
    suppressDragClick(event: React.MouseEvent) {
      const source = suppressClick.current;
      if (!source || !source.contains(event.target as Node) || event.detail === 0) return;
      suppressClick.current = null;
      event.preventDefault();
      event.stopPropagation();
    },
    draggedTab(event: DragEvent) {
      return matchingDrag(event);
    },
    dropTab(event: DragEvent, placement: LayoutPlacement | null, before?: string | null) {
      const drag = matchingDrag(event);
      if (!drag || event.dataTransfer.getData(drag.mime) !== drag.instanceId) return;
      event.preventDefault();
      event.stopPropagation();
      if (!placement) {
        cancel();
        return;
      }
      moveLocal(drag, placement, before);
    },
    endDrag(event: DragEvent<HTMLElement>) {
      const drag = current.current;
      if (drag?.source === event.currentTarget) cancel();
    },
  };
}

function sameDropCue(a: DropCue, b: DropCue): boolean {
  if (a.target !== b.target) return false;
  if (a.kind === 'strip') return b.kind === 'strip' && a.before === b.before;
  if (a.kind === 'group') return b.kind === 'group' && a.edge === b.edge;
  return b.kind === 'dock';
}

const EDGE_SHARE = 0.25;
const DOCK_TARGET_PX = 28;

function dropEdge(e: DragEvent<HTMLElement>): SplitEdge | 'center' {
  return edgeAt(e.currentTarget.getBoundingClientRect(), { x: e.clientX, y: e.clientY });
}

function edgeAt(r: Rect, point: TabWindowPoint): SplitEdge | 'center' {
  const x = (point.x - r.left) / r.width;
  const y = (point.y - r.top) / r.height;
  const d = { left: x, right: 1 - x, top: y, bottom: 1 - y };
  const [edge, dist] = (Object.entries(d) as Array<[SplitEdge, number]>).sort((a, b) => a[1] - b[1])[0]!;
  return dist < EDGE_SHARE ? edge : 'center';
}

type PointDrop = TabWindowPlacement & { cue: DropCue };

function inRect(rect: Rect, { x, y }: TabWindowPoint): boolean {
  return x >= rect.left && y >= rect.top && x < rect.left + rect.width && y < rect.top + rect.height;
}

function pointDrop(
  root: HTMLElement, layout: TabLayoutSnapshot, rects: ReadonlyMap<string, GroupBounds>,
  point: TabWindowPoint, compact: boolean, instanceId?: string,
): PointDrop | null {
  const bounds = root.getBoundingClientRect();
  if (!inRect(bounds, point)) return null;
  const hit = root.ownerDocument.elementFromPoint?.(point.x, point.y);
  if (hit && hit.closest('[data-tab-area]') !== root) return null;

  if (!compact) {
    const left = bounds.left + bounds.width - DOCK_TARGET_PX;
    const top = bounds.top + bounds.height - DOCK_TARGET_PX;
    const dock = !layout.docks.bottom?.visible && point.y >= top ? 'bottom'
      : !layout.docks.right?.visible && point.x >= left && point.y >= bounds.top + 32 ? 'right' : null;
    if (dock) return { placement: { kind: 'dock', dock }, cue: { kind: 'dock', target: dock } };
  }

  for (const strip of root.querySelectorAll<HTMLElement>('[data-tab-strip-drop-target]')) {
    if (strip.closest('[data-tab-area]') !== root || !inRect(strip.getBoundingClientRect(), point)) continue;
    const groupId = strip.dataset.tabStripDropTarget;
    const group = groupId && findGroup(layout, groupId);
    if (!group) continue;
    let before: string | null = null;
    for (const header of strip.querySelectorAll<HTMLElement>('[data-tab-id]')) {
      const id = header.dataset.tabId;
      const rect = header.getBoundingClientRect();
      if (id && id !== instanceId && point.x < rect.left + rect.width / 2) {
        before = id;
        break;
      }
    }
    const current = instanceId ? group.tabs.indexOf(instanceId) : -1;
    if (current !== -1 && (group.tabs[current + 1] ?? null) === before) return null;
    return { placement: { kind: 'group', group: group.id }, before, cue: { kind: 'strip', target: group.id, before } };
  }

  const source = instanceId ? locateTab(layout, instanceId)?.group : undefined;
  for (const [group, { rect }] of rects) {
    if (!findGroup(layout, group) || (compact && group !== layout.focusedGroup)) continue;
    const absolute = { ...rect, left: rect.left + bounds.left, top: rect.top + bounds.top };
    if (!inRect(absolute, point)) continue;
    const edge = compact || dockOf(layout, group) ? 'center' : edgeAt(absolute, point);
    if (source?.id === group && (edge === 'center' || source.tabs.length === 1)) return null;
    const placement: LayoutPlacement = edge === 'center' ? { kind: 'group', group } : { kind: 'split', group, edge };
    return { placement, cue: { kind: 'group', target: group, edge } };
  }
  return null;
}

function previewStyle(edge: SplitEdge | 'center'): React.CSSProperties {
  switch (edge) {
    case 'left':
      return { left: 0, top: 0, bottom: 0, width: '50%' };
    case 'right':
      return { right: 0, top: 0, bottom: 0, width: '50%' };
    case 'top':
      return { left: 0, right: 0, top: 0, height: '50%' };
    case 'bottom':
      return { left: 0, right: 0, bottom: 0, height: '50%' };
    default:
      return { inset: 0 };
  }
}

function DropLayer({ rects, shownGroups }: { rects: ReadonlyMap<string, GroupBounds>; shownGroups: ReadonlySet<string> }) {
  const ui = useTabAreaUi();
  const layout = ui.controller.state.ws.layout;
  const cue = ui.dropCue;
  const groups = [...shownGroups].filter((id) => rects.has(id));
  const docksMissing = (['right', 'bottom'] as const).filter((d) => !layout.docks[d]?.visible);

  return (
    <div className="pointer-events-none absolute inset-0 z-20" aria-hidden="true">
      {groups.map((groupId) => {
        const { rect } = rects.get(groupId)!;
        const isDock = !!dockOf(layout, groupId);
        const zone = cue?.kind === 'group' && cue.target === groupId ? cue : null;
        const placementAt = (e: DragEvent<HTMLElement>, instanceId: string): LayoutPlacement | null => {
          const edge = isDock ? 'center' : dropEdge(e);
          const source = locateTab(layout, instanceId)?.group;
          if (source?.id === groupId && (edge === 'center' || source.tabs.length === 1)) return null;
          if (edge === 'center') return { kind: 'group', group: groupId };
          return { kind: 'split', group: groupId, edge };
        };
        return (
          <div
            key={groupId}
            data-tab-drop-group={groupId}
            className="pointer-events-auto absolute"
            style={rect}
            onDragOver={(e) => {
              const id = ui.draggedTab(e)?.instanceId;
              if (!id) return;
              const placement = placementAt(e, id);
              if (!placement) {
                ui.showDropCue(null);
                return;
              }
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              ui.showDropCue({ kind: 'group', target: groupId, edge: placement.kind === 'split' ? placement.edge : 'center' });
            }}
            onDragLeave={() => ui.leaveDropCue('group', groupId)}
            onDrop={(e) => {
              const id = ui.draggedTab(e)?.instanceId;
              if (id) ui.dropTab(e, placementAt(e, id));
            }}
          >
            {zone && (
              <div
                data-tab-drop-preview={zone.edge}
                className="pointer-events-none absolute rounded-sm border border-accent/60 bg-accent/10 transition-all duration-100"
                style={previewStyle(zone.edge)}
              />
            )}
          </div>
        );
      })}
      {docksMissing.map((dock) => {
        const active = cue?.kind === 'dock' && cue.target === dock;
        const style: React.CSSProperties =
          dock === 'right'
            ? { right: 0, top: '2rem', bottom: docksMissing.includes('bottom') ? DOCK_TARGET_PX : 0, width: DOCK_TARGET_PX }
            : { left: 0, right: 0, bottom: 0, height: DOCK_TARGET_PX, maxHeight: 'calc(100% - 2rem)' };
        return (
          <div
            key={dock}
            data-tab-dock-target={dock}
            data-drop-active={active ? '' : undefined}
            className={`pointer-events-auto absolute flex items-center justify-center border-accent/50 font-mono text-[9px] uppercase tracking-[0.14em] transition-colors ${
              dock === 'right' ? 'border-l' : 'border-t'
            } ${active ? 'bg-accent/15 text-accent' : 'bg-background/70 text-muted-foreground'}`}
            style={style}
            onDragOver={(e) => {
              if (!ui.draggedTab(e)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              ui.showDropCue({ kind: 'dock', target: dock });
            }}
            onDragLeave={() => ui.leaveDropCue('dock', dock)}
            onDrop={(e) => ui.dropTab(e, { kind: 'dock', dock })}
          >
            <span className={`pointer-events-none ${dock === 'right' ? '[writing-mode:vertical-rl]' : ''}`}>{dock} dock</span>
          </div>
        );
      })}
    </div>
  );
}

// --- close confirmation (§7) -----------------------------------------------------------

function closeOrigin(root: HTMLElement, element: HTMLElement) {
  const owner = element.closest<HTMLElement>('[role="tab"][data-tab-id], [data-tab-panel]');
  const tabId = owner?.closest('[data-tab-area]') === root ? owner.dataset.tabId ?? owner.dataset.tabPanel : undefined;
  // Panels live outside the group tree. Their focus follows the focused group.
  const groupId = owner?.closest<HTMLElement>('[data-tab-group]')?.dataset.tabGroup;
  return { element, tabId, groupId };
}

function CloseConfirm({ shellOverlay }: { shellOverlay?: boolean }) {
  const { controller } = useTabAreaUi();
  const id = controller.pendingClose!;
  const summary = controller.api.tabs.find((t) => t.instanceId === id);
  const holds = controller.tab.holds(id);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { cancelClose, confirmClose } = controller;
  useEffect(() => cancelRef.current?.focus(), []);
  // The tab may vanish, or its work may finish, while we ask.
  useEffect(() => {
    if (!summary) cancelClose();
    else if (holds.length === 0) confirmClose();
  }, [cancelClose, confirmClose, holds.length, summary]);
  if (!summary || holds.length === 0) return null;
  const title = summary.title;
  return (
    <div
      className={`${shellOverlay ? 'fixed' : 'absolute'} inset-0 z-30 flex items-center justify-center bg-background/60 backdrop-blur-[2px]`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          controller.cancelClose();
        }
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="hud-tab-close-title"
        aria-describedby="hud-tab-close-body"
        className="w-[min(360px,calc(100%-32px))] rounded-md border bg-card p-4 font-mono shadow-lg"
        style={{ borderColor: 'var(--hud-chrome-border, oklch(var(--border)))' }}
      >
        <div id="hud-tab-close-title" className="text-[12px] text-foreground">
          Close “{title}”?
        </div>
        <div id="hud-tab-close-body" className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
          {holds.length === 1 ? `${holds[0]} will stop.` : `This will stop: ${holds.join(', ')}.`}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={controller.cancelClose}
            className="rounded border border-input px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={controller.confirmClose}
            className="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-1 text-[11px] text-destructive hover:bg-destructive/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Close tab
          </button>
        </div>
      </div>
    </div>
  );
}

// --- utils -------------------------------------------------------------------------------

function useElementWidth(ref: React.RefObject<HTMLElement | null>, enabled: boolean): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [enabled, ref]);
  return width;
}
