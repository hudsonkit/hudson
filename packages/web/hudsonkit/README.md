# HudsonKit

SDK and chrome primitives for canvas and panel-based Hudson applications.

## Installation

```sh
bun add hudsonkit
```

Inside the Hudson monorepo, use `workspace:*` instead. For desktop windows,
follow the [Electron adapter build instructions](https://github.com/hudsonkit/hudson/tree/main/packages/web/electron#install).

## Usage

### Import Components

```tsx
import { Frame, NavigationBar, SidePanel, StatusBar } from 'hudsonkit';
import 'hudsonkit/styles';
```

### Canvas Mode (Pan/Zoom)

For canvas-based applications:

```tsx
import { Frame, Canvas, NavigationBar, SidePanel } from 'hudsonkit';

function CanvasApp() {
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);

  return (
    <Frame
      panOffset={pan}
      scale={zoom}
      onPan={setPan}
      onZoom={setZoom}
      hud={<>
        <NavigationBar title="APP" />
        <SidePanel side="left" title="Tools">
          {/* ... */}
        </SidePanel>
      </>}
    >
      <Canvas />
      {/* SVG content in world space */}
    </Frame>
  );
}
```

### Panel Mode (Static Layout)

For admin interfaces and dashboards:

```tsx
import { Frame, NavigationBar, SidePanel } from 'hudsonkit';

function AdminApp() {
  return (
    <Frame
      panOffset={{ x: 0, y: 0 }}
      scale={1}
      onPan={() => {}}
      onZoom={() => {}}
      hud={<>
        <NavigationBar title="ADMIN" subtitle="Dashboard" />
        <SidePanel side="left" title="Navigation">
          <nav>{/* Menu */}</nav>
        </SidePanel>
      </>}
    >
      {/* Content in viewport space */}
      <div className="p-8">
        <table>{/* Data table */}</table>
      </div>
    </Frame>
  );
}
```

### Address bars and capture summaries

If your app supplies its own browser surface, `hudsonkit/browser` handles
addresses and formats captures without importing React or Electron.

```ts
import { displayAddress, normalizeAddress } from 'hudsonkit/browser';

const url = normalizeAddress('5173'); // 'http://localhost:5173/'
if (url) console.log(displayAddress(url));
```

Use `describeGrab` and `describeConsoleEntries` to turn selections and console
output into text. The Electron view and tab app live in
[`@hudsonkit/electron/browser`](https://github.com/hudsonkit/hudson/tree/main/packages/web/electron).

## Components

### Chrome
- **Frame** - Root container with viewport/world space transforms
- **NavigationBar** - Top app bar with title, search, actions
- **SidePanel** - Collapsible left/right panels with resize
- **StatusBar** - Bottom status bar with indicators
- **CommandDock** - Floating toolbar for commands
- **ZoomControls** - Zoom in/out/reset buttons

### Canvas
- **Canvas** - Pan/zoom input layer with space-bar gestures

### Overlays
- **CommandPalette** - CMD+K searchable command menu
- **TerminalDrawer** - Bottom slide-out terminal panel

### Hooks
- **usePersistentState** - localStorage-backed state
- **useCachedResource** - async resource cache hook with TTL and revalidation

### Utilities
- **sounds** - Web Audio synthesizer for UI feedback
- **logger** - Event bus for Frame activity logging
- **createHudsonCache** - typed cache with TTL, stale-while-revalidate, in-flight dedupe, tags, and optional local/session storage
- **chrome** - Design tokens and styling constants

### Commands and tab search

`TabShell` routes shortcuts, palette choices and menu commands through the same
window's tab controller. Use `tabs.current?.runCommand('palette.toggle')` for
commands or `tabs.current?.runCommand('tabs.switch')` for open tabs. The
`WORKSPACE_COMMAND_SHORTCUTS` export from `hudsonkit/workspace` lists both bindings.

| Action | macOS | Other platforms |
| --- | --- | --- |
| Toggle the command palette | ⌘⇧P | Ctrl+Shift+P |
| Search open tabs, including hidden docks | ⌘P | Ctrl+P |
| Open Settings | ⌘, | Ctrl+, |

The page also accepts Mod+K for commands. A plain web page keeps Print unless
you enable tab `keyBindings`. In Electron, opt in to the native menu with
`installHudsonMenu({ bridge, tabCommands: TAB_SHELL_MENU_COMMANDS })` from
`@hudsonkit/electron/main`. This lets macOS route the shortcuts from a browser guest.

Type words in any order, use ↑ and ↓ to select, then press Enter to run.
Escape returns to the original control and selection, even after switching
modes. Give app commands unique IDs outside `tabs.*`, `panels.*`, `settings.open` and `palette.toggle`.
If an action targets a changing object within a tab, set its `targetId` to
that object's ID so an old selection cannot run against a new target.

To focus a specific control after switching tabs, mark it with
`data-hudson-command-focus`. The shell falls back to `data-hudson-restore-focus`
and then the tab button. A delayed mount yields to any intervening user focus.

### Moving tabs

In a desktop `TabArea`, drag a tab to the insertion line in any visible strip.
Drop on another pane's center to append, on a main pane's edge to split, or
on the outer right or bottom target to dock. Escape cancels the drag.
For keyboard access, search the command palette for **Move Tab**.

Use the same `TabsApi` from `useTabs()` or the shell ref for app actions.

```ts
tabs.move(id, { group: groupId, index: 0 })
tabs.move(id, { beside: otherId })
tabs.move(id, { dock: 'right' })
```

The index is the final zero-based position after removing the moving tab.
A move selects that tab in its destination and keeps the same mounted content.
If the source loses its active tab, the left neighbor takes over, or the right
one at the beginning of the strip. Closing still prefers the right neighbor.
A missing tab, group or anchor leaves the layout alone. Drags stay in the
originating tab area by default.

### Moving tabs between windows

Enable `tabWindows` on one `TabShell` or `TabArea` per desktop window. The
[Electron host](https://github.com/hudsonkit/hudson/tree/main/packages/web/electron#tab-windows) must also enroll the home
window. Set `tab: { transfer: true }` on each app that can reopen from its
params. Other apps retain ordinary in-window drag behavior.

Drag a tab onto another window’s strip, pane or dock. Release outside the
app’s windows to open a new one. Escape cancels. The palette also offers
**Move Tab to New Window** (`tabs.detach`) and **Dock Tab Back**
(`tabs.dock-back`). Dock Back tries the original group and falls back to
the main area when the group has gone away.

The receiving renderer mounts a new component with the same instance ID.
Keep the session outside that component and reconnect using a stable ID.
For a draft, register a synchronous callback returning the **complete**
serializable params needed to reopen the tab. Return the cleanup function
from the effect so the callback follows the live component.

```tsx
const { onTransfer } = useTab()
useEffect(() => onTransfer(() => ({ documentId, draft })), [onTransfer, documentId, draft])
```

The source releases its tab after the receiver acknowledges the import.
Moving skips `onClose`, so reserve that handler for terminating sessions.
A live DOM tree, embedded browser history and JavaScript heap stay in their
renderer. Persist normal edits separately for reload and crash recovery.

### Workspace panels

`TabShell` uses the active app's `LeftPanel` slot for its sidebar and
`Inspector` or `RightPanel` slot for its inspector. Each app's slots are
scoped to its shared Provider and keep their state across tab switches.
Supply persistent workspace content with the optional `panels` prop. A
supplied panel takes precedence over the corresponding app slot.

```tsx
<TabShell
  workspace={workspace}
  panels={{ sidebar: <Navigation />, inspector: <Details />, bottom: <Console /> }}
/>
```

The toolbar and command palette show the available panels. Use Mod+Alt+S for
the sidebar, Mod+Alt+L for the inspector and Mod+Alt+U for the bottom panel.
`PANEL_COMMANDS` from `hudsonkit/workspace` lists the IDs for
`tabs.current?.runCommand(id)`. In Electron, add the matching entries from
`TAB_PANEL_MENU_COMMANDS` to the installed menu for native macOS shortcuts.

Drag a divider or focus it and use the arrow keys to resize. Hold Shift for a
larger step, use Home or End for its limits, and press Escape to cancel a
drag. Double-click the divider or press Enter on it to reset one size.
**Reset Panel Sizes** resets every size and keeps each panel's visibility.
Panels keep their contents mounted when hidden. The tab store saves their
visibility and size preferences per workspace and window, including when a
small window temporarily gives that space back to the tab area.

### Workspace settings

Use the gear, choose Settings in the palette or call
`tabs.current?.runCommand('settings.open')`. The dialog uses the active
`ThemeProvider` for live System, Light or Dark appearance and the Hudson,
Editorial and Drafting themes. With `managedTheme={false}` and no parent
provider, the shell hides appearance controls. URL previews are temporary.

Edit both shortcuts together, then choose **Apply shortcuts**. **Reset shortcuts**
restores the default pair. Explicit page bindings for either command take
precedence. Each origin stores the pair separately from its theme and tab layout
under `hudson.workspaceShortcuts.v1`. A macOS command bridge must advertise the
`hudson.workspaceShortcuts` channel to enable editing. Its request receives
the full pair and returns `true` after the native menu accepts it.

Other shells can mount `WorkspaceSettings` from `hudsonkit/workspace` with
`shortcuts`, an async `onApply` returning whether the change was accepted,
and `onClose`. Use `isWorkspaceShortcuts` and `DEFAULT_WORKSPACE_SHORTCUTS`
from `hudsonkit/bridge-protocol` for the same validation and defaults in a host.

### Restoring a workspace

Give each workspace and window a stable key and keep the store instance
across renders. A new store or key starts a separate load. Call
`tabs.current?.flush()` before native quit. The browser also flushes pending
edits on page hide.

```tsx
import { TabArea, createLocalTabStore } from 'hudsonkit/workspace';

const store = createLocalTabStore();
<TabArea apps={apps} store={store} storeKey={{ workspaceId, windowId }} />
```

Tab order, split proportions, dock visibility and selections come back together.
A missing selection falls back to the first tab in its group. Hidden groups
keep their selection while the first visible group takes over lost focus.
For a custom host, pass ordered groups to `restoreWorkspaceSelection` and
set `hostSelected` for a page outside the tab strip.

To receive the first keystroke, mark one focusable control inside the active
panel with `data-hudson-restore-focus`. The selected tab button is the fallback.
This handoff runs once after restore and leaves a focused editor alone.
`controller.restored` distinguishes a saved layout from a fresh workspace.

The local store backs up unreadable JSON under the same key with an
`.unreadable` suffix. Failed reads, failed backups and newer layout versions
leave the session in memory and protect the original. A custom store should
return `null` only for a missing snapshot and reject a failed read.

### Terminal tabs

Use a stable, unique session key for each restorable tab. Inside a HudsonKit
`TabArea`, the terminal follows group focus and stays mounted while live.
Selecting a different tab keeps its process and scrollback. Explicit close
stops an owned local shell or detaches the bridge to a multiplexer.
An observer can only disconnect.

```tsx
import { TerminalRelay, useTerminalRelay } from 'hudsonkit/terminal';

function Shell({ id }: { id: string }) {
  const relay = useTerminalRelay({
    lifecycle: 'managed', sessionKey: id, autoConnect: true, agent: 'shell',
  });
  return <TerminalRelay relay={relay} />;
}
```

Outside a tab area, keep the component mounted inside
`<TerminalPanel active={visible}>` and call `relay.close?.()` only on an
explicit close. Unmount and `disconnect()` leave the session reconnectable.
The next launch resumes a live session. After exit, expiry or close it waits
for **Start new shell**. Without a session key, the hook has no restore history.
Older relays and unreachable servers fall back to their orphan timeout.
Existing clients keep the legacy lifecycle until they opt in.

### Cache

```tsx
import { createHudsonCache, useCachedResource } from 'hudsonkit/cache';

const cache = createHudsonCache({
  namespace: 'assets',
  storage: 'session',
  defaultTtlMs: 30_000,
  defaultStaleWhileRevalidateMs: 120_000,
});

function AssetPreview({ id }: { id: string }) {
  const { data, isLoading, refresh } = useCachedResource(
    `asset:${id}`,
    () => fetch(`/api/assets/${id}`).then(r => r.json()),
    { cache, tags: ['assets'] },
  );

  return <button onClick={refresh}>{isLoading ? 'Loading' : data?.name}</button>;
}
```

### Framework-free agent composer

`hudsonkit/agent-composer` is a DOM-native, controlled composer for agent and
code-workflow surfaces. It keeps transport and product state in the host while
standardizing attachments, context chips, send/queue/steer/stop behavior,
host-controlled dictation, IME-safe keyboard submission, and
runtime/model/effort selection.

```ts
import {
  createAgentComposer,
  createAgentRuntimePicker,
} from 'hudsonkit/agent-composer';
import 'hudsonkit/agent-composer/styles';

const composer = createAgentComposer(document.querySelector('#composer')!, {
  onChange: (value) => saveDraft(value),
  onSubmit: (action, value) => invokeAgent({ action, value }),
  onStop: () => stopAgent(),
  onFiles: (files) => stageFiles(files),
  onVoiceAction: (action) => nativeDictation.perform(action),
});

const picker = createAgentRuntimePicker(composer.tools, {
  catalog: liveRuntimeCatalog,
  value: savedRuntime,
  onChange: persistRuntime,
});

composer.update({
  value: draft,
  active: agentIsRunning,
  steerSupported: activeHarness === 'codex',
  attachments,
  voice: {
    status: nativeDictation.status,
    canCancel: nativeDictation.status === 'preparing' || nativeDictation.status === 'transcribing',
  },
});
```

Voice is deliberately host-owned: Hudson renders the control and emits typed
`start`, `stop`, and `cancel` requests, but does not select a provider, capture
audio, or transcribe it. The idle action is an icon-only button beside Send,
with an accessible label and tooltip. Omit `voice` when dictation is unavailable. When a
transcript completes, the host appends it to its draft and calls
`composer.update({ value: nextDraft, voice: { status: 'idle' } })`.

For sibling-repository development, build a sealed artifact with
`bun run pack` in `packages/web/hudsonkit`, copy the resulting `.tgz` into the
consumer repository, and use a repository-relative `file:` dependency. Do not
depend on HudsonKit's source directory or require a Hudson checkout at runtime.

The interaction structure is adapted from OpenScout's web MessageComposer and
RuntimePicker under Apache-2.0. The HudsonKit implementation has no OpenScout,
React, agent-transport, or editor dependency.

For the surrounding hybrid layout, `hudsonkit/agent-workspace` provides named
DOM slots for navigation, conversation history, composer, artifact editor, and
results. Its optional tool surface keeps the conversation fixed while arbitrary
host-owned results, editor, and terminal nodes switch in the right column or
share it as a split pane:

```ts
import { createAgentWorkspace } from 'hudsonkit/agent-workspace';
import 'hudsonkit/agent-workspace/styles';

const workspace = createAgentWorkspace(
  document.querySelector('#app')!,
  {
    navigation: behaviorList,
    conversation: history,
    composer: composer.element,
  },
  {
    tools: [
      { id: 'tests', label: 'Test', content: runHistory },
      { id: 'editor', label: 'IDE', content: monacoHost },
      { id: 'terminal', label: 'Terminal', content: terminalHost },
    ],
    selectedToolId: 'tests',
    onToolSelect: (id, pane) => saveToolSelection({ id, pane }),
    onToolLayoutChange: (layout) => saveToolLayout(layout),
  },
);

workspace.update({
  navigationVisible: false,
  selectedToolId: 'editor',
  secondaryToolId: 'terminal',
  toolLayout: 'split',
  toolSplitPercent: 58,
});
```

The original `editor` and `results` slots remain available for fixed layouts.
Calling `createAgentWorkspace(host, slots)` without tools preserves the original
two-argument behavior.

For workflows where conversation, tests, an IDE, and a terminal are equivalent
work surfaces, pass `panels` instead of `tools`. Hudson keeps every panel's DOM
node mounted while the caller changes visibility, focus, order, or arrangement:

```ts
const workspace = createAgentWorkspace(document.querySelector('#app')!, {}, {
  panels: [
    { id: 'details', label: 'Details', content: detailsView },
    { id: 'test', label: 'Test', content: testView },
    { id: 'ide', label: 'IDE', content: monacoHost },
    { id: 'terminal', label: 'Terminal', content: terminalHost },
    { id: 'chat', label: 'Chat', content: conversationView },
  ],
  panelLayout: savedLayout ?? {
    arrangement: 'single',
    focusedPanelId: 'details',
    hiddenPanelIds: ['test', 'ide', 'terminal', 'chat'],
  },
  onPanelLayoutChange: (layout) => saveLayout(layout),
});

workspace.showPanel('test');
workspace.setPanelLayout({ arrangement: 'columns' });
```

`AgentWorkspacePanelLayoutState` is JSON-serializable. It records the
arrangement, panel order, hidden panel IDs, focused panel ID, grid column count,
and row or column sizes. Users can reorder panels by dragging a panel heading,
pressing `Alt+Arrow`, or using the panel action menu. Separators support pointer
dragging and arrow-key resizing.

## Requirements

- React 19+
- Tailwind CSS v4
- Iconoir is included by HudsonKit; consumers do not install an icon peer.

## Design Philosophy

- **Stateless components** - Apps manage all state, Frame just renders
- **Callback pattern** - Props in, events out (no Context/Provider wrappers)
- **Manual composition** - Apps wire up components explicitly
- **Dark theme** - Professional HUD aesthetic (hardcoded for now)

## License

Licensed under the [Apache License, Version 2.0](./LICENSE.md) (Apache-2.0).

You may use, modify, and redistribute HudsonKit, including in commercial products, subject to the Apache 2.0 license terms. No separate commercial permission is required.

Copyright 2026 Arach Tchoupani.
