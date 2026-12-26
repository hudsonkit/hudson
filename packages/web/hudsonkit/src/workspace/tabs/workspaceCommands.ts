import { eventMatchesShortcut, isTerminalControlKey, parseShortcut } from '../../hooks/useCommandShortcuts';

/** The tab shell's two modes. Hosts can also send either ID through the command bridge. */
export const WORKSPACE_COMMAND_SHORTCUTS = [
  { id: 'palette.toggle', shortcut: 'Mod+Shift+P' },
  { id: 'tabs.switch', shortcut: 'Mod+P' },
] as const;

const bindings = [
  ...WORKSPACE_COMMAND_SHORTCUTS,
  { id: 'palette.toggle', shortcut: 'Mod+K' } as const,
];

export function workspaceShortcut(event: KeyboardEvent, apple: boolean, nativeMenu: boolean) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (isTerminalControlKey(event)) return;
  for (const { id, shortcut } of bindings) {
    // macOS menu accelerators also work inside guests. Only one layer owns each key.
    if (apple && nativeMenu && shortcut !== 'Mod+K') continue;
    if (eventMatchesShortcut(event, parseShortcut(shortcut)!, apple)) return id;
  }
}
