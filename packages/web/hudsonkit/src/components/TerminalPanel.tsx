'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

export const TerminalVisibility = createContext(true);

/** Mount on the first reveal. Subsequent hides retain the PTY, renderer and scrollback. */
export function TerminalPanel({ active, children }: { active: boolean; children: ReactNode }) {
  const visible = useContext(TerminalVisibility) && active;
  const [mounted, setMounted] = useState(visible);
  if (!mounted) {
    if (!visible) return null;
    setMounted(true);
  }
  return (
    <TerminalVisibility.Provider value={visible}>
      <div hidden={!active} inert={!visible} className="h-full min-h-0">
        {children}
      </div>
    </TerminalVisibility.Provider>
  );
}
