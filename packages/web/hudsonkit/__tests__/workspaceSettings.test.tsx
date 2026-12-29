import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformProvider } from '../src/platform/PlatformContext';
import { WEB_ADAPTER } from '../src/platform/defaults';
import { DEFAULT_WORKSPACE_SHORTCUTS, isWorkspaceShortcuts, WORKSPACE_SHORTCUTS_CHANNEL } from '../src/platform/bridgeProtocol';
import type { HudsonApp } from '../src/types/app';
import type { HudsonWorkspace } from '../src/types/workspace';
import { WORKSPACE_APPEARANCES } from '../src/workspace/settings/WorkspaceSettings';
import { TabShell } from '../src/workspace/tabs/TabShell';
import { WORKSPACE_SETTINGS_COMMAND } from '../src/workspace/tabs/workspaceCommands';
import cases from './fixtures/workspace-settings.json';

const storageKey = 'hudson.workspaceShortcuts.v1';
const custom = { 'palette.toggle': 'Mod+Shift+K', 'tabs.switch': 'Mod+Shift+L' };
const app: HudsonApp = {
  id: 'note', name: 'Note', mode: 'panel',
  Provider: ({ children }) => <>{children}</>,
  slots: { Content: () => <input aria-label="Draft" data-hudson-restore-focus="" defaultValue="writing" /> },
  hooks: {
    useCommands: () => [
      { id: 'settings.open', label: 'Settings override', action: vi.fn() },
      { id: 'note:edit', label: 'Edit note', shortcut: 'Cmd+E', action: vi.fn() },
    ],
    useStatus: () => ({ label: 'READY', color: 'emerald' }),
  },
};
const workspace = { id: 'workspace', name: 'Writing', apps: [{ app }] } as unknown as HudsonWorkspace;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const key = (key: string, options?: KeyboardEventInit) => fireEvent.keyDown(document.activeElement!, { key, ...options });
const open = () => fireEvent.click(button(/^Settings/));
const apply = async (name = 'Apply shortcuts') => act(async () => { fireEvent.click(button(name)); });
const edit = () => {
  change('Command palette key', 'k');
  change('Search tabs modifiers', 'Mod+Shift+');
  change('Search tabs key', 'l');
};

async function setup(request?: (message?: unknown) => Promise<unknown>, keyBindings: React.ComponentProps<typeof TabShell>['keyBindings'] = true) {
  let send!: (command: string) => void;
  const channel = vi.fn((name: string) => ({ name, request: request!, post: vi.fn(), subscribe: () => () => {} }));
  const adapter = request ? {
    ...WEB_ADAPTER,
    commands: { subscribe: (listener: typeof send) => { send = listener; return () => {}; } },
    channels: { has: async (name: string) => name === WORKSPACE_SHORTCUTS_CHANNEL, channel },
  } : WEB_ADAPTER;
  const view = render(
    <PlatformProvider adapter={adapter}>
      <TabShell workspace={workspace} keyBindings={keyBindings} store={null} />
    </PlatformProvider>,
  );
  await act(async () => {});
  const editor = screen.getByLabelText('Draft') as HTMLInputElement;
  act(() => editor.focus());
  editor.setSelectionRange(2, 5);
  return { ...view, editor, send: (id: string) => act(() => send(id)), channel };
}

let media: EventTarget & { matches: boolean };
beforeEach(() => {
  media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 920, bottom: 500, width: 920, height: 500, toJSON: () => ({}),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  window.localStorage.clear();
  delete document.documentElement.dataset.hudsonTheme;
  delete document.documentElement.dataset.hudsonTemplate;
});

describe('shared workspace settings', () => {
  it('agrees on the settings command, appearance choices and complete binding pairs', () => {
    expect(WORKSPACE_SETTINGS_COMMAND).toEqual(cases.settings);
    expect(WORKSPACE_APPEARANCES).toEqual(cases.appearance);
    expect(DEFAULT_WORKSPACE_SHORTCUTS).toEqual(cases.defaults);
    for (const { shortcuts, valid } of cases.cases) {
      expect(isWorkspaceShortcuts(shortcuts), JSON.stringify(shortcuts)).toBe(valid);
    }
  });

  it('retains the editor selection through command search, Settings and modal keyboard navigation', async () => {
    const { editor } = await setup();
    key('K', { metaKey: true });
    fireEvent.change(screen.getByRole('combobox', { name: 'Command palette' }), { target: { value: 'settings' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    key('Enter');
    expect(button('Close settings')).toHaveFocus();
    key('Tab', { shiftKey: true });
    expect(button('Apply shortcuts')).toHaveFocus();
    key('Tab');
    expect(button('Close settings')).toHaveFocus();
    expect(key('w', { metaKey: true })).toBe(false);
    key('Escape', { isComposing: true });
    key('Escape', { repeat: true });
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    key('Escape');
    expect(editor).toHaveFocus();
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
  });

  it('switches appearance live, follows system changes, and restores both fields alongside existing settings', async () => {
    window.localStorage.setItem('hudson.theme', JSON.stringify({ font: 14 }));
    const { unmount, editor } = await setup();
    key(',', { metaKey: true });
    const root = document.documentElement;
    expect(button('System')).toHaveAttribute('aria-pressed', 'true');
    act(() => { media.matches = true; media.dispatchEvent(new Event('change')); });
    expect(root.dataset.hudsonTheme).toBe('dark');
    fireEvent.click(button('Light'));
    expect(root.dataset.hudsonTheme).toBe('light');
    fireEvent.click(button('Dark'));
    change('Theme', 'editorial');
    expect(root.dataset).toMatchObject({ hudsonTheme: 'dark', hudsonTemplate: 'editorial' });
    change('Theme', 'drafting');
    expect(JSON.parse(window.localStorage.getItem('hudson.theme')!)).toEqual({ font: 14, theme: 'dark', template: 'drafting' });
    fireEvent.click(button('Close settings'));
    expect(editor).toHaveFocus();
    unmount();
    await setup();
    open();
    expect(button('Dark')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Theme')).toHaveValue('drafting');
  });

  it('can save new appearance choices after a partial theme write', async () => {
    window.localStorage.setItem('hudson.theme', '{"theme":');
    const { unmount } = await setup();
    open();
    fireEvent.click(button('Dark'));
    change('Theme', 'editorial');
    unmount();
    await setup();
    open();
    expect(button('Dark')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Theme')).toHaveValue('editorial');
  });

  it('identifies a URL preview and never persists it', async () => {
    window.history.replaceState(null, '', '/?template=editorial');
    await setup();
    open();
    expect(screen.getByText(/temporary preview/i)).toBeVisible();
    fireEvent.click(button('Dark'));
    expect(window.localStorage.getItem('hudson.theme')).toBeNull();
  });

  it('rejects reserved, duplicate, app and page bindings without changing saved shortcuts', async () => {
    await setup(undefined, { 'tabs.close': 'Cmd+D' });
    open();
    for (const [letter, reason] of [['w', 'reserved'], ['e', 'Edit note'], ['d', 'tabs.close']]) {
      change('Search tabs key', letter);
      expect(screen.getByRole('alert')).toHaveTextContent(reason);
      await apply();
    }
    change('Search tabs key', 'p');
    change('Search tabs modifiers', 'Mod+Shift+');
    expect(screen.getByRole('alert')).toHaveTextContent('different shortcuts');
    await apply();
    expect(window.localStorage.getItem(storageKey)).toBeNull();
  });

  it('applies and restores a pair, updates labels and routing, then resets both bindings', async () => {
    const { unmount } = await setup();
    open();
    edit();
    await apply();
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual(custom);
    key('Escape');
    expect(button('Command palette (⌘⇧K)')).toBeVisible();
    expect(key('p', { metaKey: true })).toBe(true);
    key('k', { metaKey: true, shiftKey: true });
    expect(screen.getByRole('option', { name: /Switch Tab/ })).toHaveTextContent('⌘⇧L');
    unmount();
    await setup();
    key('l', { metaKey: true, shiftKey: true });
    expect(screen.getByRole('combobox', { name: 'Search tabs' })).toHaveFocus();
    key(',', { metaKey: true });
    await apply('Reset shortcuts');
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual(cases.defaults);
    key('Escape');
    expect(key('l', { metaKey: true, shiftKey: true })).toBe(true);
    key('p', { metaKey: true });
    expect(screen.getByRole('combobox', { name: 'Search tabs' })).toHaveFocus();
  });

  it('waits for native menu acceptance and suppresses competing commands while Settings is open', async () => {
    const request = vi.fn(async () => true);
    const { send, channel, editor } = await setup(request);
    expect(channel).toHaveBeenCalledWith('hudson.workspaceShortcuts');
    expect(request).toHaveBeenCalledWith(cases.defaults);
    send('settings.open');
    send('tabs.close');
    send('palette.toggle');
    send('tabs.switch');
    edit();
    request.mockResolvedValueOnce(false);
    await apply();
    expect(screen.getByRole('alert')).toHaveTextContent('application menu');
    expect(window.localStorage.getItem(storageKey)).toBeNull();
    expect(button('Command palette (⌘⇧P)')).toBeVisible();
    await apply();
    expect(request).toHaveBeenLastCalledWith(custom);
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual(custom);
    key('Escape');
    expect(editor).toHaveFocus();
    expect(key('l', { metaKey: true, shiftKey: true })).toBe(true);
    send('tabs.switch');
    expect(screen.getByRole('combobox', { name: 'Search tabs' })).toHaveFocus();
  });

  it('ignores invalid storage and applies synchronized changes without taking Ctrl shortcuts from terminals', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    window.localStorage.setItem(storageKey, JSON.stringify({ ...custom, 'tabs.switch': 'Mod+W' }));
    const { editor } = await setup();
    expect(button('Command palette (Ctrl+Shift+P)')).toBeVisible();
    window.localStorage.setItem(storageKey, JSON.stringify(custom));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: storageKey })); });
    editor.classList.add('xterm');
    expect(key('l', { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(key(',', { ctrlKey: true })).toBe(true);
    editor.classList.remove('xterm');
    key(',', { ctrlKey: true, isComposing: true });
    expect(editor).toHaveFocus();
    key('l', { ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('combobox', { name: 'Search tabs' })).toHaveFocus();
  });

  it('keeps edits usable when storage denies writes', async () => {
    await setup();
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('locked'); });
    open();
    edit();
    await apply();
    expect(screen.getByRole('alert')).toHaveTextContent('this window only');
    key('Escape');
    key('l', { metaKey: true, shiftKey: true });
    expect(screen.getByRole('combobox', { name: 'Search tabs' })).toHaveFocus();
  });
});
