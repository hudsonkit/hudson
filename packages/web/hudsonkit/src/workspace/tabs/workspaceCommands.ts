import { eventMatchesShortcut, isTerminalControlKey, parseShortcut } from '../../hooks/useCommandShortcuts';
import { DEFAULT_WORKSPACE_SHORTCUTS, type WorkspaceShortcuts } from '../../platform/workspaceShortcuts';

/** Default bindings for the tab shell's two searchable modes. */
export const WORKSPACE_COMMAND_SHORTCUTS = [
  { id: 'palette.toggle', shortcut: DEFAULT_WORKSPACE_SHORTCUTS['palette.toggle'] },
  { id: 'tabs.switch', shortcut: DEFAULT_WORKSPACE_SHORTCUTS['tabs.switch'] },
] as const;
export const WORKSPACE_SETTINGS_COMMAND = { id: 'settings.open', shortcut: 'Mod+,' } as const;

export function workspaceShortcut(
  event: KeyboardEvent,
  apple: boolean,
  nativeMenu: boolean,
  shortcuts: WorkspaceShortcuts = DEFAULT_WORKSPACE_SHORTCUTS,
) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (isTerminalControlKey(event)) return;
  const matches = (chord: string) => eventMatchesShortcut(event, parseShortcut(chord)!, apple);
  if (matches('Mod+K')) return 'palette.toggle';
  // macOS menu accelerators also work inside guests. Only one layer owns each key.
  if (apple && nativeMenu) return;
  if (matches(WORKSPACE_SETTINGS_COMMAND.shortcut)) return WORKSPACE_SETTINGS_COMMAND.id;
  for (const { id } of WORKSPACE_COMMAND_SHORTCUTS) {
    if (matches(shortcuts[id])) return id;
  }
}
