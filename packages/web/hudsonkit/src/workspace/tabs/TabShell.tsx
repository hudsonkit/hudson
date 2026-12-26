'use client';

// ---------------------------------------------------------------------------
// <TabShell> (HUD-015 §2): Hudson chrome (navigation bar, status bar,
// command palette) around a TabArea, for a HudsonWorkspace. The focused
// tab's app drives the chrome, the way the focused window does in
// WorkspaceShell.
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { HudMenu, type HudMenuEntry } from '../../components/behaviors/HudMenu';
import NavigationBar from '../../components/chrome/NavigationBar';
import StatusBar from '../../components/chrome/StatusBar';
import CommandPalette, { type CommandOption } from '../../components/overlays/CommandPalette';
import { detectApplePlatform, parseShortcut } from '../../hooks/useCommandShortcuts';
import { Command, PanelBottom, PanelLeftOpen, PanelRightOpen, Plus, Settings } from '../../icons';
import { usePlatform } from '../../platform/PlatformContext';
import type { WorkspaceShortcuts } from '../../platform/workspaceShortcuts';
import { usePlatformLayout } from '../../platform/usePlatformLayout';
import { HudsonThemeScript, ThemeProvider, useOptionalTheme, type HudsonTemplate, type HudsonTheme } from '../../theme';
import { activityKey, type ActivityRef, type PlatformActivityBridge } from '../../types/activity';
import type { HudsonApp } from '../../types/app';
import type { OpenTabPlacement, OpenTabRequest, TabCycleScope, TabSelectTarget, TabStore } from '../../types/tabs';
import type { HudsonWorkspace } from '../../types/workspace';
import { AppProviderStack, useAppHooks, type AppHookData } from '../shared/appHost';
import { WorkspaceSettings } from '../settings/WorkspaceSettings';
import { useWorkspaceShortcuts } from '../settings/useWorkspaceShortcuts';
import { ActivityIndicator, type ActivityKindLabel } from './ActivityIndicator';
import { TabsControllerProvider, useTabsController, type TabsHandle } from './controller';
import { dockOf, findGroup, mainGroups, visibleGroups } from './layout';
import { createLocalTabStore } from './store';
import type { TabLifecycleOptions } from './lifecycle';
import { DEFAULT_TAB_COMPACT_BELOW, restoreTabAreaFocus, TabAreaView } from './TabArea';
import { hasWorkspaceModal, WORKSPACE_SETTINGS_COMMAND, workspacePanelShortcut, workspaceShortcut } from './workspaceCommands';
import { PANEL_COMMANDS, WORKSPACE_PANEL_COMMANDS_CHANNEL, type PanelId } from './panels';
import {
  WorkspacePanels, availableWorkspacePanels, fitWorkspacePanels, panelNames, tabAreaPanelFloor, useWorkspacePanelBounds,
  type TabShellPanels,
} from './WorkspacePanels';

export interface TabShellProps {
  workspace: HudsonWorkspace;
  /** Where tabs persist. Default: localStorage. Electron passes a file store. */
  store?: TabStore | null;
  /** One layout per window. Default 'main'. */
  windowId?: string;
  /** Allow opted-in app tabs to move across native workspace windows. */
  tabWindows?: boolean;
  /** Tabs to open on first run. Default: one per `defaultActivatedAppIds` (or the first app). */
  initialTabs?: ReadonlyArray<OpenTabRequest & { placement?: OpenTabPlacement }>;
  selectTarget?: TabSelectTarget;
  cycleScope?: TabCycleScope;
  keyBindings?: boolean | Partial<Record<string, string>>;
  ref?: Ref<TabsHandle>;
  /** Navigation bar title. Default: the workspace name. */
  title?: string;
  emptyState?: ReactNode;
  /** Shell-owned content for the sidebar, inspector or bottom panel. */
  panels?: TabShellPanels;
  /** Activity source; defaults to the platform adapter's. */
  activities?: PlatformActivityBridge;
  /** Words for the status-bar activity summary, e.g. `{ playback: 'playing' }`. */
  activityLabels?: Readonly<Record<string, ActivityKindLabel>>;
  /** Sleep policy for tabs whose app declares `tab.sleeps` (HUD-016 §3). */
  lifecycle?: TabLifecycleOptions;
  managedTheme?: boolean;
  defaultTheme?: HudsonTheme;
  defaultTemplate?: HudsonTemplate;
}

interface ProviderRuntime {
  visible: ReadonlySet<string>;
  focused: string | null;
}

export function TabShell({ managedTheme = true, defaultTheme = 'system', defaultTemplate = 'hudson', ...props }: TabShellProps) {
  const theme = useOptionalTheme();
  const apps = useMemo(() => props.workspace.apps.map((c) => c.app), [props.workspace.apps]);
  const [runtime, setRuntime] = useState<ProviderRuntime>({ visible: new Set(), focused: null });

  const content = (
    <AppProviderStack
      apps={apps}
      state={(app) => ({ visible: runtime.visible.has(app.id), focused: runtime.focused === app.id })}
    >
      <TabShellInner {...props} apps={apps} onRuntime={setRuntime} />
    </AppProviderStack>
  );

  if (!managedTheme || theme) return content;
  return (
    <>
      <HudsonThemeScript defaultTheme={defaultTheme} defaultTemplate={defaultTemplate} />
      <ThemeProvider defaultTheme={defaultTheme} defaultTemplate={defaultTemplate}>
        {content}
      </ThemeProvider>
    </>
  );
}

const subscribePlatform = () => () => {};
const serverPlatform = () => false;
const noPanels = new Set<PanelId>();
const panelIcons = { sidebar: PanelLeftOpen, inspector: PanelRightOpen, bottom: PanelBottom };

type Palette = 'commands' | 'tabs' | 'settings' | 'cancel' | 'commit' | 'app';

function TabShellInner({
  workspace,
  apps,
  store,
  windowId,
  tabWindows,
  initialTabs,
  selectTarget,
  cycleScope,
  keyBindings,
  ref,
  title,
  emptyState,
  panels: panelContents,
  activities,
  activityLabels,
  lifecycle,
  onRuntime,
}: Omit<TabShellProps, 'managedTheme' | 'defaultTheme' | 'defaultTemplate'> & {
  apps: readonly HudsonApp[];
  onRuntime: (next: ProviderRuntime) => void;
}) {
  const platform = usePlatform();
  const { navTotalHeight } = usePlatformLayout();
  const settings = useWorkspaceShortcuts();
  const apple = useSyncExternalStore(subscribePlatform, detectApplePlatform, serverPlatform);
  const explicit = !platform.commands && typeof keyBindings === 'object' ? keyBindings : undefined;
  const shortcuts = settings.shortcuts;
  const keepPrint = !platform.commands && platform.isSSR && !keyBindings && shortcuts['tabs.switch'] === 'Mod+P';
  const paletteKey = explicit?.['palette.toggle'] ?? shortcuts['palette.toggle'];
  const searchKey = explicit?.['tabs.switch'] ?? (keepPrint ? '' : shortcuts['tabs.switch']);
  const settingsKey = explicit?.['settings.open'] ?? WORKSPACE_SETTINGS_COMMAND.shortcut;
  const format = useCallback((key: string) => apple
    ? key.replace(/^Mod\+/, '⌘').replace('Alt+', '⌥').replace('Shift+', '⇧')
    : key.replace(/^Mod\+/, 'Ctrl+'), [apple]);
  const settingsLabel = format(settingsKey);
  const searchLabel = format(searchKey);
  const [palette, setPalette] = useState<Palette>('cancel');
  const mode = palette === 'commands' || palette === 'tabs' ? palette : null;
  const shellRoot = useRef<HTMLDivElement>(null);
  const panelIdPrefix = useId();
  const constrainedDescriptionId = `${panelIdPrefix}-constrained`;
  const { rootRef: panelRoot, bounds: panelBounds } = useWorkspacePanelBounds();
  const availablePanels = useCallback((appId: string | undefined) =>
    availableWorkspacePanels(apps.find(app => app.id === appId), panelContents), [apps, panelContents]);
  const hasPanels = !!availablePanels(undefined).size || apps.some(app => availablePanels(app.id).size > 0);
  const defaultStore = useMemo(() => createLocalTabStore(), []);
  const seed = useMemo(
    () =>
      initialTabs ??
      (workspace.defaultActivatedAppIds?.length ? workspace.defaultActivatedAppIds : apps.slice(0, 1).map((a) => a.id)).map(
        (appId) => ({ appId }),
      ),
    [apps, initialTabs, workspace.defaultActivatedAppIds],
  );

  const controller = useTabsController({
    apps,
    store: store === null ? undefined : (store ?? defaultStore),
    storeKey: { workspaceId: workspace.id, windowId },
    tabWindows,
    initialTabs: seed,
    selectTarget,
    cycleScope,
    onOpenSettings: () => setPalette('settings'),
    onSwitch: () => setPalette(current => current === 'settings' ? current : 'tabs'),
    onTogglePalette: () => setPalette(current => current === 'settings' ? current : current === 'commands' ? 'cancel' : 'commands'),
    availablePanels: hasPanels ? availablePanels : undefined,
    panelsDisabled: palette === 'settings',
  });
  useImperativeHandle(ref, () => controller.api, [controller.api]);

  // Bridge: every app's hooks, in a stable order (they run inside all Providers).
  // eslint-disable-next-line react-hooks/rules-of-hooks -- `apps` is the workspace's fixed app list, so the hook call order is stable across renders
  const hooks: AppHookData[] = apps.map((app) => useAppHooks({ app }));

  const layout = controller.state.ws.layout;
  const focusedId = findGroup(layout, layout.focusedGroup)?.active ?? null;
  const focusedTab = controller.api.tabs.find((t) => t.instanceId === focusedId);
  const focusedHooks = focusedTab ? hooks.find((h) => h.appId === focusedTab.appId) : undefined;
  const available = useMemo(() => availablePanels(focusedTab?.appId), [availablePanels, focusedTab?.appId]);
  const compact = !!panelBounds && panelBounds.width > 0 && panelBounds.width < DEFAULT_TAB_COMPACT_BELOW;
  const panelFloor = tabAreaPanelFloor(layout, compact);
  const fittedPanels = fitWorkspacePanels(controller.panels, controller.ready ? available : noPanels, panelBounds, panelFloor);
  const panelsBlocked = palette === 'settings' || !!mode || !!controller.pendingClose;
  const panelBinding = useCallback((id: string, shortcut: string) => {
    if (!shortcut || explicit?.[id] !== undefined) return explicit?.[id] ?? '';
    const chord = accessibleShortcut(shortcut, apple);
    const claimed = (key?: string) => key && accessibleShortcut(key, apple) === chord;
    return focusedHooks?.commands?.some(command => claimed(command.shortcut)) ||
      Object.values(explicit ?? {}).some(claimed) ? '' : shortcut;
  }, [apple, explicit, focusedHooks?.commands]);

  // Native menus belong to the focused window. Publish changes only when
  // the available commands change, even for apps that rebuild hooks on render.
  const enabledMenuIds = controller.ready && !panelsBlocked && available.size
    ? PANEL_COMMANDS.filter(({ id, panel, shortcut }) =>
      (!panel || available.has(panel)) && (!apple || !shortcut || panelBinding(id, shortcut)))
      .map(command => command.id).join(' ')
    : '';
  const [nativePanelKeys, setNativePanelKeys] = useState<readonly string[]>([]);
  const { channels } = platform;
  useEffect(() => {
    if (!channels || !platform.commands) return;
    let active = true;
    const updateKeys = async () => {
      try {
        const exists = await channels.has(WORKSPACE_PANEL_COMMANDS_CHANNEL);
        if (!active) return;
        const keys = exists ? await channels.channel(WORKSPACE_PANEL_COMMANDS_CHANNEL).request({
          enabled: enabledMenuIds ? enabledMenuIds.split(' ') : [],
        }) : null;
        if (active) setNativePanelKeys(Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []);
      } catch {
        if (active) setNativePanelKeys([]);
      }
    };
    void updateKeys();
    window.addEventListener('focus', updateKeys);
    return () => {
      active = false;
      window.removeEventListener('focus', updateKeys);
    };
  }, [channels, enabledMenuIds, platform.commands]);
  const restorePanelFocus = useCallback((panel: PanelId) => {
    const root = shellRoot.current;
    if (!root || panelsBlocked) return;
    const toggle = root.querySelector<HTMLButtonElement>(`[data-panel-toggle="${panel}"]`);
    if (toggle && !toggle.disabled) {
      toggle.focus({ preventScroll: true });
      return;
    }
    const area = panelRoot.current?.querySelector<HTMLElement>('[data-tab-area]');
    if (area && focusedId) restoreTabAreaFocus(area, focusedId);
    const active = root.ownerDocument.activeElement;
    if (active === root.ownerDocument.body || !active?.isConnected || active.closest('[hidden]')) {
      area?.closest('main')?.focus({ preventScroll: true });
    }
  }, [focusedId, panelRoot, panelsBlocked]);

  // Report which apps are on screen and focused to the Providers above.
  const visibleKey = visibleGroups(layout)
    .map((g) => (g.active ? controller.tab.instance(g.active)?.appId : undefined))
    .filter(Boolean)
    .sort()
    .join('|');
  const focusedAppId = focusedTab?.appId ?? null;
  useEffect(() => {
    onRuntime({ visible: new Set(visibleKey ? visibleKey.split('|') : []), focused: focusedAppId });
  }, [focusedAppId, onRuntime, visibleKey]);

  const openApp = useCallback(
    (app: HudsonApp) => {
      const existing = controller.api.tabs.find((t) => t.appId === app.id);
      const single = !app.multiInstance || app.multiInstance === 'singleton';
      if (single && existing) controller.api.focus(existing.instanceId);
      else controller.api.open({ appId: app.id });
    },
    [controller.api],
  );

  // Native menu, page bindings and the palette all dispatch through runCommand.
  const { runCommand } = controller.api;
  useEffect(() => {
    if (palette === 'settings') return;
    const onKey = (event: KeyboardEvent) => {
      if (controller.pendingClose) return;
      const panelCommand = controller.ready && available.size && !mode && workspacePanelShortcut(
        event, apple, explicit, apple && channels && platform.commands ? nativePanelKeys : [], focusedHooks?.commands,
      );
      if (panelCommand && !hasWorkspaceModal()) {
        const command = PANEL_COMMANDS.find(({ id }) => id === panelCommand)!;
        if ((command.panel ? available.has(command.panel) : available.size > 0) && (event.repeat || runCommand(panelCommand))) {
          event.preventDefault();
          return;
        }
      }
      const id = workspaceShortcut(event, apple, !!platform.commands, shortcuts);
      if (!id) return;
      if (!platform.commands) {
        // TabArea owns explicit bindings, including unbound commands.
        if (typeof keyBindings === 'object' && keyBindings[id] !== undefined) return;
        // A plain web page keeps Print unless the host opted in to tab bindings.
        if (id === 'tabs.switch' && keepPrint) return;
      }
      event.preventDefault();
      if (!event.repeat) runCommand(id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [apple, available, channels, controller.pendingClose, controller.ready, explicit, focusedHooks?.commands,
    keepPrint, keyBindings, mode, nativePanelKeys, palette, platform.commands, runCommand, shortcuts]);

  const commands = useMemo<CommandOption[]>(() => {
    if (!mode) return [];
    const list: CommandOption[] = [];
    if (mode === 'commands') {
      // A background tab change must invalidate a highlighted contextual command.
      const targetId = JSON.stringify([layout.focusedGroup, focusedId]);
      // Reserve the shell namespace. A focused app cannot impersonate a tab action.
      for (const option of focusedHooks?.commands ?? []) {
        if (option.id === 'palette.toggle' || option.id === 'settings.open' ||
            option.id.startsWith('tabs.') || (controller.ready && available.size &&
              PANEL_COMMANDS.some(({ id, panel }) => option.id === id && (!panel || available.has(panel))))) continue;
        list.push({ ...option, targetId: option.targetId ?? targetId });
      }
      list.push(...controller.commands.map(option => ({
        ...option, targetId, shortcut: option.id === 'tabs.switch' ? searchLabel : option.shortcut,
      })));
      list.push({ id: 'settings.open', label: 'Settings…', shortcut: settingsLabel, action: () => runCommand('settings.open') });
      if (controller.ready && available.size) {
        for (const { id, panel, label, shortcut } of PANEL_COMMANDS) {
          if (panel && !available.has(panel)) continue;
          list.push({ id, label, targetId: panel && panelContents?.[panel] == null ? focusedTab?.appId : undefined,
            shortcut: format(panelBinding(id, shortcut)), action: () => runCommand(id) });
        }
      }
      for (const app of apps) {
        list.push({ id: `tabs.new.${app.id}`, label: `New ${app.name} Tab`, action: () => openApp(app) });
      }
    }
    const counts = new Map<string, number>();
    for (const tab of controller.api.tabs) counts.set(tab.title, (counts.get(tab.title) ?? 0) + 1);
    const groups = mainGroups(layout);
    for (const tab of controller.api.tabs) {
      const detail = tab.detail ? [tab.detail] : [];
      if (counts.get(tab.title)! > 1) {
        const dock = dockOf(layout, tab.group);
        const group = findGroup(layout, tab.group)!;
        const location = dock ? `${dock} dock` : `Pane ${groups.indexOf(group) + 1}`;
        detail.push(`${location} · ${group.tabs.indexOf(tab.instanceId) + 1}`);
      }
      const label = [tab.title, ...detail].join(' — ');
      list.push({
        id: `tabs.goto.${tab.instanceId}`,
        label: mode === 'tabs' ? label : `Tab: ${label}`,
        action: () => controller.api.focus(tab.instanceId),
      });
    }
    return list;
  }, [apps, available, controller.api, controller.commands, controller.ready, focusedHooks?.commands,
    focusedId, focusedTab?.appId, format, layout, mode, openApp, panelBinding, panelContents, runCommand, searchLabel, settingsLabel]);

  function conflict(next: WorkspaceShortcuts) {
    const declared = [
      ...Object.entries(explicit ?? {}).map(([id, shortcut]) => ({ label: id, shortcut })),
      ...hooks.flatMap(hook => hook.commands ?? []),
    ];
    for (const { label, shortcut } of declared) {
      const parsed = shortcut && parseShortcut(shortcut);
      if (!parsed || parsed.alt || !(parsed.mod || (!apple && parsed.ctrl))) continue;
      const chord = 'Mod+' + (parsed.shift ? 'Shift+' : '') + parsed.key.toUpperCase();
      if (Object.values(next).includes(chord)) return 'This shortcut is already used by ' + label + '.';
    }
  }

  // The activity indicator opens an activity's tab: the open one whose
  // activityRef matches, else a new tab from the app that views that kind.
  const tabForActivity = useCallback(
    (ref: ActivityRef): string | null => {
      const key = activityKey(ref);
      for (const instance of controller.state.ws.instances) {
        const fn = apps.find((a) => a.id === instance.appId)?.tab?.activityRef;
        try {
          const own = fn?.(instance.params);
          if (own && activityKey(own) === key) return instance.instanceId;
        } catch {
          // A throwing activityRef just doesn't match.
        }
      }
      return null;
    },
    [apps, controller.state.ws.instances],
  );
  const appForActivity = useCallback(
    (ref: ActivityRef): { app: HudsonApp; params: unknown } | null => {
      for (const app of apps) {
        try {
          const params = app.tab?.paramsForActivity?.(ref);
          if (params != null) return { app, params };
        } catch {
          // Skip an app whose mapping throws.
        }
      }
      return null;
    },
    [apps],
  );
  const canOpenActivity = useCallback((ref: ActivityRef) => !!tabForActivity(ref) || !!appForActivity(ref), [appForActivity, tabForActivity]);
  const openActivity = useCallback(
    (ref: ActivityRef) => {
      const existing = tabForActivity(ref);
      if (existing) {
        controller.api.focus(existing);
        return;
      }
      const target = appForActivity(ref);
      if (target) controller.api.open({ appId: target.app.id, params: target.params });
    },
    [appForActivity, controller.api, tabForActivity],
  );

  const newTabItems: HudMenuEntry[] = apps.map((app) => ({ id: app.id, label: app.name, icon: app.icon, action: () => openApp(app) }));
  const dockButton = (dock: 'right' | 'bottom') => {
    const d = layout.docks[dock];
    if (!d) return null;
    const Icon = dock === 'right' ? PanelRightOpen : PanelBottom;
    return (
      <ChromeButton
        key={dock}
        label={`${d.visible ? 'Hide' : 'Show'} ${dock} dock`}
        pressed={d.visible}
        onClick={() => controller.ops.toggleDock(dock)}
      >
        <Icon size={13} />
      </ChromeButton>
    );
  };

  return (
    <div ref={shellRoot} className="fixed inset-0 flex flex-col bg-background text-foreground">
      <div
        className="relative shrink-0 border-b"
        style={{ height: navTotalHeight, borderColor: 'var(--hud-chrome-border, oklch(var(--border) / 0.8))' }}
      >
        <NavigationBar
          embedded
          title={title ?? workspace.name}
          subtitle={focusedTab ? <span className="truncate">{focusedTab.title}</span> : undefined}
          center={focusedHooks?.navCenter ?? undefined}
          actions={
            <>
              {focusedHooks?.navActions}
              <div className="flex items-center gap-0.5">
                {hasPanels && <span id={constrainedDescriptionId} hidden>Hidden at this window size</span>}
                {controller.ready && PANEL_COMMANDS.map(({ id, panel, shortcut, label }) => {
                  if (!panel || !available.has(panel)) return null;
                  const Icon = panelIcons[panel];
                  const binding = panelBinding(id, shortcut);
                  const displayed = format(binding);
                  const pressed = controller.panels[panel].open;
                  const constrained = pressed && fittedPanels[panel] === 0;
                  const title = displayed ? `${label} (${displayed})` : label;
                  return (
                    <ChromeButton
                      key={id}
                      preserveFocus
                      label={label}
                      title={constrained ? `${title} · ${panelNames[panel]} is hidden at this window size` : title}
                      describedBy={constrained ? constrainedDescriptionId : undefined}
                      pressed={pressed}
                      controls={`${panelIdPrefix}-${panel}`}
                      keyShortcut={accessibleShortcut(binding, apple)}
                      panel={panel}
                      disabled={panelsBlocked}
                      onClick={() => { if (!hasWorkspaceModal()) runCommand(id); }}
                    >
                      <Icon size={13} aria-hidden="true" />
                    </ChromeButton>
                  );
                })}
                {dockButton('bottom')}
                {dockButton('right')}
                <HudMenu items={newTabItems} align="end">
                  <button
                    type="button"
                    aria-label="New tab"
                    className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Plus size={13} />
                  </button>
                </HudMenu>
                <ChromeButton
                  preserveFocus
                  label={paletteKey ? `Command palette (${format(paletteKey)})` : 'Command palette'}
                  onClick={() => runCommand('palette.toggle')}
                >
                  <Command size={13} />
                </ChromeButton>
                <ChromeButton
                  preserveFocus
                  label={settingsLabel ? `Settings (${settingsLabel})` : 'Settings'}
                  onClick={() => runCommand('settings.open')}
                >
                  <Settings size={13} />
                </ChromeButton>
              </div>
            </>
          }
        />
      </div>

      <TabsControllerProvider controller={controller}>
        <WorkspacePanels
          rootRef={panelRoot}
          bounds={panelBounds}
          floor={panelFloor}
          contents={panelContents}
          apps={apps}
          activeAppId={focusedAppId}
          available={available}
          sizes={fittedPanels}
          preferences={controller.panels}
          blocked={panelsBlocked || !controller.ready}
          idPrefix={panelIdPrefix}
          onResize={controller.ops.resizePanel}
          onReset={controller.ops.resetPanel}
          onPanelFocusLost={restorePanelFocus}
        >
          <main tabIndex={hasPanels ? -1 : undefined} className="relative min-h-0 flex-1 focus:outline-none">
            <TabAreaView
              controller={controller}
              paletteFocus={palette === 'commands' || palette === 'tabs' || palette === 'settings' ? 'open' : palette}
              compactWidth={hasPanels ? panelBounds?.width ?? 0 : undefined}
              shellCloseOverlay={hasPanels}
              keyBindings={keyBindings}
              activities={activities}
              lifecycle={lifecycle}
              emptyState={emptyState ?? <EmptyShell apps={apps} onOpen={openApp} />}
            />
          </main>
        </WorkspacePanels>
      </TabsControllerProvider>

      <div className="relative h-7 shrink-0 border-t" style={{ borderColor: 'var(--hud-chrome-border, oklch(var(--border) / 0.8))' }}>
        <StatusBar
          embedded
          left={focusedHooks?.statusLeft ?? undefined}
          right={
            <>
              <ActivityIndicator
                activities={activities}
                labels={activityLabels}
                onOpen={openActivity}
                canOpen={canOpenActivity}
              />
              {focusedHooks?.statusRight}
            </>
          }
          status={focusedHooks?.status}
        />
      </div>

      {palette === 'settings' && !controller.pendingClose && (
        <WorkspaceSettings
          shortcuts={{ 'palette.toggle': paletteKey, 'tabs.switch': explicit?.['tabs.switch'] ?? shortcuts['tabs.switch'] }}
          onApply={settings.save}
          busy={settings.busy}
          notice={settings.notice}
          readOnly={settings.locked || explicit?.['palette.toggle'] !== undefined || explicit?.['tabs.switch'] !== undefined}
          conflict={conflict}
          onClose={() => setPalette('cancel')}
        />
      )}
      <CommandPalette
        isOpen={!!mode && !controller.pendingClose}
        mode={mode ?? undefined}
        onClose={(executed) => {
          if (executed?.id === 'tabs.switch' || executed?.id === 'settings.open') return;
          setPalette(!executed ? 'cancel' : executed.id.startsWith('tabs.') ? 'commit' : 'app');
        }}
        commands={commands}
      />
    </div>
  );
}

function ChromeButton({
  label,
  title = label,
  describedBy,
  preserveFocus,
  pressed,
  controls,
  keyShortcut,
  panel,
  disabled,
  onClick,
  children,
}: {
  label: string;
  title?: string;
  describedBy?: string;
  preserveFocus?: boolean;
  pressed?: boolean;
  controls?: string;
  keyShortcut?: string;
  panel?: PanelId;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-describedby={describedBy}
      title={title}
      aria-pressed={pressed}
      aria-controls={controls}
      aria-keyshortcuts={keyShortcut}
      data-panel-toggle={panel}
      disabled={disabled}
      // Preserve the editor until the palette can capture its owner and selection.
      onPointerDown={preserveFocus ? (event) => { if (event.button === 0) event.preventDefault(); } : undefined}
      onMouseDown={preserveFocus ? (event) => { if (event.button === 0) event.preventDefault(); } : undefined}
      onClick={onClick}
      className={`flex h-7 w-7 items-center justify-center rounded-sm transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        pressed ? 'text-foreground' : 'text-muted-foreground'
      }`}
    >
      {children}
    </button>
  );
}

function accessibleShortcut(binding: string, apple: boolean) {
  const parsed = parseShortcut(binding);
  if (!parsed) return;
  const keys = [];
  if (parsed.mod && apple) keys.push('Meta');
  if (parsed.ctrl || (parsed.mod && !apple)) keys.push('Control');
  if (parsed.alt) keys.push('Alt');
  if (parsed.shift) keys.push('Shift');
  keys.push(parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key);
  return keys.join('+');
}

function EmptyShell({ apps, onOpen }: { apps: readonly HudsonApp[]; onOpen: (app: HudsonApp) => void }) {
  return (
    <div className="flex flex-col items-center gap-3">
      <div className="text-[11px] text-muted-foreground">No tabs open</div>
      <div className="flex flex-wrap justify-center gap-1.5">
        {apps.map((app) => (
          <button
            key={app.id}
            type="button"
            onClick={() => onOpen(app)}
            className="flex items-center gap-1.5 rounded border border-input px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {app.icon && <span className="flex h-3 w-3 items-center">{app.icon}</span>}
            {app.name}
          </button>
        ))}
      </div>
    </div>
  );
}
