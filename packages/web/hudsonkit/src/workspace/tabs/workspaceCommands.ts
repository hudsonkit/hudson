import { eventMatchesShortcut, isTerminalControlKey, parseShortcut } from '../../hooks/useCommandShortcuts';
import { DEFAULT_WORKSPACE_SHORTCUTS, type WorkspaceShortcuts } from '../../platform/workspaceShortcuts';
import { PANEL_COMMANDS } from './panels';

/** Default bindings for the tab shell's two searchable modes. */
export const WORKSPACE_COMMAND_SHORTCUTS = [
  { id: 'palette.toggle', shortcut: DEFAULT_WORKSPACE_SHORTCUTS['palette.toggle'] },
  { id: 'tabs.switch', shortcut: DEFAULT_WORKSPACE_SHORTCUTS['tabs.switch'] },
] as const;
export const WORKSPACE_SETTINGS_COMMAND = { id: 'settings.open', shortcut: 'Mod+,' } as const;

export function workspacePanelShortcut(
  event: KeyboardEvent,
  apple: boolean,
  explicit: Readonly<Partial<Record<string, string>>> | undefined,
  nativeKeys: readonly string[],
  appShortcuts: readonly { shortcut?: string }[] = [],
) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.getModifierState?.('AltGraph') || isTerminalControlKey(event)) return;

  const matches = (chord: string | undefined) => {
    const parsed = chord && parseShortcut(chord);
    if (!parsed) return false;
    if (eventMatchesShortcut(event, parsed, apple)) return true;
    // On macOS Option can change event.key into a symbol or dead key.
    return apple && parsed.mod && parsed.alt && /^[a-z]$/.test(parsed.key) &&
      event.code === 'Key' + parsed.key.toUpperCase() &&
      event.metaKey && event.altKey && event.ctrlKey === parsed.ctrl && event.shiftKey === parsed.shift;
  };
  const binding = Object.entries(explicit ?? {}).find(([, shortcut]) => matches(shortcut));
  if (binding) return PANEL_COMMANDS.find(({ id }) => id === binding[0])?.id;
  if (appShortcuts.some(({ shortcut }) => matches(shortcut))) return;
  return PANEL_COMMANDS.find(({ id, shortcut }) =>
    explicit?.[id] === undefined && !nativeKeys.includes(id) && matches(shortcut))?.id;
}

export function hasWorkspaceModal() {
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some(dialog =>
    !dialog.closest('[hidden], [inert], [aria-hidden="true"]'));
}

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
