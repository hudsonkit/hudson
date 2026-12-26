/** Ordered, already-owned tab IDs. A group may instead be showing a host
 * destination such as History or a launcher, without closing its tabs. */
export interface WorkspaceGroup {
  id: string;
  tabs: readonly string[];
  active: string | null;
  visible: boolean;
  hostSelected?: boolean;
}

/**
 * Resolve a restored selection independently of rendering and storage.
 * Hidden groups keep their selections, but cannot own keyboard focus.
 * The returned selections follow the supplied group order.
 */
export function restoreWorkspaceSelection(groups: readonly WorkspaceGroup[], focusedGroup: string | null) {
  const visible = groups.filter(group => group.visible);
  return {
    focusedGroup: (visible.find(group => group.id === focusedGroup) ?? visible[0])?.id ?? null,
    active: groups.map(({ tabs, active, hostSelected }) => {
      if (hostSelected) return null;
      return active !== null && tabs.includes(active) ? active : tabs[0] ?? null;
    }),
  };
}
