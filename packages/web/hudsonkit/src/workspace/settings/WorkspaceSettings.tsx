'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { detectApplePlatform } from '../../hooks/useCommandShortcuts';
import { RotateCcw, Settings, X } from '../../icons';
import {
  DEFAULT_WORKSPACE_SHORTCUTS,
  workspaceShortcutError,
  type WorkspaceShortcuts,
} from '../../platform/workspaceShortcuts';
import { useOptionalTheme } from '../../theme';
import { hasThemeUrlOverride } from '../../theme/ThemeProvider';
import { SettingsSection } from './components';

export const WORKSPACE_APPEARANCES = ['system', 'light', 'dark'] as const;
const templates = ['hudson', 'editorial', 'drafting'];
const actions = [
  ['palette.toggle', 'Command palette'],
  ['tabs.switch', 'Search tabs'],
] as const;
const field = 'h-8 rounded border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const focus = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export interface WorkspaceSettingsProps {
  shortcuts: WorkspaceShortcuts;
  onApply: (shortcuts: WorkspaceShortcuts) => Promise<boolean>;
  onClose: () => void;
  /** Optional additional conflicts with host or app bindings. */
  conflict?: (shortcuts: WorkspaceShortcuts) => string | undefined;
  busy?: boolean;
  notice?: string;
  readOnly?: boolean;
}

function Appearance() {
  const theme = useOptionalTheme();
  if (!theme) return null;
  return (
    <SettingsSection label="Appearance">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span>Mode</span>
        <div role="group" aria-label="Appearance" className="flex justify-between w-48 rounded-md border border-border bg-muted p-0.5">
          {WORKSPACE_APPEARANCES.map(mode => {
            const label = mode[0].toUpperCase() + mode.slice(1);
            return (
              <button
                key={mode}
                type="button"
                aria-label={label}
                aria-pressed={theme.theme === mode}
                onClick={() => theme.setTheme(mode)}
                className={`${focus} rounded px-3 py-1.5 font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
      <label className="flex items-center justify-between gap-2 flex-wrap">
        Theme
        <select
          aria-label="Theme"
          value={theme.template}
          onChange={event => theme.setTemplate(event.currentTarget.value)}
          className={`${field} w-48`}
        >
          {!templates.includes(theme.template) && <option value={theme.template}>{theme.template}</option>}
          {templates.map(name => <option key={name} value={name}>{name[0].toUpperCase() + name.slice(1)}</option>)}
        </select>
      </label>
      {hasThemeUrlOverride() && (
        <p className="text-muted-foreground">Temporary preview. Appearance changes won’t be saved.</p>
      )}
    </SettingsSection>
  );
}

/** Mount while open. TabShell preserves the originating editor across palette and Settings. */
export function WorkspaceSettings({ shortcuts, onApply, onClose, busy, notice, readOnly, conflict }: WorkspaceSettingsProps) {
  const close = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<WorkspaceShortcuts | null>(null);
  const current = draft ?? shortcuts;
  const error = readOnly ? undefined : workspaceShortcutError(current) ?? conflict?.(current);
  const mod = detectApplePlatform() ? '⌘' : 'Ctrl';
  const dirty = actions.some(([id]) => current[id] !== shortcuts[id]);

  useEffect(() => { close.current?.focus({ preventScroll: true }); }, []);

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w') event.preventDefault();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!event.repeat) onClose();
    }
    if (event.key !== 'Tab') return;
    const fields = event.currentTarget.querySelectorAll<HTMLElement>(':is(button, input, select):not([disabled])');
    const first = fields[0];
    const last = fields[fields.length - 1];
    if (event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  async function apply(next: WorkspaceShortcuts) {
    if (busy || readOnly || workspaceShortcutError(next) || conflict?.(next)) return;
    if (await onApply(next)) setDraft(null);
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-background/45 backdrop-blur-[2px] pointer-events-auto"
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        data-hudson-settings=""
        onKeyDown={handleKey}
        onMouseDown={event => {
          // Clicking a section heading or empty space must not move focus to the page.
          if (!(event.target as Element).closest('button, input, select, label')) event.preventDefault();
        }}
        className="w-[460px] max-w-[94vw] max-h-[90vh] overflow-y-auto rounded-lg border border-border bg-popover text-foreground text-xs shadow-2xl"
      >
        <header className="flex items-center gap-2 border-b border-border px-6 py-3">
          <Settings size={15} aria-hidden="true" />
          <h2 className="flex-1 text-sm font-semibold">Settings</h2>
          <button
            ref={close}
            type="button"
            aria-label="Close settings"
            className={`${focus} rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground`}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>
        <Appearance />
        <SettingsSection label="Keyboard shortcuts">
          {actions.map(([id, label]) => {
            const chord = current[id];
            const prefix = chord.slice(0, chord.lastIndexOf('+') + 1);
            const key = chord.slice(prefix.length);
            return (
              <div key={id} className="flex items-center justify-between gap-2 flex-wrap">
                <span>{label}</span>
                {readOnly ? <kbd>{chord.replace('Mod', mod) || 'Unbound'}</kbd> : (
                  <div className="flex items-center justify-between w-48 font-mono">
                    <select
                      aria-label={label + ' modifiers'}
                      className={`${field} w-32`}
                      value={prefix}
                      aria-disabled={busy}
                      onChange={event => { if (!busy) setDraft({ ...current, [id]: event.currentTarget.value + key }); }}
                    >
                      <option value="Mod+">{mod}</option>
                      <option value="Mod+Shift+">{mod} + Shift</option>
                    </select>
                    <span className="text-muted-foreground" aria-hidden="true">+</span>
                    <input
                      aria-label={label + ' key'}
                      className={`${field} w-10 text-center uppercase`}
                      value={key}
                      maxLength={1}
                      readOnly={busy}
                      autoComplete="off"
                      onFocus={event => event.currentTarget.select()}
                      onClick={event => event.currentTarget.select()}
                      onChange={event => setDraft({ ...current, [id]: prefix + event.currentTarget.value.toUpperCase() })}
                    />
                  </div>
                )}
              </div>
            );
          })}
          {readOnly && <p className="text-muted-foreground">This app manages its own keyboard shortcuts.</p>}
          {(error || notice) && <p role="alert" className="text-destructive">{error || notice}</p>}
        </SettingsSection>
        {!readOnly && (
          <footer className="flex items-center justify-between gap-2 flex-wrap px-6 py-4">
            <button
              type="button"
              className={`${focus} inline-flex items-center gap-1.5 rounded py-1.5 text-muted-foreground hover:text-foreground`}
              onClick={() => void apply(DEFAULT_WORKSPACE_SHORTCUTS)}
              aria-disabled={busy}
            >
              <RotateCcw size={12} aria-hidden="true" /> Reset shortcuts
            </button>
            <button
              type="button"
              className={`${focus} rounded bg-foreground text-background font-medium px-3 py-2 aria-disabled:opacity-50`}
              onClick={() => { if (dirty) void apply(current); }}
              aria-disabled={busy || !!error || !dirty}
            >
              Apply shortcuts
            </button>
          </footer>
        )}
      </div>
    </div>
  );
}
