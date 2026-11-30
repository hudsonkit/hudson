import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { useTidesCommands } from '@/app/apps/tides/hooks';
import { TidesStoreContext, createTidesStore } from '@/app/apps/tides/store';
import { allow } from '@/app/embed/[appId]/[surface]/EmbedDriver';
import { WALKTHROUGH, WALKTHROUGH_RESET } from '@/marketing/walkthrough/script';

function setup() {
  const store = createTidesStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TidesStoreContext.Provider value={store}>{children}</TidesStoreContext.Provider>
  );
  const { result } = renderHook(() => useTidesCommands(), { wrapper });
  const run = (id: string) => act(() => result.current.find(c => c.id === id)!.action());
  return { store, run, ids: () => result.current.map(c => c.id) };
}

describe('tides playback commands', () => {
  it('keeps playing when asked to play twice', () => {
    const { store, run } = setup();
    run('tides:play');
    run('tides:play');
    expect(store.get().playing).toBe(true);
    run('tides:pause');
    run('tides:pause');
    expect(store.get().playing).toBe(false);
  });

  it('still toggles from the play button', () => {
    const { store } = setup();
    act(() => store.actions.togglePlay());
    expect(store.get().playing).toBe(true);
    act(() => store.actions.togglePlay());
    expect(store.get().playing).toBe(false);
  });
});

describe('walkthrough playback', () => {
  const windows = WALKTHROUGH.find(s => s.id === 'windows')!;
  const commandIds = (moves: { name: string; args?: Record<string, unknown> }[]) =>
    moves.filter(m => m.name === 'run_command').map(m => m.args!.commandId as string);

  it('only sends moves the embed lets through', () => {
    for (const move of [...WALKTHROUGH.flatMap(s => s.moves), ...WALKTHROUGH_RESET]) {
      expect(allow(move.name, move.args ?? {}), JSON.stringify(move)).not.toBeNull();
    }
  });

  it('plays in the Windows step from any state, and reset stops it', () => {
    const { store, run, ids } = setup();
    const send = (id: string) => {
      expect(ids()).toContain(id);
      run(id);
    };
    act(() => store.actions.togglePlay()); // the visitor pressed play first
    commandIds(windows.moves).forEach(send);
    expect(store.get().playing).toBe(true);
    commandIds(windows.moves).forEach(send);
    expect(store.get().playing).toBe(true);
    commandIds(WALKTHROUGH_RESET).forEach(send);
    expect(store.get().playing).toBe(false);
  });
});
