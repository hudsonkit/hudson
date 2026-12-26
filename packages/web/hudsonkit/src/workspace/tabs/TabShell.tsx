'use client';

// ---------------------------------------------------------------------------
// <TabShell> (HUD-015 §2): Hudson chrome (navigation bar, status bar,
// command palette) around a TabArea, for a HudsonWorkspace. The focused
// tab's app drives the chrome, the way the focused window does in
// WorkspaceShell.
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useImperativeHandle, useMemo, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { HudMenu, type HudMenuEntry } from '../../components/behaviors/HudMenu';
import NavigationBar from '../../components/chrome/NavigationBar';
import StatusBar from '../../components/chrome/StatusBar';
import CommandPalette, { type CommandOption } from '../../components/overlays/CommandPalette';
import { detectApplePlatform, parseShortcut } from '../../hooks/useCommandShortcuts';
import { Command, PanelBottom, PanelRightOpen, Plus, Settings } from '../../icons';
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
import { useTabsController, type TabsHandle } from './controller';
import { dockOf, findGroup, mainGroups, visibleGroups } from './layout';
import { createLocalTabStore } from './store';
import type { TabLifecycleOptions } from './lifecycle';
import { TabAreaView } from './TabArea';
import { WORKSPACE_SETTINGS_COMMAND, workspaceShortcut } from './workspaceCommands';

export interface TabShellProps {
  workspace: HudsonWorkspace;
  /** Where tabs persist. Default: localStorage. Electron passes a file store. */
  store?: TabStore | null;
  /** One layout per window. Default 'main'. */
  windowId?: string;
  /** Tabs to open on first run. Default: one per `defaultActivatedAppIds` (or the first app). */
  initialTabs?: ReadonlyArray<OpenTabRequest & { placement?: OpenTabPlacement }>;
  selectTarget?: TabSelectTarget;
  cycleScope?: TabCycleScope;
  keyBindings?: boolean | Partial<Record<string, string>>;
  ref?: Ref<TabsHandle>;
  /** Navigation bar title. Default: the workspace name. */
  title?: string;
  emptyState?: ReactNode;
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

type Palette = 'commands' | 'tabs' | 'settings' | 'cancel' | 'commit' | 'app';

function TabShellInner({
  workspace,
  apps,
  store,
  windowId = 'main',
  initialTabs,
  selectTarget,
  cycleScope,
  keyBindings,
  ref,
  title,
  emptyState,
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
  const format = (key: string) => apple ? key.replace(/^Mod\+/, '⌘').replace('Shift+', '⇧') : key.replace(/^Mod\+/, 'Ctrl+');
  const settingsLabel = format(settingsKey);
  const searchLabel = format(searchKey);
  const [palette, setPalette] = useState<Palette>('cancel');
  const mode = palette === 'commands' || palette === 'tabs' ? palette : null;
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
    initialTabs: seed,
    selectTarget,
    cycleScope,
    onOpenSettings: () => setPalette('settings'),
    onSwitch: () => setPalette(current => current === 'settings' ? current : 'tabs'),
    onTogglePalette: () => setPalette(current => current === 'settings' ? current : current === 'commands' ? 'cancel' : 'commands'),
  });
  useImperativeHandle(ref, () => controller.api, [controller.api]);

  // Bridge: every app's hooks, in a stable order (they run inside all Providers).
  // eslint-disable-next-line react-hooks/rules-of-hooks -- `apps` is the workspace's fixed app list, so the hook call order is stable across renders
  const hooks: AppHookData[] = apps.map((app) => useAppHooks({ app }));

  const layout = controller.state.ws.layout;
  const focusedId = findGroup(layout, layout.focusedGroup)?.active ?? null;
  const focusedTab = controller.api.tabs.find((t) => t.instanceId === focusedId);
  const focusedHooks = focusedTab ? hooks.find((h) => h.appId === focusedTab.appId) : undefined;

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
      const id = workspaceShortcut(event, apple, !!platform.commands, shortcuts);
      if (!id || controller.pendingClose) return;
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
  }, [apple, platform.commands, keepPrint, keyBindings, runCommand, controller.pendingClose, palette, shortcuts]);

  const commands = useMemo<CommandOption[]>(() => {
    if (!mode) return [];
    const list: CommandOption[] = [];
    if (mode === 'commands') {
      // A background tab change must invalidate a highlighted contextual command.
      const targetId = JSON.stringify([layout.focusedGroup, focusedId]);
      // Reserve the shell namespace. A focused app cannot impersonate a tab action.
      for (const option of focusedHooks?.commands ?? []) {
        if (option.id === 'palette.toggle' || option.id === 'settings.open' || option.id.startsWith('tabs.')) continue;
        list.push({ ...option, targetId: option.targetId ?? targetId });
      }
      list.push(...controller.commands.map(option => ({
        ...option, targetId, shortcut: option.id === 'tabs.switch' ? searchLabel : option.shortcut,
      })));
      list.push({ id: 'settings.open', label: 'Settings…', shortcut: settingsLabel, action: () => runCommand('settings.open') });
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
  }, [apps, controller.api, controller.commands, focusedHooks?.commands, focusedId, layout, mode, openApp, runCommand, searchLabel, settingsLabel]);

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
    <div className="fixed inset-0 flex flex-col bg-background text-foreground">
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

      <main className="relative min-h-0 flex-1">
        <TabAreaView
          controller={controller}
          paletteFocus={palette === 'commands' || palette === 'tabs' || palette === 'settings' ? 'open' : palette}
          keyBindings={keyBindings}
          activities={activities}
          lifecycle={lifecycle}
          emptyState={emptyState ?? <EmptyShell apps={apps} onOpen={openApp} />}
        />
      </main>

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
  preserveFocus,
  pressed,
  onClick,
  children,
}: {
  label: string;
  preserveFocus?: boolean;
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      // Preserve the editor until the palette can capture its owner and selection.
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
