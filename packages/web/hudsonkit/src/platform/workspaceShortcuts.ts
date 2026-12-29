// The native menu and the page must agree on a whole set before either installs
// it. Keep the wire contract independent of React for native bridge consumers.
export const WORKSPACE_SHORTCUTS_CHANNEL = 'hudson.workspaceShortcuts';
export type WorkspaceShortcuts = Record<'palette.toggle' | 'tabs.switch', string>;
export const DEFAULT_WORKSPACE_SHORTCUTS = {
  'palette.toggle': 'Mod+Shift+P',
  'tabs.switch': 'Mod+P',
} as const satisfies WorkspaceShortcuts;

const reserved = { plain: 'ACFGHJKLMNQRSTVWXYZ', shifted: 'ACGHIMNQRTVWXZ' };

export function workspaceShortcutError(shortcuts: WorkspaceShortcuts): string | undefined {
  for (const id of ['palette.toggle', 'tabs.switch'] as const) {
    const chord = shortcuts[id];
    const match = typeof chord === 'string' && /^Mod\+(Shift\+)?([A-Z])$/.exec(chord);
    if (!match) return 'Use one letter from A to Z for each shortcut.';
    if (reserved[match[1] ? 'shifted' : 'plain'].includes(match[2])) {
      return (id === 'palette.toggle' ? 'Command palette' : 'Search tabs') +
        ' uses a reserved shortcut. Choose a different combination.';
    }
  }
  if (shortcuts['palette.toggle'] === shortcuts['tabs.switch']) {
    return 'Command palette and Search tabs need different shortcuts.';
  }
}

export function isWorkspaceShortcuts(value: unknown): value is WorkspaceShortcuts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes('palette.toggle') && keys.includes('tabs.switch') &&
    !workspaceShortcutError(value as WorkspaceShortcuts);
}
