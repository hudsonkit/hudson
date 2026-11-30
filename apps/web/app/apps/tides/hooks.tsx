'use client';

import { useMemo, type ReactNode } from 'react';
import type { CommandOption } from 'hudsonkit';
import { STATIONS, formatHeight, heightAt } from './model';
import { TidesStoreContext, sharedTidesStore, useTides } from './store';

export function TidesProvider({ children }: { children: ReactNode }) {
  return <TidesStoreContext.Provider value={sharedTidesStore}>{children}</TidesStoreContext.Provider>;
}

export function useTidesCommands(): CommandOption[] {
  const { nextHigh, nextLow, toggleUnit, play, stop, selectStation, unit } = useTides();
  return useMemo(
    () => [
      { id: 'tides:next-high', label: 'Go to next high tide', action: nextHigh },
      { id: 'tides:next-low', label: 'Go to next low tide', action: nextLow },
      // Two commands instead of a toggle: an agent can ask for either state twice.
      { id: 'tides:play', label: 'Play the day', action: play },
      { id: 'tides:pause', label: 'Pause the day', action: stop },
      { id: 'tides:units', label: unit === 'ft' ? 'Show meters' : 'Show feet', action: toggleUnit },
      ...STATIONS.map(s => ({
        id: `tides:station-${s.id}`,
        label: `Go to ${s.name}`,
        action: () => selectStation(s.id),
      })),
    ],
    [nextHigh, nextLow, toggleUnit, play, stop, selectStation, unit],
  );
}

export function useTidesStatus() {
  const { station, hour, unit } = useTides();
  return { label: `${station.name} ${formatHeight(heightAt(station, hour), unit)} ${unit}`, color: 'emerald' as const };
}

export const useNoCommands = (): CommandOption[] => [];
