import { describe, expect, it } from 'vitest';
import { DEFAULT_PANELS, PANEL_COMMANDS, PANEL_LIMITS, fitPanels, readPanels, resetPanels, resizePanel, togglePanel } from '../src/workspace/tabs/panels';
import cases from './fixtures/workspace-panels.json';

describe('shared workspace panels', () => {
  it('matches the native command metadata, defaults, and limits', () => {
    expect(PANEL_COMMANDS).toEqual(cases.commands);
    expect(DEFAULT_PANELS).toEqual(cases.defaults);
    expect(readPanels(undefined)).toEqual(cases.defaults);
    expect(PANEL_LIMITS).toEqual(cases.limits);
  });

  it('fits open panels without losing their preferred sizes when the window shrinks and grows', () => {
    const preferences = readPanels(cases.openPanels);
    const { width: minWidth, height: minHeight } = cases.contentMin;
    const fit = ({ width, height }: { width: number; height: number }) => fitPanels(preferences, width, height, minWidth, minHeight);
    for (const { name, window, expected } of cases.fits) {
      expect(fit(window), name).toEqual(expected);
    }
    expect(preferences).toEqual(cases.openPanels);
    expect(fit(cases.fits[0]!.window)).toEqual(cases.fits[0]!.expected);
  });

  it('bounds every resize and resets to default sizes while retaining visibility', () => {
    let panels = togglePanel(togglePanel(DEFAULT_PANELS, 'sidebar'), 'inspector');
    for (const panel of ['sidebar', 'inspector', 'bottom'] as const) {
      panels = resizePanel(panels, panel, cases.resizeInput[panel]);
    }
    expect(panels).toEqual(cases.resized);
    expect(resetPanels(panels)).toEqual(cases.afterReset);
    expect(fitPanels(cases.afterReset, 1080, 800)).toEqual({ sidebar: 0, inspector: 280, bottom: 0 });
  });
});
