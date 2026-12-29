import React from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HudsonApp } from '../src/types/app';
import type { TabStore, TabWorkspaceState } from '../src/types/tabs';
import { useTabsController } from '../src/workspace/tabs/controller';
import { createLayout } from '../src/workspace/tabs/layout';
import { createLocalTabStore, createMemoryTabStore, tabStorageKey } from '../src/workspace/tabs/store';

const key = { workspaceId: 'work', windowId: 'main' };
const apps = [{
  id: 'notes', name: 'Notes', mode: 'panel',
  tab: { reuseKey: () => 'note' },
  Provider: ({ children }) => children,
  slots: { Content: () => null },
  hooks: { useCommands: () => [], useStatus: () => ({ label: 'Ready', color: 'emerald' }) },
} as HudsonApp];

function snapshot(id: string): TabWorkspaceState {
  return {
    instances: [{ instanceId: id, appId: 'notes', title: id }],
    layout: createLayout(() => 'group', [id]),
    recentlyClosed: [],
  };
}

function delayedStore() {
  let resolve!: (saved: TabWorkspaceState | null) => void;
  const load = new Promise<TabWorkspaceState | null>((done) => { resolve = done; });
  return { store: { load: () => load, save: vi.fn(async () => {}) }, resolve };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('tab workspace lifetime', () => {
  it('flushes edits on page hide, native quit and unmount, including StrictMode effect replay', async () => {
    const store = createMemoryTabStore({ [tabStorageKey(key)]: snapshot('original') });
    const { result, unmount } = renderHook(() => useTabsController({ apps, store, storeKey: key }), {
      wrapper: React.StrictMode,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    const title = () => store.snapshot(key)?.instances[0]?.title;
    act(() => result.current.tab.setTitle('original', 'hide'));
    window.dispatchEvent(new Event('pagehide'));
    expect(title()).toBe('hide');
    act(() => result.current.tab.setTitle('original', 'quit'));
    result.current.api.flush();
    expect(title()).toBe('quit');
    act(() => result.current.tab.setTitle('original', 'unmount'));
    unmount();
    expect(title()).toBe('unmount');
    expect(result.current.restored).toBe(true);
  });

  it('isolates store replacements even with the same key and reuse target', async () => {
    const first = createMemoryTabStore({ [tabStorageKey(key)]: snapshot('old') });
    const second = delayedStore();
    const { result, rerender } = renderHook(
      (store: TabStore) => useTabsController({ apps, store, storeKey: key }),
      { initialProps: first as TabStore },
    );
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.tab.setTitle('old', 'saved before switching'));
    rerender(second.store);
    expect(result.current.ready).toBe(false);
    expect(result.current.restored).toBe(false);
    expect(result.current.api.tabs).toEqual([]);
    expect(first.snapshot(key)?.instances[0]?.title).toBe('saved before switching');
    act(() => { result.current.api.open({ appId: 'notes', title: 'early' }, { reuse: true }); });
    result.current.api.flush();
    expect(second.store.save).not.toHaveBeenCalled();
    await act(async () => second.resolve(snapshot('incoming')));
    expect(result.current.restored).toBe(true);
    expect(result.current.api.tabs.map(t => t.title)).toEqual(['incoming', 'early']);
  });

  it('does not transfer holds or close handlers to the same tab ID in a different workspace', async () => {
    const store = createMemoryTabStore({
      [tabStorageKey(key)]: snapshot('same'),
      [tabStorageKey({ ...key, workspaceId: 'other' })]: snapshot('same'),
    });
    const { result, rerender } = renderHook(
      (workspaceId) => useTabsController({ apps, store, storeKey: { workspaceId } }),
      { initialProps: key.workspaceId },
    );
    await waitFor(() => expect(result.current.ready).toBe(true));
    const onClose = vi.fn();
    act(() => {
      result.current.tab.holdWork('same', 'draft');
      result.current.tab.holdAwake('same', 'recording');
      result.current.tab.onClose('same', onClose);
      result.current.api.close('same');
    });
    expect(result.current.pendingClose).toBe('same');
    rerender('other');
    expect(result.current.pendingClose).toBeNull();
    expect(result.current.api.heldWork()).toEqual([]);
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.tab.awakeHolds('same')).toEqual([]);
    act(() => result.current.api.close('same'));
    expect(result.current.api.tabs).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('drops cancelled loads and their pending opens when returning to a previous key', async () => {
    const second = delayedStore();
    const third = delayedStore();
    const load = vi.fn().mockResolvedValueOnce(snapshot('first'))
      .mockImplementationOnce(second.store.load).mockImplementationOnce(third.store.load);
    const store = { load, save: vi.fn(async () => {}) };
    const { result, rerender } = renderHook(
      (workspaceId) => useTabsController({ apps, store, storeKey: { workspaceId } }),
      { initialProps: 'a' },
    );
    await waitFor(() => expect(result.current.ready).toBe(true));
    rerender('b');
    act(() => { result.current.api.open({ appId: 'notes', title: 'b only' }); });
    rerender('a');
    expect(result.current.ready).toBe(false);
    await act(async () => second.resolve(snapshot('cancelled')));
    expect(result.current.api.tabs).toEqual([]);
    act(() => { result.current.api.open({ appId: 'notes', title: 'early' }); });
    await act(async () => third.resolve(null));
    expect(result.current.restored).toBe(false);
    expect(result.current.api.tabs.map(t => t.title)).toEqual(['early']);
  });

  it.each(['failed load', 'newer layout', 'partial document'])('keeps the original snapshot untouched after a %s', async (problem) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = snapshot('new');
    const store: TabStore = {
      load: async () => {
        if (problem === 'failed load') throw new Error('offline');
        if (problem === 'partial document') return { layout: original.layout } as TabWorkspaceState;
        return { ...original, layout: { ...original.layout, version: 2 } } as unknown as TabWorkspaceState;
      },
      save: vi.fn(async () => {}),
    };
    const { result, unmount } = renderHook(() => useTabsController({ apps, store, initialTabs: [{ appId: 'notes' }] }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => { result.current.api.open({ appId: 'notes', title: 'temporary' }); });
    result.current.api.flush();
    unmount();
    expect(store.save).not.toHaveBeenCalled();
    expect(result.current.restored).toBe(false);
    expect(result.current.api.tabs.map(t => t.title)).toEqual(['temporary']);
  });

  it.each(['read', 'backup'])('preserves a local snapshot after a %s failure', async (step) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const raw = step === 'read' ? JSON.stringify(snapshot('local')) : '{bad json';
    localStorage.setItem(tabStorageKey(key), raw);
    const storage = vi.spyOn(localStorage, step === 'read' ? 'getItem' : 'setItem');
    storage.mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const store = createLocalTabStore();
    const { result, unmount } = renderHook(() => useTabsController({ apps, store, storeKey: key }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    storage.mockRestore();
    expect(result.current.restored).toBe(false);
    unmount();
    expect(localStorage.getItem(tabStorageKey(key))).toBe(raw);
  });

  it('reports a failed local write without replacing the previous contents', async () => {
    const store = createLocalTabStore();
    await store.save(key, snapshot('first'));
    const storage = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    await expect(store.save(key, snapshot('updated'))).rejects.toThrow('Could not save');
    storage.mockRestore();
    expect(await store.load(key)).toEqual(snapshot('first'));
  });

  it('protects a future local format even if it no longer contains instances', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const raw = JSON.stringify({ layout: { version: 3 }, documents: ['new'] });
    localStorage.setItem(tabStorageKey(key), raw);
    const store = createLocalTabStore();
    const { result, unmount } = renderHook(() => useTabsController({ apps, store, storeKey: key }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    unmount();
    expect(localStorage.getItem(tabStorageKey(key))).toBe(raw);
  });
});
