import { Map, ScanSearch, Waypoints } from 'hudsonkit/icons';
import type { HudsonApp, HudsonWorkspace } from 'hudsonkit';
import { TidesProvider, useNoCommands, useTidesCommands, useTidesStatus } from './hooks';
import { Reading, RiverChart, StationList, TidesContent } from './views';

/**
 * Tides — the landing page's demo app. Everything it does runs in the page:
 * no service, no key, no network. It is a complete HudsonApp, small enough to
 * read in one sitting.
 */

export const tidesApp: HudsonApp = {
  id: 'tides',
  name: 'Tides',
  description: 'Tide heights along the Hudson River, over one sample day',
  mode: 'panel',
  Provider: TidesProvider,
  leftPanel: { title: 'Stations', icon: <Waypoints size={12} /> },
  rightPanel: { title: 'Reading', icon: <ScanSearch size={12} /> },
  slots: { Content: TidesContent, LeftPanel: StationList, Inspector: Reading },
  hooks: { useCommands: useTidesCommands, useStatus: useTidesStatus },
  intents: [
    { commandId: 'tides:next-high', title: 'Next high tide', description: 'Move to the next high tide at the selected station', category: 'navigation', keywords: ['high', 'tide', 'next'] },
    { commandId: 'tides:next-low', title: 'Next low tide', description: 'Move to the next low tide at the selected station', category: 'navigation', keywords: ['low', 'tide', 'next'] },
    { commandId: 'tides:units', title: 'Switch units', description: 'Switch heights between feet and meters', category: 'toggle', keywords: ['feet', 'meters', 'units'] },
  ],
};

export const riverChartApp: HudsonApp = {
  id: 'river-chart',
  name: 'River Chart',
  description: 'The tide moving up the Hudson, from the Battery to Albany',
  mode: 'panel',
  Provider: TidesProvider,
  rightPanel: { title: 'Reading', icon: <ScanSearch size={12} /> },
  leftPanel: { title: 'River', icon: <Map size={12} /> },
  slots: { Content: RiverChart, Inspector: Reading },
  hooks: { useCommands: useNoCommands, useStatus: useTidesStatus },
};

/** Embed-only workspace: the landing page opens here. */
export function getRiverWorkspace(extra: HudsonWorkspace['apps'] = []): HudsonWorkspace {
  return {
    id: 'hudson-river',
    name: 'Hudson River',
    description: 'Two small apps reading the same river',
    mode: 'canvas',
    apps: [
      { app: tidesApp, canvasMode: 'windowed', defaultWindowBounds: { x: -520, y: -300, w: 620, h: 560 } },
      { app: riverChartApp, canvasMode: 'windowed', defaultWindowBounds: { x: 140, y: -300, w: 380, h: 560 } },
      ...extra,
    ],
    defaultFocusedAppId: 'tides',
    defaultActivatedAppIds: ['tides', 'river-chart'],
    leftNavigation: 'on',
  };
}
