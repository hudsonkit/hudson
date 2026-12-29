import React, { createRef, useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesCommandQuery, moveCommandSelection } from '../src/components/overlays/commandSearch';
import { PlatformProvider } from '../src/platform/PlatformContext';
import { WEB_ADAPTER } from '../src/platform/defaults';
import type { HudsonApp } from '../src/types/app';
import type { HudsonWorkspace } from '../src/types/workspace';
import { useTab, type TabsHandle } from '../src/workspace/tabs/controller';
import { TabShell } from '../src/workspace/tabs/TabShell';
import { WORKSPACE_COMMAND_SHORTCUTS } from '../src/workspace/tabs/workspaceCommands';
import cases from './fixtures/workspace-commands.json';

function Editor() {
  const { params, holdWork } = useTab();
  const name = String(params);
  useEffect(() => name === 'Draft' ? holdWork('Draft') : undefined, [name, holdWork]);
  return (
    <>
      <input aria-label={name} data-hudson-restore-focus="" defaultValue="writing" />
      <button type="button" aria-label={name + ' options'} data-hudson-command-focus={name === 'Guest' ? '' : undefined} />
    </>
  );
}

function setup({ native = false, keyBindings = true, Content = Editor }: {
  native?: boolean;
  keyBindings?: React.ComponentProps<typeof TabShell>['keyBindings'];
  Content?: typeof Editor;
} = {}) {
  const ref = createRef<TabsHandle>();
  const listeners = new Set<(command: string) => void>();
  const bridge = {
    subscribe: (fn: (command: string) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const send = (command: string) => act(() => listeners.forEach((fn) => fn(command)));
  const perform = vi.fn();
  const app: HudsonApp = {
    id: 'note', name: 'Note', mode: 'panel', multiInstance: 'spawnable',
    Provider: ({ children }) => <>{children}</>,
    slots: { Content },
    hooks: {
      useCommands: () => [
        { id: 'notes:format', label: 'Format Selection', action: perform },
        { id: 'notes:preview', label: 'Preview Note', action: () => {
          ref.current!.open({ appId: 'note', title: 'Preview', params: 'Preview' }, { placement: 'right' });
        } },
        { id: 'tabs.switch', label: 'Overridden', action: perform },
      ],
      useStatus: () => ({ label: 'READY', color: 'emerald' }),
    },
  };
  const workspace = { id: 'workspace', name: 'Writing', apps: [{ app }] } as unknown as HudsonWorkspace;
  render(
    <PlatformProvider adapter={{ ...WEB_ADAPTER, commands: native ? bridge : undefined }}>
      <TabShell ref={ref} workspace={workspace} store={null} managedTheme={false} keyBindings={keyBindings}
        initialTabs={['Draft', 'Meeting Notes', 'Guest'].map(title => ({ appId: 'note', params: title, title }))} />
    </PlatformProvider>,
  );
  const editor = screen.getByRole('textbox', { name: 'Draft' }) as HTMLInputElement;
  act(() => editor.focus());
  editor.setSelectionRange(2, 5);
  return { ref, send, perform, editor };
}

const input = () => screen.getByRole('combobox');
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const key = (key: string, options?: KeyboardEventInit) => fireEvent.keyDown(document.activeElement!, { key, ...options });

function switchToLazyTab(name: string) {
  let resolve!: () => void;
  const LazyEditor = React.lazy(() => new Promise<{ default: typeof Editor }>((done) => {
    resolve = () => done({ default: Editor });
  }));
  function Content() {
    return useTab().params === name
      ? <React.Suspense fallback="Loading"><LazyEditor /></React.Suspense>
      : <Editor />;
  }
  const { ref } = setup({ Content });
  key('p', { metaKey: true });
  type(name);
  key('Enter');
  const fallback = screen.getByRole('tab', { selected: true, name });
  expect(fallback).toHaveFocus();
  return { fallback, ref, reveal: async () => act(async () => resolve()) };
}

beforeEach(() => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 920, bottom: 500, width: 920, height: 500, toJSON: () => ({}),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('shared workspace commands', () => {
  it('matches the native shortcuts, query and selection cases', () => {
    expect(WORKSPACE_COMMAND_SHORTCUTS).toEqual(cases.shortcuts);
    for (const { label, query, expected } of cases.matches) expect(matchesCommandQuery(label, query)).toBe(expected);
    for (const { count, index, delta, expected } of cases.moves) expect(moveCommandSelection(count, index, delta)).toBe(expected);
  });

  it('keeps one origin while switching modes through the palette and returns the selection on Escape', () => {
    const { editor, perform } = setup();
    key('k', { metaKey: true });
    type('tab switch');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    key('Enter');
    expect(input()).toHaveAccessibleName('Search tabs');
    expect(input()).toHaveValue('');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    key('ArrowUp');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Guest');
    key('ArrowDown');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Draft');
    key('P', { metaKey: true, shiftKey: true });
    expect(input()).toHaveAccessibleName('Command palette');
    key('Escape');
    expect(editor).toHaveFocus();
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
    expect(perform).not.toHaveBeenCalled();
  });

  it('routes the bridge once, preserves the original shortcut and respects an explicit focus request', () => {
    const { send, perform, editor, ref } = setup({ native: true });
    key('p', { metaKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    send('palette.toggle');
    type('format');
    key('Enter', { isComposing: true });
    key('Enter', { repeat: true });
    key('Enter', { ctrlKey: true });
    expect(perform).not.toHaveBeenCalled();
    key('Enter');
    expect(perform).toHaveBeenCalledTimes(1);
    expect(editor).toHaveFocus();
    key('k', { metaKey: true });
    expect(input()).toHaveAccessibleName('Command palette');
    send('tabs.switch');
    send('tabs.close');
    expect(ref.current!.tabs).toHaveLength(3);
    send('palette.toggle');
    expect(input()).toHaveAccessibleName('Command palette');
    const button = screen.getByRole('button', { name: 'Draft options' });
    act(() => button.focus());
    send('palette.toggle');
    expect(button).toHaveFocus();
  });

  it('follows an app command into a new split without reactivating the original editor', () => {
    const { editor } = setup();
    key('k', { metaKey: true });
    type('preview');
    key('Enter');
    expect(editor).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Preview' })).toHaveFocus();
  });

  it('distinguishes guest command focus from restore focus and handles pointer activation', () => {
    const { ref } = setup();
    act(() => { ref.current!.runCommand('tabs.switch'); });
    fireEvent.click(screen.getByRole('option', { name: 'Guest' }));
    expect(screen.getByRole('button', { name: 'Guest options' })).toHaveFocus();
    key('p', { metaKey: true });
    type('NOTES  mee');
    key('Enter');
    expect(screen.getByRole('textbox', { name: 'Meeting Notes' })).toHaveFocus();
  });

  it.each(['Guest', 'Meeting Notes'])('hands focus to the marked control when lazy %s mounts', async (name) => {
    const { reveal } = switchToLazyTab(name);
    await reveal();
    const target = name === 'Guest'
      ? screen.getByRole('button', { name: 'Guest options' })
      : screen.getByRole('textbox', { name });
    expect(target).toHaveFocus();
  });

  it.each(['key', 'pointer', 'focus', 'navigate'])('cancels a pending focus handoff on %s', async (cause) => {
    const { fallback, ref, reveal } = switchToLazyTab('Meeting Notes');
    if (cause === 'key') key('a');
    if (cause === 'pointer') fireEvent.pointerDown(fallback);
    if (cause === 'focus') {
      const button = screen.getByRole('button', { name: 'New tab' });
      act(() => { button.focus(); button.blur(); });
    }
    if (cause === 'navigate') {
      const tabs = ref.current!.tabs;
      act(() => ref.current!.focus(tabs[0].instanceId));
      act(() => ref.current!.focus(tabs[1].instanceId));
    }
    const owner = document.activeElement;
    await reveal();
    expect(screen.getByRole('textbox', { name: 'Meeting Notes' })).not.toHaveFocus();
    expect(document.activeElement).toBe(owner);
  });

  it('reveals a hidden dock and disambiguates repeated tab names', () => {
    const { ref } = setup();
    act(() => { ref.current!.open({ appId: 'note', title: 'Draft', params: 'Dock' }, { placement: { dock: 'bottom' } }); });
    act(() => { ref.current!.runCommand('tabs.dock.bottom'); });
    expect(screen.queryByRole('textbox', { name: 'Dock' })).toBeNull();
    key('p', { metaKey: true });
    type('draft');
    expect(screen.getByRole('option', { name: /Pane 1/ })).toBeTruthy();
    type('bottom draft');
    key('Enter');
    expect(screen.getByRole('textbox', { name: 'Dock' })).toHaveFocus();
  });

  it('does not retarget a highlighted Close Tab when the active tab changes', () => {
    const { ref } = setup();
    key('k', { metaKey: true });
    type('close tab');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Close Tab');
    const id = ref.current!.tabs[1].instanceId;
    act(() => ref.current!.focus(id));
    expect(input()).toHaveValue('close tab');
    expect(input()).not.toHaveAttribute('aria-activedescendant');
    key('Enter');
    expect(input()).toHaveFocus();
    expect(ref.current!.tabs).toHaveLength(3);
  });

  it('does not run another result when the selected tab closes during search', () => {
    const { ref } = setup();
    const id = ref.current!.tabs[1].instanceId;
    key('p', { metaKey: true });
    type('t');
    key('ArrowDown');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Meeting');
    act(() => ref.current!.close(id));
    expect(input()).toHaveValue('t');
    expect(input()).not.toHaveAttribute('aria-activedescendant');
    key('Enter');
    expect(input()).toHaveFocus();
    key('ArrowUp');
    key('Enter');
    expect(screen.getByRole('button', { name: 'Guest options' })).toHaveFocus();
  });

  it('keeps a close confirmation modal and restores the editor if cancelled', () => {
    const { editor, send } = setup({ native: true });
    send('palette.toggle');
    type('close tab');
    key('Enter');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    send('tabs.switch');
    send('palette.toggle');
    key('k', { metaKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    key('Escape');
    expect(editor).toHaveFocus();
  });

  it('ignores consumed events, composition, repeats and extra modifiers without hijacking Print', () => {
    const { editor } = setup({ keyBindings: false });
    expect(key('p', { metaKey: true })).toBe(true);
    key('k', { ctrlKey: true });
    key('k', { metaKey: true, ctrlKey: true });
    key('p', { metaKey: true, shiftKey: true, altKey: true });
    key('k', { metaKey: true, isComposing: true });
    key('k', { metaKey: true, keyCode: 229 });
    key('k', { metaKey: true, repeat: true });
    editor.addEventListener('keydown', e => e.preventDefault(), { once: true });
    key('k', { metaKey: true });
    expect(editor).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lets a page unbind each shell action', () => {
    setup({ keyBindings: { 'palette.toggle': '', 'tabs.switch': '' } });
    expect(key('p', { metaKey: true })).toBe(true);
    expect(key('P', { metaKey: true, shiftKey: true })).toBe(true);
    expect(key('k', { metaKey: true })).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps Ctrl+P in an xterm with a page binding and no bridge', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    setup({ keyBindings: { 'tabs.switch': 'Mod+P' } });
    const terminal = screen.getByRole('button', { name: 'Draft options' });
    terminal.classList.add('xterm');
    act(() => terminal.focus());
    expect(key('p', { ctrlKey: true })).toBe(true);
    expect(terminal).toHaveFocus();
    terminal.classList.remove('xterm');
    key('p', { ctrlKey: true });
    expect(input()).toHaveAccessibleName('Search tabs');
  });

  it('preserves terminal control keys on non-Apple hosts while supporting Ctrl shortcuts elsewhere', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    const { editor } = setup({ native: true });
    editor.setAttribute('data-hudson-terminal', 'active');
    expect(key('p', { ctrlKey: true })).toBe(true);
    expect(key('k', { ctrlKey: true })).toBe(true);
    expect(editor).toHaveFocus();
    editor.removeAttribute('data-hudson-terminal');
    key('p', { ctrlKey: true });
    expect(input()).toHaveAccessibleName('Search tabs');
    type('nothing matches');
    key('ArrowDown');
    key('Enter');
    expect(input()).toHaveFocus();
    key('Escape');
    expect(editor).toHaveFocus();
  });
});
