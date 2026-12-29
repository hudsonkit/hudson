'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { detectApplePlatform } from '../../hooks/useCommandShortcuts';
import { usePlatform } from '../../platform/PlatformContext';
import {
  DEFAULT_WORKSPACE_SHORTCUTS,
  WORKSPACE_SHORTCUTS_CHANNEL,
  isWorkspaceShortcuts,
  type WorkspaceShortcuts,
} from '../../platform/workspaceShortcuts';

// Shared by windows on the same origin. Keep versions separate so a reset
// cannot erase theme, layout, or a newer host's preferences.
const storageKey = 'hudson.workspaceShortcuts.v1';

function readShortcuts(): WorkspaceShortcuts {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null');
    if (isWorkspaceShortcuts(stored)) return stored;
  } catch {
    // A damaged record or disabled storage should never prevent launch.
  }
  return DEFAULT_WORKSPACE_SHORTCUTS;
}

export function useWorkspaceShortcuts() {
  const { channels, commands } = usePlatform();
  const [shortcuts, setShortcuts] = useState<WorkspaceShortcuts>(DEFAULT_WORKSPACE_SHORTCUTS);
  const [notice, setNotice] = useState('');
  const [locked, setLocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const requests = useRef({ revision: 0, saving: false });
  const sessionOnly = useRef<WorkspaceShortcuts | null>(null);

  const install = useCallback(async (next: WorkspaceShortcuts, persist: boolean) => {
    const state = requests.current;
    if (state.saving || !isWorkspaceShortcuts(next)) return false;
    const current = ++state.revision;
    if (persist) {
      state.saving = true;
      setBusy(true);
    }
    try {
      // The macOS menu owns these accelerators even while a guest has focus.
      // Wait for the same set to be accepted before changing labels or storage.
      const supported = channels && await channels.has(WORKSPACE_SHORTCUTS_CHANNEL);
      if (current !== state.revision) return false;
      if (!supported && commands && detectApplePlatform()) {
        setLocked(true);
        setShortcuts(DEFAULT_WORKSPACE_SHORTCUTS);
        return false;
      }
      setLocked(false);
      if (supported && channels) {
        const accepted = await channels.channel(WORKSPACE_SHORTCUTS_CHANNEL).request(next);
        if (current !== state.revision) return false;
        if (accepted !== true) {
          setNotice('A shortcut conflicts with the application menu. Choose another combination.');
          return false;
        }
      }
      setShortcuts(next);
      if (!sessionOnly.current || persist) setNotice('');
      if (persist) {
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(next));
          sessionOnly.current = null;
        } catch {
          sessionOnly.current = next;
          setNotice('Storage is unavailable. Changes apply to this window only.');
        }
      }
      return true;
    } catch {
      if (current === state.revision) setNotice('Could not update the application menu. Try again.');
      return false;
    } finally {
      if (persist) {
        state.saving = false;
        setBusy(false);
      }
    }
  }, [channels, commands]);

  useEffect(() => {
    const state = requests.current;
    const reload = () => { void install(sessionOnly.current ?? readShortcuts(), false); };
    const storage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) {
        sessionOnly.current = null;
        reload();
      }
    };
    reload();
    window.addEventListener('storage', storage);
    // A native application menu may be shared across windows. Reassert the
    // active window's bindings, including session-only edits, when it returns.
    if (channels) window.addEventListener('focus', reload);
    return () => {
      ++state.revision;
      window.removeEventListener('storage', storage);
      window.removeEventListener('focus', reload);
    };
  }, [channels, install]);

  return { shortcuts, locked, busy, notice, save: (next: WorkspaceShortcuts) => install(next, true) };
}
