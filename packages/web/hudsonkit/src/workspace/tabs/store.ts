// ---------------------------------------------------------------------------
// Tab persistence (HUD-015 §5).
//
// - createLocalTabStore: the default store, on the same localStorage backing
//   as usePersistentState. An unreadable snapshot is kept beside the key
//   (`<key>.unreadable`) for recovery, and load returns null.
// - createTabSaver: debounces saves (300 ms) and flushes on demand, so a quit
//   inside the debounce window loses nothing.
// ---------------------------------------------------------------------------
import { safeLocalStorage } from '../../lib/safe-storage';
import type { TabStore, TabStoreKey, TabWorkspaceState } from '../../types/tabs';

export const TAB_SAVE_DEBOUNCE_MS = 300;

type SyncSave = (key: TabStoreKey, state: TabWorkspaceState) => void;
const synchronousSaves = new WeakMap<TabStore['save'], SyncSave>();

function synchronousSave(save: SyncSave): TabStore['save'] {
  const wrapped: TabStore['save'] = async (key, state) => save(key, state);
  synchronousSaves.set(wrapped, save);
  return wrapped;
}

export function tabStorageKey(key: TabStoreKey): string {
  return `hudson.tabs:${key.workspaceId}:${key.windowId}`;
}

// Check before inspecting instances: a newer format may have moved them.
export function assertSupportedTabLayout(value: unknown): void {
  const version = (value as TabWorkspaceState | null)?.layout?.version;
  if (version && version > 1) throw new Error(`Unsupported tab layout version ${version}`);
}

export function createLocalTabStore(): TabStore {
  return {
    async load(key) {
      const storageKey = tabStorageKey(key);
      // Let storage errors reject the load. Treating an access failure as
      // a missing key would allow the controller to overwrite the original.
      if (typeof window === 'undefined') return null;
      const raw = window.localStorage.getItem(storageKey);
      if (raw === null) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Malformed JSON follows the same recovery path as an invalid shape.
      }
      assertSupportedTabLayout(parsed);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as TabWorkspaceState).instances)) {
        if (!safeLocalStorage.setItem(`${storageKey}.unreadable`, raw)) throw new Error('Could not back up unreadable tab workspace');
        return null;
      }
      return parsed as TabWorkspaceState;
    },
    save: synchronousSave((key, state) => {
      if (!safeLocalStorage.setItem(tabStorageKey(key), JSON.stringify(state))) {
        throw new Error('Could not save tab workspace');
      }
    }),
  };
}

/** A store that keeps everything in memory. Useful for tests and previews. */
export function createMemoryTabStore(initial?: Record<string, TabWorkspaceState>): TabStore & {
  snapshot(key: TabStoreKey): TabWorkspaceState | undefined;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    async load(key) {
      const raw = data.get(tabStorageKey(key));
      return raw ? (JSON.parse(raw) as TabWorkspaceState) : null;
    },
    save: synchronousSave((key, state) => {
      data.set(tabStorageKey(key), JSON.stringify(state));
    }),
    snapshot(key) {
      const raw = data.get(tabStorageKey(key));
      return raw ? (JSON.parse(raw) as TabWorkspaceState) : undefined;
    },
  };
}

export interface TabSaver {
  /** Queue a save; the latest state wins. */
  schedule(state: TabWorkspaceState): void;
  /** Write any queued state now. */
  flush(): Promise<boolean>;
  /** Flush, then stop. */
  dispose(): void;
}

export function createTabSaver(
  store: TabStore,
  key: TabStoreKey,
  delay = TAB_SAVE_DEBOUNCE_MS,
  onError?: (error: unknown) => void,
): TabSaver {
  let pending: TabWorkspaceState | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let lastWrite: Promise<boolean> | undefined;
  let writing = false;

  const write = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!pending) return lastWrite ?? Promise.resolve(true);
    const state = pending;
    pending = null;
    // Built-in stores write synchronously even during consecutive exit events.
    const saveSync = synchronousSaves.get(store.save);
    if (saveSync && !writing) {
      let saved = true;
      try {
        saveSync(key, state);
      } catch (error) {
        onError?.(error);
        saved = false;
      }
      lastWrite = Promise.resolve(saved);
      return lastWrite;
    }
    const save = async () => {
      try {
        await store.save(key, state);
        return true;
      } catch (error) {
        onError?.(error);
        return false;
      }
    };
    const write = writing && lastWrite ? lastWrite.then(save) : save();
    writing = true;
    lastWrite = write;
    void write.then(() => { if (lastWrite === write) writing = false; });
    return write;
  };

  return {
    schedule(state) {
      if (disposed) return;
      pending = state;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void write(); }, delay);
    },
    flush: write,
    dispose() {
      void write();
      disposed = true;
    },
  };
}
