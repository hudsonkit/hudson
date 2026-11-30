import type { HudsonWorkspace } from 'hudsonkit';
import { getCoreWorkspaces } from '../apps/registry';
import { intentExplorerApp } from '../apps/intent-explorer';
import { getRiverWorkspace } from '../apps/tides';

/** Workspaces an embed can open: the product's own, plus the landing demo. */
export function getEmbedWorkspaces(): HudsonWorkspace[] {
  return [
    ...getCoreWorkspaces(),
    getRiverWorkspace([
      { app: intentExplorerApp, canvasMode: 'windowed', defaultWindowBounds: { x: 560, y: -300, w: 560, h: 560 } },
    ]),
  ];
}

export const embedWorkspaces = getEmbedWorkspaces();
