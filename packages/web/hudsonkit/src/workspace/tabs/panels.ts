// Shared with hudson-rune via the workspace-panels conformance cases.
// Sizes are user preferences in logical pixels. Never save a viewport constraint.
export const WORKSPACE_PANEL_COMMANDS_CHANNEL = 'hudson.workspacePanelCommands';
export const PANEL_COMMANDS = [
  { id: 'panels.sidebar.toggle', label: 'Toggle Sidebar', shortcut: 'Mod+Alt+S', panel: 'sidebar' },
  { id: 'panels.inspector.toggle', label: 'Toggle Inspector', shortcut: 'Mod+Alt+L', panel: 'inspector' },
  { id: 'panels.bottom.toggle', label: 'Toggle Bottom Panel', shortcut: 'Mod+Alt+U', panel: 'bottom' },
  { id: 'panels.reset', label: 'Reset Panel Sizes', shortcut: '', panel: null },
] as const;

export type PanelId = NonNullable<typeof PANEL_COMMANDS[number]['panel']>;
export type PanelState = Record<PanelId, { open: boolean; size: number }>;
export const DEFAULT_PANELS: PanelState = {
  sidebar: { open: true, size: 220 },
  inspector: { open: false, size: 280 },
  bottom: { open: false, size: 210 },
};
export const PANEL_LIMITS = {
  sidebar: { min: 132, max: 400 },
  inspector: { min: 196, max: 480 },
  bottom: { min: 80, max: 620 },
};

function boundedSize(id: PanelId, size: unknown) {
  const { min, max } = PANEL_LIMITS[id];
  return typeof size === 'number' && Number.isFinite(size)
    ? Math.max(min, Math.min(size, max))
    : DEFAULT_PANELS[id].size;
}

export function readPanels(value: unknown): PanelState {
  const saved = (value && typeof value === 'object' ? value : {}) as Partial<PanelState>;
  const read = (id: PanelId) => ({
    open: typeof saved[id]?.open === 'boolean' ? saved[id].open : DEFAULT_PANELS[id].open,
    size: boundedSize(id, saved[id]?.size),
  });
  return { sidebar: read('sidebar'), inspector: read('inspector'), bottom: read('bottom') };
}

export function togglePanel(state: PanelState, id: PanelId): PanelState {
  return { ...state, [id]: { ...state[id], open: !state[id].open } };
}

export function resizePanel(state: PanelState, id: PanelId, size: number): PanelState {
  if (!Number.isFinite(size)) return state;
  const next = boundedSize(id, size);
  return state[id].size === next ? state : { ...state, [id]: { ...state[id], size: next } };
}

export function resetPanels(state: PanelState, id?: PanelId): PanelState {
  const ids: PanelId[] = id ? [id] : ['sidebar', 'inspector', 'bottom'];
  return ids.reduce((prev, panel) => resizePanel(prev, panel, DEFAULT_PANELS[panel].size), state);
}

/** Preserve room for the document. When the minimums cannot coexist, keep
 * navigation available and restore the inspector as soon as space permits. */
export function fitPanels(
  state: PanelState, width: number, height: number, contentMinWidth = 312, contentMinHeight = 164,
): Record<PanelId, number> {
  const space = Math.max(0, width - contentMinWidth);
  const below = Math.max(0, height - contentMinHeight);
  const rail = state.sidebar.open && space >= PANEL_LIMITS.sidebar.min;
  const inspector = state.inspector.open && space >= (rail ? PANEL_LIMITS.sidebar.min : 0) + PANEL_LIMITS.inspector.min;
  const sidebar = rail ? Math.min(state.sidebar.size, space - (inspector ? PANEL_LIMITS.inspector.min : 0)) : 0;
  return {
    sidebar,
    inspector: inspector ? Math.min(state.inspector.size, space - sidebar) : 0,
    bottom: state.bottom.open && below >= PANEL_LIMITS.bottom.min ? Math.min(state.bottom.size, below) : 0,
  };
}

/** The largest size reachable by the current divider without taking space
 * reserved for the document or the other panel. */
export function panelMaximum(
  state: PanelState, id: PanelId, width: number, height: number, contentMinWidth = 312, contentMinHeight = 164,
): number {
  const maximized = resizePanel(state, id, PANEL_LIMITS[id].max);
  return fitPanels(maximized, width, height, contentMinWidth, contentMinHeight)[id];
}
