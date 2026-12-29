import React, { createRef, useEffect, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformProvider } from '../src/platform/PlatformContext';
import { WEB_ADAPTER } from '../src/platform/defaults';
import type { PlatformAdapter } from '../src/platform/types';
import type { HudsonApp } from '../src/types/app';
import type { HudsonWorkspace } from '../src/types/workspace';
import { useTab, type TabsHandle } from '../src/workspace/tabs/controller';
import { DEFAULT_PANELS, WORKSPACE_PANEL_COMMANDS_CHANNEL } from '../src/workspace/tabs/panels';
import { createMemoryTabStore } from '../src/workspace/tabs/store';
import { TabShell } from '../src/workspace/tabs/TabShell';

function Editor() {
  const { params, holdWork } = useTab();
  useEffect(() => params === 'Held' ? holdWork('Held work') : undefined, [params, holdWork]);
  return <input aria-label={String(params ?? 'Editor')} data-hudson-restore-focus defaultValue="workspace document" />;
}

function app(id: string, slots: Partial<HudsonApp['slots']> = {}): HudsonApp {
  return {
    id, name: id, mode: 'panel', multiInstance: 'spawnable',
    Provider: ({ children }) => <>{children}</>,
    slots: { Content: Editor, ...slots },
    hooks: { useCommands: () => [], useStatus: () => ({ label: 'READY', color: 'emerald' }) },
  };
}

const workspace: HudsonWorkspace = {
  id: 'editing', name: 'Editing', mode: 'panel', apps: [{ app: app('note') }],
};
const panels = {
  sidebar: <input aria-label="Navigation" defaultValue="tree" />,
  inspector: <input aria-label="Properties" />,
  bottom: <input aria-label="Console" />,
};

function mount(props: Partial<ComponentProps<typeof TabShell>> = {}, adapter: PlatformAdapter = WEB_ADAPTER) {
  const ref = createRef<TabsHandle>();
  const result = render(
    <PlatformProvider adapter={adapter}>
      <TabShell ref={ref} workspace={workspace} store={null} managedTheme={false} panels={panels} {...props} />
    </PlatformProvider>,
  );
  return { ref, ...result };
}

const toggle = (name: string) => screen.getByRole('button', { name: 'Toggle ' + name });
const separator = (name: string) => screen.getByRole('separator', { name: 'Resize ' + name });
const editor = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Editor' });
const viewportObservers = new Set<() => void>();
let viewport = { width: 1360, height: 840 };

beforeEach(() => {
  viewport = { width: 1360, height: 840 };
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
    x: 0, y: 0, left: 0, top: 0, right: viewport.width, bottom: viewport.height,
    width: viewport.width, height: viewport.height, toJSON: () => ({}),
  }));
  vi.stubGlobal('ResizeObserver', class {
    update: () => void;
    constructor(update: () => void) { this.update = update; }
    observe() { viewportObservers.add(this.update); }
    unobserve() {}
    disconnect() { viewportObservers.delete(this.update); }
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TabShell workspace panels', () => {
  it('keeps editor focus, panel state and dock groups when toggled', () => {
    const { ref } = mount({
      initialTabs: [
        { appId: 'note', params: 'Editor' },
        { appId: 'note', params: 'Dock editor', placement: { dock: 'right' } },
      ],
    });
    const documentEditor = editor();
    const navigation = screen.getByRole('textbox', { name: 'Navigation' });
    const rightDock = document.querySelector('[data-dock="right"]');
    expect(rightDock).toBeInTheDocument();
    fireEvent.change(navigation, { target: { value: 'Edited navigation' } });
    act(() => documentEditor.focus());
    documentEditor.setSelectionRange(3, 7);

    expect(fireEvent.pointerDown(toggle('Sidebar'), { button: 0 })).toBe(false);
    expect(fireEvent.mouseDown(toggle('Sidebar'))).toBe(false);
    fireEvent.click(toggle('Sidebar'));
    expect(toggle('Sidebar')).toHaveAttribute('aria-pressed', 'false');
    expect(navigation).not.toBeVisible();
    expect(documentEditor).toHaveFocus();
    expect(documentEditor.selectionStart).toBe(3);
    expect(document.querySelector('[data-dock="right"]')).toBe(rightDock);

    act(() => { expect(ref.current?.runCommand('panels.sidebar.toggle')).toBe(true); });
    expect(screen.getByRole('textbox', { name: 'Navigation' })).toBe(navigation);
    expect(navigation).toHaveValue('Edited navigation');
    expect(editor()).toBe(documentEditor);
    expect(documentEditor).toHaveFocus();
  });

  it('uses focused app slots, retaining their mounted DOM when switching tabs', () => {
    const builtIn: HudsonWorkspace = {
      ...workspace,
      apps: [
        { app: app('folder', {
          LeftPanel: () => <input aria-label="Folder navigation" />,
          Inspector: () => <input aria-label="Modern inspector" />,
          RightPanel: () => <input aria-label="Unused fallback" />,
        }) },
        { app: app('scratch') },
      ],
    };
    const { ref } = mount({ workspace: builtIn, panels: undefined });
    const navigation = screen.getByRole('textbox', { name: 'Folder navigation' });
    expect(screen.queryByRole('button', { name: 'Toggle Bottom Panel' })).not.toBeInTheDocument();
    fireEvent.click(toggle('Inspector'));
    expect(screen.getByRole('textbox', { name: 'Modern inspector' })).toBeVisible();
    expect(screen.queryByLabelText('Unused fallback')).not.toBeInTheDocument();
    const first = ref.current!.tabs[0]!.instanceId;
    act(() => navigation.focus());
    act(() => { ref.current!.open({ appId: 'scratch', params: 'Scratch editor' }); });
    expect(screen.queryByRole('button', { name: 'Toggle Sidebar' })).not.toBeInTheDocument();
    expect(navigation).not.toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Scratch editor' })).toHaveFocus();
    act(() => ref.current!.focus(first));
    expect(screen.getByRole('textbox', { name: 'Folder navigation' })).toBe(navigation);
  });

  it('resizes with the keyboard and pointer, cancels live drags, and resets sizes independently of visibility', () => {
    const { ref } = mount();
    const sidebar = separator('Sidebar');
    const start = DEFAULT_PANELS.sidebar.size;
    fireEvent.keyDown(sidebar, { key: 'ArrowRight' });
    expect(sidebar).toHaveAttribute('aria-valuenow', String(start + 8));
    fireEvent.keyDown(sidebar, { key: 'ArrowRight', shiftKey: true });
    expect(sidebar).toHaveAttribute('aria-valuenow', String(start + 40));

    const drag = (x: number) => {
      fireEvent.pointerDown(sidebar, { button: 0, pointerId: 1, clientX: start + 40 });
      fireEvent.pointerMove(sidebar, { pointerId: 1, clientX: x });
      expect(sidebar).toHaveAttribute('aria-valuenow', String(x));
    };
    drag(300);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(sidebar).toHaveAttribute('aria-valuenow', String(start + 40));
    drag(295);
    fireEvent.pointerCancel(sidebar, { pointerId: 1 });
    expect(sidebar).toHaveAttribute('aria-valuenow', String(start + 40));
    drag(295);
    viewport = { width: 390, height: 840 };
    act(() => viewportObservers.forEach(update => update()));
    expect(sidebar).not.toBeVisible();
    viewport = { width: 1360, height: 840 };
    act(() => viewportObservers.forEach(update => update()));
    fireEvent.pointerUp(sidebar, { pointerId: 1, clientX: 295 });
    expect(sidebar).toHaveAttribute('aria-valuenow', String(start + 40));
    drag(310);
    fireEvent.pointerUp(sidebar, { pointerId: 1, clientX: 310 });
    expect(sidebar).toHaveAttribute('aria-valuenow', '310');

    fireEvent.doubleClick(sidebar);
    expect(sidebar).toHaveAttribute('aria-valuenow', String(start));
    fireEvent.keyDown(sidebar, { key: 'Home' });
    expect(sidebar).toHaveAttribute('aria-valuenow', sidebar.getAttribute('aria-valuemin'));
    fireEvent.keyDown(sidebar, { key: 'End' });
    expect(sidebar).toHaveAttribute('aria-valuenow', sidebar.getAttribute('aria-valuemax'));
    fireEvent.keyDown(sidebar, { key: 'Enter' });
    expect(sidebar).toHaveAttribute('aria-valuenow', String(start));
    fireEvent.click(toggle('Bottom Panel'));
    const bottom = separator('Bottom Panel');
    fireEvent.keyDown(bottom, { key: 'ArrowUp' });
    expect(bottom).toHaveAttribute('aria-valuenow', String(DEFAULT_PANELS.bottom.size + 8));
    act(() => { expect(ref.current?.runCommand('panels.reset')).toBe(true); });
    expect(bottom).toHaveAttribute('aria-valuenow', String(DEFAULT_PANELS.bottom.size));
    expect(toggle('Bottom Panel')).toHaveAttribute('aria-pressed', 'true');
  });

  it('restores each window preference and leaves a constrained resize and other host state intact', async () => {
    const store = createMemoryTabStore();
    const first = mount({ store });
    await screen.findByRole('textbox', { name: 'Editor' });
    fireEvent.keyDown(separator('Sidebar'), { key: 'ArrowRight' });
    fireEvent.click(toggle('Inspector'));
    act(() => first.ref.current!.flush());
    const key = { workspaceId: workspace.id, windowId: 'main' };
    const saved = store.snapshot(key)!;
    first.unmount();
    await store.save(key, { ...saved, hostState: { ...saved.hostState, bounds: [2, 3, 1360, 840] } });

    const second = mount({ store });
    await screen.findByRole('separator', { name: 'Resize Inspector' });
    viewport = { width: 640, height: 720 };
    act(() => viewportObservers.forEach(update => update()));
    const sidebar = separator('Sidebar');
    expect(sidebar).toHaveAttribute('aria-valuemax', '132');
    fireEvent.keyDown(sidebar, { key: 'ArrowRight' });
    fireEvent.keyDown(sidebar, { key: 'End' });
    viewport = { width: 1360, height: 840 };
    act(() => viewportObservers.forEach(update => update()));
    expect(sidebar).toHaveAttribute('aria-valuenow', String(DEFAULT_PANELS.sidebar.size + 8));
    act(() => second.ref.current!.flush());
    expect(store.snapshot(key)?.hostState?.bounds).toEqual([2, 3, 1360, 840]);

    second.unmount();
    mount({ store, windowId: 'secondary' });
    await screen.findByRole('textbox', { name: 'Editor' });
    expect(toggle('Inspector')).toHaveAttribute('aria-pressed', 'false');
    expect(separator('Sidebar')).toHaveAttribute('aria-valuenow', String(DEFAULT_PANELS.sidebar.size));
  });

  it('gives expanded dock groups room and moves focus out of a panel that no longer fits', () => {
    mount({
      initialTabs: [
        { appId: 'note', params: 'Editor' },
        { appId: 'note', params: 'Right dock editor', placement: { dock: 'right' } },
        { appId: 'note', params: 'Bottom dock editor', placement: { dock: 'bottom' } },
      ],
    });
    fireEvent.click(toggle('Inspector'));
    fireEvent.click(toggle('Bottom Panel'));
    const inspector = screen.getByRole('textbox', { name: 'Properties' });
    const rightDock = document.querySelector('[data-dock="right"]');
    const bottomDock = document.querySelector('[data-dock="bottom"]');
    act(() => inspector.focus());

    viewport = { width: 820, height: 400 };
    act(() => viewportObservers.forEach(update => update()));
    expect(inspector).not.toBeVisible();
    expect(toggle('Inspector')).toHaveFocus();
    expect(toggle('Inspector')).toHaveAttribute('aria-pressed', 'true');
    expect(toggle('Inspector')).toHaveAccessibleDescription('Hidden at this window size');
    expect(separator('Bottom Panel')).toHaveAttribute('aria-valuenow', '160');
    expect(document.querySelector('[data-dock="right"]')).toBe(rightDock);
    expect(document.querySelector('[data-dock="bottom"]')).toBe(bottomDock);

    viewport = { width: 1360, height: 840 };
    act(() => viewportObservers.forEach(update => update()));
    expect(screen.getByRole('textbox', { name: 'Properties' })).toBe(inspector);
    expect(separator('Bottom Panel')).toHaveAttribute('aria-valuenow', String(DEFAULT_PANELS.bottom.size));
    expect(toggle('Inspector')).toHaveFocus();
  });

  it('uses the palette and native bridge without duplicating the native keyboard binding', async () => {
    const listeners = new Set<(id: string) => void>();
    const request = vi.fn().mockResolvedValue(['panels.sidebar.toggle']);
    const adapter: PlatformAdapter = {
      ...WEB_ADAPTER,
      commands: { subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } },
      channels: {
        has: async name => name === WORKSPACE_PANEL_COMMANDS_CHANNEL,
        channel: name => ({ name, request, post() {}, subscribe: () => () => {} }),
      },
    };
    mount({}, adapter);
    await waitFor(() => expect(request).toHaveBeenLastCalledWith({
      enabled: ['panels.sidebar.toggle', 'panels.inspector.toggle', 'panels.bottom.toggle', 'panels.reset'],
    }));
    fireEvent.keyDown(editor(), { key: 's', code: 'KeyS', metaKey: true, altKey: true });
    expect(toggle('Sidebar')).toHaveAttribute('aria-pressed', 'true');
    act(() => listeners.forEach(listener => listener('panels.sidebar.toggle')));
    expect(toggle('Sidebar')).toHaveAttribute('aria-pressed', 'false');

    act(() => editor().focus());
    fireEvent.keyDown(editor(), { key: 'k', metaKey: true });
    const command = screen.getByRole('combobox');
    await waitFor(() => expect(request).toHaveBeenLastCalledWith({ enabled: [] }));
    fireEvent.change(command, { target: { value: 'toggle inspector' } });
    act(() => listeners.forEach(listener => listener('panels.sidebar.toggle')));
    expect(toggle('Sidebar')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(command, { key: 'Enter' });
    expect(toggle('Inspector')).toHaveAttribute('aria-pressed', 'true');
    expect(editor()).toHaveFocus();

    fireEvent.keyDown(editor(), { key: '¬', code: 'KeyL', metaKey: true, altKey: true });
    expect(toggle('Inspector')).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps app commands and releases native panel keys as the active app changes', async () => {
    const request = vi.fn().mockResolvedValue(['panels.sidebar.toggle', 'panels.inspector.toggle']);
    const adapter: PlatformAdapter = {
      ...WEB_ADAPTER,
      commands: { subscribe: () => () => {} },
      channels: {
        has: async name => name === WORKSPACE_PANEL_COMMANDS_CHANNEL,
        channel: name => ({ name, request, post() {}, subscribe: () => () => {} }),
      },
    };
    const folder = app('folder', { Inspector: () => null, LeftPanel: () => null });
    folder.hooks.useCommands = () => [
      { id: 'panels.expand', label: 'Expand Selection', shortcut: 'Option+Cmd+S', action() {} },
    ];
    const scratch = app('scratch');
    const custom = vi.fn();
    scratch.hooks.useCommands = () => [
      { id: 'panels.inspector.toggle', label: 'Custom Inspector', action: custom },
    ];
    const { ref } = mount({
      workspace: { ...workspace, apps: [{ app: folder }, { app: scratch }] }, panels: undefined,
    }, adapter);
    await waitFor(() => expect(request).toHaveBeenLastCalledWith({
      enabled: ['panels.inspector.toggle', 'panels.reset'],
    }));
    expect(toggle('Sidebar')).not.toHaveAttribute('aria-keyshortcuts');
    act(() => { ref.current!.open({ appId: 'scratch' }); });
    await waitFor(() => expect(request).toHaveBeenLastCalledWith({ enabled: [] }));
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const search = screen.getByRole('combobox');
    fireEvent.change(search, { target: { value: 'custom inspector' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(custom).toHaveBeenCalledOnce();
  });

  it('preserves explicit bindings and blocks panel inputs during a close confirmation', () => {
    const { ref } = mount({
      keyBindings: { 'panels.sidebar.toggle': 'Mod+Alt+R', 'tabs.reopen': 'Mod+Alt+U' },
      initialTabs: [{ appId: 'note', params: 'Held' }],
    });
    const held = screen.getByRole('textbox', { name: 'Held' });
    fireEvent.keyDown(held, { key: 's', metaKey: true, altKey: true });
    expect(toggle('Sidebar')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(held, { key: 'r', metaKey: true, altKey: true });
    expect(toggle('Sidebar')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(held, { key: 'u', metaKey: true, altKey: true });
    expect(toggle('Bottom Panel')).toHaveAttribute('aria-pressed', 'false');

    act(() => ref.current!.close(ref.current!.tabs[0]!.instanceId));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    expect(toggle('Sidebar')).toBeDisabled();
    act(() => { expect(ref.current?.runCommand('panels.sidebar.toggle')).toBe(false); });
  });
});
