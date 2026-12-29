// ---------------------------------------------------------------------------
// The app menu, with HudsonKit's tab commands bound to their native keys
// (HUD-015 §9). Menu accelerators fire while a webview guest has focus,
// which page key handlers can't do, and the shell runs each command once.
// ---------------------------------------------------------------------------
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions, type WebContents } from 'electron';
import {
  DEFAULT_WORKSPACE_SHORTCUTS,
  isWorkspaceShortcuts,
  PANEL_COMMANDS,
  WORKSPACE_PANEL_COMMANDS_CHANNEL,
  WORKSPACE_SHORTCUTS_CHANNEL,
  type WorkspaceShortcuts,
} from 'hudsonkit/bridge-protocol';
import type { HudsonBridge } from './bridge';

export interface HudsonMenuCommand {
  label: string;
  /** Shell command id sent to the focused window, e.g. `tabs.close`. */
  command: string;
  args?: unknown;
  accelerator?: string;
}

/** The tab commands with native defaults (HUD-015 §9). */
export const TAB_MENU_COMMANDS: readonly HudsonMenuCommand[] = [
  { label: 'Close Tab', command: 'tabs.close', accelerator: 'CmdOrCtrl+W' },
  { label: 'Reopen Closed Tab', command: 'tabs.reopen', accelerator: 'CmdOrCtrl+Shift+T' },
  { label: 'Next Tab', command: 'tabs.next', accelerator: 'Ctrl+Tab' },
  { label: 'Previous Tab', command: 'tabs.previous', accelerator: 'Ctrl+Shift+Tab' },
  ...Array.from({ length: 9 }, (_, i) => ({
    label: `Select Tab ${i + 1}`,
    command: `tabs.select.${i + 1}`,
    accelerator: `CmdOrCtrl+${i + 1}`,
  })),
];

const nativeKey = (shortcut: string) => process.platform === 'darwin' ? shortcut.replace('Mod+', 'Cmd+') : undefined;
const palette = {
  label: 'Command Palette…', command: 'palette.toggle', accelerator: nativeKey(DEFAULT_WORKSPACE_SHORTCUTS['palette.toggle']),
};
const search = {
  label: 'Search Tabs…', command: 'tabs.switch', accelerator: nativeKey(DEFAULT_WORKSPACE_SHORTCUTS['tabs.switch']),
};
const settings = { label: 'Settings…', command: 'settings.open', accelerator: nativeKey('Mod+,') };

/**
 * Opt in when the page uses TabShell, which owns settings, the palette and tab search.
 * AppKit routes these even when a browser guest has focus. On other platforms
 * TabShell handles Ctrl shortcuts in the renderer so terminal Ctrl+P survives.
 */
export const TAB_SHELL_MENU_COMMANDS: readonly HudsonMenuCommand[] = [
  ...TAB_MENU_COMMANDS,
  palette,
  search,
  settings,
];

/** Add the commands for the panel slots supplied to TabShell. */
export const TAB_PANEL_MENU_COMMANDS: readonly HudsonMenuCommand[] = PANEL_COMMANDS.map(({ id, label, shortcut }) => ({
  label,
  command: id,
  accelerator: shortcut ? nativeKey(shortcut) : undefined,
}));
const panelCommandIds = new Set<string>(PANEL_COMMANDS.map(({ id }) => id));

export interface HudsonMenuOptions {
  bridge: HudsonBridge;
  /**
   * Commands for the Tabs menu. Defaults to TAB_MENU_COMMANDS. Use TAB_SHELL_MENU_COMMANDS
   * with TabShell and add the entries from TAB_PANEL_MENU_COMMANDS for its panels.
   */
  tabCommands?: readonly HudsonMenuCommand[];
  /** Extra top-level menus, placed before Window. */
  menus?: MenuItemConstructorOptions[];
  /**
   * Adds "Quit Completely", which asks the host to stop its activities and
   * exit (HUD-015 §13). A normal quit only closes the UI.
   */
  onQuitCompletely?: () => void | Promise<void>;
}

export function hudsonMenuTemplate(options: HudsonMenuOptions): MenuItemConstructorOptions[] {
  const { bridge } = options;
  const toItem = (c: HudsonMenuCommand): MenuItemConstructorOptions => ({
    ...(panelCommandIds.has(c.command) ? { id: c.command } : {}),
    label: c.label,
    accelerator: c.accelerator,
    // Only the focused window's page gets the command.
    click: (item, window) => {
      if (panelCommandIds.has(c.command) && item.enabled === false) return;
      // A BaseWindow has no page; only a BrowserWindow does.
      const contents = (window as Partial<BrowserWindow> | undefined)?.webContents;
      if (contents) bridge.send(c.command, c.args, contents);
    },
  });
  const mac = process.platform === 'darwin';
  const commands = options.tabCommands ?? TAB_MENU_COMMANDS;
  const tabCommands = mac ? commands.filter(item => item !== settings) : commands;
  const quitCompletely: MenuItemConstructorOptions[] = options.onQuitCompletely
    ? [
        {
          label: 'Quit Completely',
          accelerator: 'CmdOrCtrl+Alt+Q',
          click: async () => {
            await options.onQuitCompletely?.();
            app.quit();
          },
        },
      ]
    : [];

  return [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              ...(commands.includes(settings) ? [{ type: 'separator' as const }, toItem(settings)] : []),
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
              ...quitCompletely,
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    { role: 'editMenu' },
    ...(tabCommands.length ? [{ label: 'Tabs', submenu: tabCommands.map(toItem) }] : []),
    ...(options.menus ?? []),
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    ...(!mac && quitCompletely.length ? [{ label: 'File', submenu: [...quitCompletely, { role: 'quit' as const }] }] : []),
  ];
}

// Compare extra app bindings in any modifier order, including Electron aliases.
function chord(accelerator: string) {
  const primary = process.platform === 'darwin' ? 'cmd' : 'ctrl';
  return accelerator.toLowerCase().split('+').map(key => {
    if (key === 'cmdorctrl' || key === 'commandorcontrol' || key === 'mod') return primary;
    if (key === 'command') return 'cmd';
    if (key === 'control') return 'ctrl';
    if (key === 'option') return 'alt';
    return key;
  }).sort().join('+');
}

type MenuBinding = Pick<MenuItemConstructorOptions, 'submenu'> & { accelerator?: string | null };

function hasConflict(items: readonly MenuBinding[], keys: Set<string>): boolean {
  return items.some(({ accelerator, submenu }) =>
    (accelerator && keys.has(chord(accelerator))) ||
    (submenu && hasConflict(Array.isArray(submenu) ? submenu : submenu.items, keys)),
  );
}

export function installHudsonMenu(options: HudsonMenuOptions): Menu {
  const { bridge, tabCommands = TAB_MENU_COMMANDS } = options;
  const installedPanels = tabCommands.filter(({ command }) => panelCommandIds.has(command));
  const panelAvailability = new WeakMap<WebContents, ReadonlySet<string>>();
  function applyPanelAvailability(menu: Menu, enabled?: ReadonlySet<string>) {
    for (const { command } of installedPanels) {
      const item = menu.getMenuItemById(command);
      if (item) item.enabled = enabled?.has(command) ?? false;
    }
  }
  function install(commands: readonly HudsonMenuCommand[], sender?: WebContents) {
    const menu = Menu.buildFromTemplate(hudsonMenuTemplate({ ...options, tabCommands: commands }));
    if (installedPanels.length) applyPanelAvailability(menu, sender && panelAvailability.get(sender));
    Menu.setApplicationMenu(menu);
    return menu;
  }
  let menu = install(tabCommands);
  const nativePanels = TAB_PANEL_MENU_COMMANDS.flatMap(({ command, accelerator }) => {
    if (!accelerator) return [];
    const key = chord(accelerator);
    return tabCommands.some(item => item.command === command && item.accelerator && chord(item.accelerator) === key)
      ? [command]
      : [];
  });
  bridge.setChannel(WORKSPACE_PANEL_COMMANDS_CHANNEL, installedPanels.length ? (body, sender) => {
    if (Menu.getApplicationMenu() !== menu) return [];
    const enabled = (body as { enabled?: unknown } | null)?.enabled;
    if (Array.isArray(enabled) && enabled.every(id => typeof id === 'string')) {
      const available = new Set<string>(enabled.filter(id => panelCommandIds.has(id)));
      panelAvailability.set(sender, available);
      // The renderer sends its availability again when its window gains focus.
      const focused = BrowserWindow.getFocusedWindow();
      if (!focused || focused.webContents === sender) applyPanelAvailability(menu, available);
    }
    return nativePanels;
  } : null);
  if (!tabCommands.includes(palette) || !tabCommands.includes(search)) {
    bridge.setChannel(WORKSPACE_SHORTCUTS_CHANNEL, null);
    return menu;
  }
  const fixed = tabCommands.filter(item => item !== palette && item !== search);
  let current: WorkspaceShortcuts = DEFAULT_WORKSPACE_SHORTCUTS;
  bridge.setChannel(WORKSPACE_SHORTCUTS_CHANNEL, (body, sender) => {
    if (Menu.getApplicationMenu() !== menu || !isWorkspaceShortcuts(body)) return false;
    const keys = new Set(Object.values(body).map(chord));
    if (hasConflict(fixed, keys) || hasConflict(options.menus ?? [], keys)) return false;
    if (process.platform !== 'darwin') return true;
    if (current['palette.toggle'] === body['palette.toggle'] && current['tabs.switch'] === body['tabs.switch']) return true;
    // Accept a background window's settings without replacing the front
    // window's keys. TabShell resends its settings when it gains focus.
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && focused.webContents !== sender) return true;
    // Electron's native accelerators are read-only. Install both changes at
    // once so swapping the two bindings never creates a transient conflict.
    menu = install(tabCommands.map(item => {
      if (item === palette) return { ...item, accelerator: nativeKey(body['palette.toggle']) };
      if (item === search) return { ...item, accelerator: nativeKey(body['tabs.switch']) };
      return item;
    }), sender);
    current = body;
    return true;
  });
  return menu;
}
