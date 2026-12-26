# HUD-015 — Tabs

Status: draft, revised after review by OpenScout, Linea (LIN-063), Talkie and
Scout. No implementation yet. See [Review](#review) for what changed.

## What

A tabbed layout for HudsonKit. Tabs live in groups, groups split beside or
below each other, and named docks sit on the right and bottom. Tabs restore on
relaunch, and a closed tab can be reopened.

HudsonKit has no tab, split-pane or docking primitive today. It has side
panels, the command dock, and the `WorkspaceShell` canvas with free windows.
Linea's Electron workspace needed tabs, so it built its shell on dockview
outside HudsonKit. This spec adds the missing primitive so that Linea, Scout,
Talkie and every other Hudson app can use the same one.

Tabs are not an Electron feature. The layout runs on the web, in Electron, and
in the native WKWebView hosts (Scout.app, Talkie). Native hosts add two
things: menu commands and file-backed persistence. Both arrive through the
platform adapter.

## Who uses it

| App | Where | What goes in tabs |
| --- | --- | --- |
| Linea workspace | Electron | Books, web pages, notes, canvases, terminals, agent sessions. Free splits and both docks. The reference app and first migration. |
| Scout | Web and Scout.app (WKWebView) | A "watch" area under Work: flights, session threads, conversations, terminals and diffs side by side. Mounted inside the existing `AppShell`, not as the top-level shell. |
| Iris (Talkie on the web) | Web | Library, hooks, runs, object viewer, terminal. A recording split beside its transcript. Likely Talkie's first consumer. |
| Talkie for Mac | WKWebView | Docks only: a right inspector and a bottom drawer. No tab strip in the main area. |

The motivating case: an operator sends three review asks through Scout and
wants to watch the three agent threads side by side.

Native iOS apps (Scout, Talkie) are SwiftUI and are not covered. Section 12
covers phone-width web only.

## Where this comes from

Linea's workspace (`linea/apps/linea-workspace`, LIN-063) is the reference.
It is in daily use, and parity with it is the acceptance bar for the first
migration.

| Linea file | What it gives this spec |
| --- | --- |
| `src/shared/contracts/tabs.ts` | Tab kinds, traits, params, descriptors |
| `src/renderer/tabs/registry.ts` | Per-tab props: `visible`, `setTitle`, `setParams`, `setIcon` |
| `src/renderer/shell/Shell.tsx` | Open, place, split, panes, close, reopen, cycle, persist, `adoptPanes` |
| `src/shared/contracts/commands.ts` | One command list for menu, palette and sidebar |
| `src/main/workspace/store.ts` | Layout snapshot, closed-tab stack (50), window bounds |

Prior art in the other reviewers' code is listed in [Reuse](#reuse).

## Principles

These came out of review and hold across every section.

1. **A tab is a view. What it views has one of two lifetimes** (section 13).
   - *Session work* is owned by the UI process. It stops when its tab closes
     and when the UI quits, the way closing Chrome stops everything in it. A
     terminal the renderer spawned, a web guest and an in-page preview are
     session work.
   - An *activity* is owned by a host that outlives the UI: a menu-bar agent,
     a daemon, a broker. Closing, hiding, unmounting or quitting never changes
     it, and the UI can be shut down entirely and pick it back up. A
     recording, a transcription and an agent flight are activities. A tab
     holds an activity's ref, never the activity.

   The app declares which one each kind of work is. Recording is always an
   activity. Playback may be either.
2. **The shell never closes a tab on its own.** A tab whose target has ended or
   vanished stays open and shows its final state or a tombstone. A tab whose
   host is offline restores in an offline state.
3. **Hidden does not mean paused, and mounted does not mean alive.**
   `visible: false` only tells the app to stop rendering work. Session work
   continues while its tab exists. An activity continues whether or not any
   tab exists, and its status comes from its host, not from the tab.
4. **The shell does not move focus on its own** while an editable element has
   it. Dictation, composers and terminals must not lose their target.
5. **Layout logic is pure.** Split-tree operations are plain functions over
   the snapshot, tested without a DOM.

## Decisions

### 1. A tab is an app instance

Hudson already has the right model. `WorkspaceShell` keeps
`instances: AppInstance[]`, and each instance references a `HudsonApp` by
`appId`. An app that sets `multiInstance: 'spawnable'` can have many
instances. A Linea tab kind (book, web, terminal, note) becomes a `HudsonApp`,
and a tab becomes an `AppInstance`.

- Apps keep the Provider + Slots + Hooks contract. A tab renders the app's
  `Content` slot. The app does not need to know whether it is in a tab, a
  dock or a window.
- Instance identity (`instanceId`) is separate from resource identity (what
  the params name). Two tabs can show the same resource. Reuse (section 6)
  is how an app prevents that when it wants to.
- Providers that stream data hold one stream per app, not per tab. Each tab
  subscribes by resource ID. Ten open threads must not mean ten broker
  streams.

### 2. Three layers: `TabArea`, `Docks`, `TabShell`

Review was clear that a top-level shell alone is not enough. Scout wants tabs
inside one content area of its existing `AppShell`. Talkie wants docks with no
tabs at all. So the primitive ships in three layers, all from
`hudsonkit/workspace`:

| Export | What it is | Who uses it |
| --- | --- | --- |
| `<TabArea>` | A split tree of tab groups, mountable anywhere, including `AppShell` content | Scout's watch area, Iris |
| `<Docks>` | Named right and bottom docks around any content, toggled, sized and persisted. A dock holds tabs or a single slot. | Talkie for Mac, and `TabShell` |
| `<TabShell>` | Hudson chrome (nav, side navigation, status bar, palette) around `<Docks>` around `<TabArea>`. Takes a `HudsonWorkspace`, like `WorkspaceShell`. | Linea |

`AppShell` and `WorkspaceShell` do not change, except that `AppShell` can host
`<Docks>` and `<TabArea>` in its content. Shared parts (instance list,
Provider nesting, Bridge, command registration) are extracted from
`WorkspaceShell` and reused, not copied.

### 3. Instances carry restore params

Linea's rule is: "A tab's params are all it needs to be restored." This spec
adds one optional field to `AppInstance`:

```ts
export interface AppInstance {
  instanceId: string;
  appId: string;
  title?: string;
  bounds?: { x: number; y: number; w: number; h: number };
  /** Serializable restore params, owned by the app. New in HUD-015. */
  params?: unknown;
  /** The app's params version when these params were written. */
  paramsVersion?: number;
}
```

Rules for params:

- Params name durable objects (a recording ID, a conversation ID, a book ID
  and location). They never hold a live handle or a content snapshot.
- Params may be a URL path. An app with a URL-addressable route union, like
  Scout's `Route` (`lib/router.ts`), can store `routePath(route)` and get
  deep links, restore and "open in tab" from one format.
- An app may declare a params version and a migration (Scout asked for
  this because its routes change often). Both are optional: an app can also
  version inside its own params, and the shell only needs to know when the
  app rejects params, which restores the tab as a tombstone.

```ts
export interface HudsonApp {
  // ...existing fields
  tab?: HudsonAppTabConfig;
}

export interface HudsonAppTabConfig {
  /** Restore this tab on relaunch. Default true. */
  persists?: boolean;
  /** Current params version. Default 1. */
  paramsVersion?: number;
  /** Upgrade older params. Return null to restore as a tombstone. */
  migrateParams?: (params: unknown, fromVersion: number) => unknown | null;
  /** Canonical identity for reuse (section 6). Same key = same resource. */
  reuseKey?: (params: unknown) => string | null;
  /** The activity this tab views, if any (section 13). Pure, like reuseKey,
   *  so the shell can match unmounted tabs to activities. */
  activityRef?: (params: unknown) => ActivityRef | null;
  /** Where a new tab of this app goes when the caller gives no placement. */
  defaultPlacement?: OpenTabOptions['placement'];
  /** Preferred share of a new split or dock, 0–1. */
  defaultSize?: number;
  /** Text glyph for the strip when no icon is set. */
  glyph?: string;
  /** Unmount when hidden and not holding work (v2, section 8). Default false. */
  sleeps?: boolean;
}
```

### 4. Layout: a split tree plus docks

```ts
export type TabLayoutNode =
  | { type: 'group'; id: string; tabs: string[]; active: string | null }
  | { type: 'split'; id: string; direction: 'row' | 'column';
      children: TabLayoutNode[]; sizes: number[] };

export type TabDock = 'right' | 'bottom';

export interface DockState {
  /** The dock's own group. Docks are not nodes in the main tree. */
  group: Extract<TabLayoutNode, { type: 'group' }>;
  visible: boolean;
  /** Width (right) or height (bottom) as a share of the window, 0–1. */
  size: number;
}

export interface TabLayoutSnapshot {
  version: 1;
  root: TabLayoutNode;
  docks: Partial<Record<TabDock, DockState>>;
  /** The focused group: a group ID in root, or a dock name. */
  focusedGroup: string;
}
```

`tabs` holds instance IDs. `sizes` are fractions that add up to 1.

Dock invariants (Linea and OpenScout asked for these to be explicit):

- A dock is not part of the main split tree, so a split, move or collapse in
  the main area never changes which group is a dock.
- A dock exists from its first tab. Hiding it keeps its tabs and size.
  Closing its last tab removes it; reopening a dock tab recreates it at its
  last size.
- A tab can move between a dock and the main area by drag or command.
- Default sizes are 38% (right) and 30% (bottom), Linea's values, unless the
  opening app's `tab.defaultSize` says otherwise. Size changes persist.
- Hiding a focused dock moves focus to the last focused main group.

Main-area invariants:

- An empty group closes, and a split with one child collapses into it.
- The main area always has at least one group. If the last tab closes, an
  empty group remains for the app's empty state.

### 5. Persistence

```ts
export interface TabStore {
  load(key: TabStoreKey): Promise<TabWorkspaceState | null>;
  save(key: TabStoreKey, state: TabWorkspaceState): Promise<void>;
}

export interface TabStoreKey {
  workspaceId: string;
  /** One layout per window or scene. Default 'main'. */
  windowId: string;
}

export interface TabWorkspaceState {
  instances: AppInstance[];
  layout: TabLayoutSnapshot;
  /** Most recent first, capped at 50. */
  recentlyClosed: ClosedTab[];
}

export interface ClosedTab {
  instance: AppInstance;
  /** Where it was: a group ID or a dock name, and its index there. */
  from: { group: string; index: number };
}
```

- The store key includes a window ID, so two windows never overwrite each
  other's layout. Whether two windows may share one workspace's instances is
  out of scope for v1: each window has its own.
- The default store uses the same localStorage backing as
  `usePersistentState()`. Electron passes a file-backed store. Host data
  that shares the file (Linea's `windowBounds`) goes under a named
  `hostState` key that the tab store reads and writes back untouched.
- Saves are debounced by 300 ms. The store also flushes on `pagehide`,
  `beforeunload` and the native quit command, so a quit inside the debounce
  window loses nothing.
- Live drag and resize state stays in refs, like `WorkspaceShell` window
  bounds, and is written on release.

Restore is lazy and tolerant:

- On relaunch, the shell first asks the activity bridge for current
  activities (section 13). Then only the active tab of each visible group
  mounts; other tabs mount on first focus. Their strip entries show the
  saved title and icon, and status from the bridge. Status is never
  persisted, so a strip never shows a stale "live".
- Each tab is validated on its own. An unknown `appId`, failed
  `migrateParams`, or missing instance restores as a tombstone tab with the
  saved title, and the rest of the workspace restores normally.
- An invalid layout (bad sizes, a tab ID in two groups, an unknown group in
  `focusedGroup`) is repaired: sizes are normalised, duplicates dropped,
  focus falls back to the first group. A snapshot that cannot be read falls
  back to the workspace's default layout, and the unreadable copy is kept
  beside it for recovery.
- The broker or the app stays authoritative for its own records. The tab
  store holds layout and view state only, never secrets.

### 6. Opening a tab

```ts
interface OpenTabRequest {
  appId: string;
  title?: string;
  params?: unknown;
}

interface OpenTabOptions {
  /** Where the tab goes. Default: the app's defaultPlacement, else the focused group. */
  placement?:
    | 'focused'
    | 'beside'                    // after the requesting tab, in its group
    | 'right' | 'below'           // split the focused group
    | { dock: TabDock }
    | { group: string; index?: number }
    | { beside: string; split?: 'right' | 'below' }; // another tab's instanceId
  /** Open without focusing it, and without moving focus (⌘-click). */
  inactive?: boolean;
  /** If a tab with the same reuseKey exists, focus it instead. */
  reuse?: boolean;
}

function useTabs(): TabsApi;

interface TabsApi {
  open(request: OpenTabRequest, options?: OpenTabOptions): string; // instanceId
  close(instanceId: string): void;
  reopen(): void;
  focus(instanceId: string): void;
  move(instanceId: string, to: OpenTabOptions['placement']): void;
  /** The open tab for this app and reuse key, if any. */
  find(appId: string, reuseKey: string): TabSummary | undefined;
  /** Read-only list for palettes, sidebars and switchers. */
  tabs: ReadonlyArray<TabSummary>;
}

interface TabSummary {
  instanceId: string;
  appId: string;
  title: string;
  /** Extra label when titles collide, e.g. a host or folder. */
  detail?: string;
  group: string;
  active: boolean;
  status: TabStatus | null;
  badge: number | null;
}
```

- **Reuse uses the app's key, not param equality.** `reuse: true` compares
  `tab.reuseKey(params)`. Linea's "one canvas per book" is a key of
  `bookId`. Scout's key is `routeKey`, which already treats a flight, its
  session and its conversation as one thread.
- **Placing relative to another tab.** `find` plus `{ beside, split }` opens
  next to a specific tab, for example a canvas beside its book, rather than
  beside whichever tab is focused.
- **Opening into a hidden dock** shows the dock. With `inactive: true` it
  shows the dock but does not move focus.
- **Opening from outside the tree.** `TabArea` and `TabShell` accept a
  `ref` with the same `TabsApi`, and the command bridge accepts
  `tabs.open` with a request as its argument (section 9). This covers
  "Scoutbot, put these three asks side by side" and voice commands.

Guest links: Linea's shell opens links from a book or web guest into the
right dock, keeping `openedFrom`, and opens them inactive on ⌘-click. With
this API that is `{ placement: { dock: 'right' }, inactive }`. The first
draft said guest links land beside their opener; that described Linea's
README, not its code.

### 7. A tab controls its own strip entry

```ts
/** UI-only states. Activity state (recording, playing) comes from the bridge. */
type TabStatus = 'needs-input' | 'error';

function useTab(): {
  instanceId: string;
  /** On screen right now. Only a rendering hint (principle 3). */
  visible: boolean;
  setTitle(title: string): void;
  setIcon(url: string | null): void;       // null restores the glyph
  setStatus(status: TabStatus | null): void;
  /** Unread count. Unread means badge > 0. */
  setBadge(count: number | null): void;
  params: unknown;
  setParams(params: unknown): void;
  /** Close this tab, e.g. after the user deletes its resource. */
  close(): void;
  /** Hold session work. Returns a release function. */
  holdWork(label: string): () => void;
  /** Runs when the user closes the tab, and only then. */
  onClose(handler: () => void): () => void;
};
```

- **Activity status is derived, not pushed.** A tab whose `activityRef`
  matches an activity shows that activity's state (recording, playing,
  running, ended, unreachable) from the bridge, mounted or not. `setStatus`
  and `setBadge` are for UI-only states. No status is persisted.
- **Closing a tab attached to an activity never asks and never stops it.**
  The activity stays in the status-bar indicator (section 13), where it can
  be controlled or reopened.
- **Session work can hold its tab.** While a `holdWork` hold is active, ⌘W
  and the close button ask first, the tab does not sleep, and quitting shows
  one prompt listing all held work ("2 terminals have running processes").
  On the web the quit prompt is `beforeunload`. Playback that is session
  work does not hold: stopping on close is the expected behaviour.
- **`onClose` runs when the user closes the tab.** It does not run on
  unmount, move, window close or quit. Linea kills a terminal's process
  there. Session work must be safe to end by process death; a host cleans up
  after a UI that disconnects.
- Tabs with `persists: false` are not saved and not added to the reopen
  stack.
- **Icons** fall back to the app's `glyph` when `setIcon` is null or the
  image fails to load (Linea's favicon behaviour).
- Outside `TabArea`, `setTitle` sets the window title and the strip-only
  calls do nothing.

### 8. Hidden tabs and sleeping

[HUD-016](hud-016-tab-lifecycle.md) specifies v2 sleeping in detail: the
sleep policy, holds, web guests in Electron, and crash recovery.

- v1 never unmounts a mounted tab because it is hidden. Session work keeps
  running because its tab exists. Lazy restore (section 5) is the only v1
  memory saving.
- v2 adds `tab.sleeps`. A hidden tab may unmount after a delay unless it
  holds session work or has focus. A tab attached only to an activity can
  always sleep; its strip status keeps updating from the bridge.
- Audio follows the same rule as everything else. Playback an app declares
  as session work lives in its Provider and stops on close and quit.
  Playback declared as an activity lives in the host, is controlled through
  the bridge, and appears in the status-bar indicator. Recording is always
  an activity. HudsonKit does not own a player or the system Now Playing
  entry.

### 9. Commands

`TabArea` and `TabShell` register built-in commands in the command palette:

| ID | Native default | Action |
| --- | --- | --- |
| `tabs.close` | ⌘W | Close the focused tab (asks first if it holds session work) |
| `tabs.reopen` | ⌘⇧T | Reopen the last closed tab |
| `tabs.next` / `tabs.previous` | ⌃⇥ / ⌃⇧⇥ | Cycle tabs |
| `tabs.move-left` / `tabs.move-right` | — | Move the focused tab one slot in its strip |
| `tabs.move-to-main` | — | Return a docked tab to the main area |
| `tabs.move-to-right-dock` / `tabs.move-to-bottom-dock` | — | Move the focused tab into a dock and reveal it |
| `tabs.split-right` / `tabs.split-below` | — | Move the focused tab to a new split |
| `tabs.dock.right` / `tabs.dock.bottom` | — | Toggle a dock |
| `tabs.select.N` | ⌘1–⌘9 | Select tab N, or group N if the app sets `selectTarget: 'group'` |
| `tabs.switch` | — | Searchable list of open tabs |
| `tabs.open` | — | Open a tab; takes an `OpenTabRequest` and options |

- **⌘1–⌘9 target tabs or groups.** The app chooses with
  `selectTarget: 'tab' | 'group'` on `TabArea` or `TabShell`; the default is
  `'tab'`, as in browsers and editors. Apps can also rebind the keys.
- **Cycling scope** is configurable: `'workspace'` (every tab, in layout
  order) or `'group'`. The default is `'workspace'`, which is what Linea does.
- **The web has no default key bindings.** Browsers reserve ⌘W, ⌘T, ⌘⇧T,
  ⌃⇥ and ⌘1–9, and Option combinations type characters in text fields on a
  Mac. On the web every tab command is a palette entry, and an app can opt in
  to bindings.
- **Native hosts get the defaults** through the platform adapter. The host
  owns the accelerators, so they work while a webview guest has focus.
- **The command bridge is platform-neutral.** The adapter's `commands` bridge
  (shipped for Electron in #288) gains an argument and is specified for any
  host:

  ```ts
  export interface PlatformCommandBridge {
    subscribe(listener: (command: string, args?: unknown) => void): () => void;
  }
  ```

  Electron feeds it from the preload script. A WKWebView host feeds it from a
  script message handler, which a Swift `CommandGroup` can call. A WKWebView
  adapter is part of this work, so Scout.app and Talkie keep their shortcuts.
- **Commands go to the focused window and group**, and each command runs once:
  when a native bridge is present, the shell does not also bind the same keys
  in the page.
- **Editable targets are respected.** Shell key handling skips events from
  inputs, textareas and contenteditable elements, as
  `OpenScoutAppShell.tsx` does today. Global push-to-talk keys belong to the
  voice agent; the shell never binds them.

### 10. Interaction

v1:

- Click a tab to focus it. Middle-click or the close button closes it.
- Drag a tab to an insertion line in its strip or another group's strip.
  A pane center appends. The outer right and bottom targets open docks.
  Escape cancels the drag. A drag starts with one live tab in a single tab area.
- A move keeps the same instance and selects it at the destination. The
  optional group index counts from zero after removing the moving tab.
  If the source loses its active tab, select the left neighbour, then the
  right. Moving a background tab preserves the source selection. A stale
  group or peer, a same-slot drop and a lone tab splitting its own group
  leave the layout and focus unchanged.
- **Drop a tab on a group's edge to split there,** with a drop preview. The
  first draft deferred this; Linea uses it today through dockview, so leaving
  it out would be a regression for the first migration.
- Drag a split divider to resize. Double-click a divider to equalise.
- Many tabs: when a strip overflows, it scrolls and shows an overflow menu.
  `tabs.switch` searches all open tabs. Colliding titles show a `detail`
  label, such as Scout's host name.
- Closing the active tab selects its right neighbour in the group, then its
  left neighbour if there is no tab on the right. Closing a background tab
  preserves the selected ID. An empty group has no selection (section 4).
- If the closed tab held keyboard focus in the strip, return focus to the
  selected tab button. Leave focus in other controls, including editors.
- Keyboard: the tab strip is a `tablist`. Arrow keys move between tabs, Enter
  focuses, Delete closes. Move and split are palette commands, so they work
  without a pointer.

#### Moving across windows

The host opts in to moving tabs between windows of a single workspace.
A drop over a participating strip resolves to a stable insertion anchor.
A drop on a pane or dock uses the receiver’s layout. A release outside
the app opens a new window. Escape, a lost pointer, an unsupported app or a
rejected destination leaves the original tab in place.

`tabs.detach` opens a window for the active tab. `tabs.dock-back` returns it
to its home group when available. Track the positions of other tabs still
away so [return order](../../packages/web/hudsonkit/__tests__/fixtures/tab-windows.json)
does not scramble the original strip. Close an emptied child window. A native
close with tabs still open should first return those tabs to the owner.
Keep the session and tab ID through the move. Assign keyboard focus to the
destination. The move must skip explicit-close teardown.

A shared native registry can reparent a view. Separate renderers require an
app that opts in to transfer and can mount from serializable params or a
session reference. The destination confirms import before the source
releases its instance. See [Electron tab windows](../../packages/web/electron/README.md#tab-windows).

v2:

- Sleeping tabs (section 8).

### 11. Look

Hudson owns the visual register. The tab strip uses existing chrome tokens,
and the active tab uses the existing accent. Status uses the existing status
colours (emerald recording or running, amber needs-input, red error). No purple. No new
library: tabs, splits, docks and drag are custom, and
`@base-ui-components/react` is used only for the tab context menu and the
overflow menu.

### 12. Phone width

On phone-width web:

- `TabArea` shows one group at a time, with a tab switcher in the navigation
  bar. The split tree is kept unchanged, so a wider screen restores it.
- Later, when a phone-width consumer needs them: docks open as sheets
  instead of hidden groups, and an app can mark controls that must stay
  reachable (Talkie's record button) so the switcher never covers them.

Native iOS apps are out of scope.

### 13. Activities: work that outlives the UI

This section came from the operator's direction and Fable's review. Long-running
work is separate from the UI layer, so the UI can shut down entirely and pick
the work back up with nothing lost. Recording must not stop on quit; that is
why these apps keep a menu-bar or background process. The UI shows that work
and controls it remotely. Work tied to the UI really stops on quit.

**Who owns what:**

| | Owner | On tab close | On UI quit | Examples |
| --- | --- | --- | --- | --- |
| View state | The tab (`params`) | Goes to the reopen stack | Saved and restored | Scroll position, book location, route |
| Session work | The UI process: Provider, renderer, or a child the UI spawned | Stops (asks first if held) | Stops | Web guest, renderer-spawned terminal, in-page preview, unsent draft |
| Activity | A host that outlives the UI: menu-bar agent, daemon, broker, server | Nothing happens | Nothing happens | Recording, transcription, agent flight, host-run playback |

Playback is the app's choice, per kind, and two questions are separate:

- *Where it runs*: in the UI process, or in the host.
- *When it stops*: `lifetime: 'ui'` means the host stops it when the last UI
  detaches; `lifetime: 'host'` means it survives quit.

Recording is always `'host'`. Playback defaults to `'ui'`. An activity may be
`'host'` only if its host can stop it without the UI (a menu-bar item or
tray); otherwise audio could keep playing with no visible control.

**What HudsonKit provides:**

```ts
interface ActivityRef { kind: string; id: string }   // serializable; lives in params

interface ActivitySnapshot {
  ref: ActivityRef;
  state: 'starting' | 'running' | 'paused' | 'ended' | 'failed' | 'unreachable';
  lifetime: 'ui' | 'host';
  title?: string;
  progress?: { position: number; duration?: number };
  /** Commands that apply now: 'pause' | 'resume' | 'stop' | 'seek' | 'rate' | app-defined. */
  controls: string[];
  error?: string;
}

interface PlatformActivityBridge {
  list(): Promise<ActivitySnapshot[]>;
  subscribe(listener: (snapshot: ActivitySnapshot) => void): () => void;
  send(ref: ActivityRef, command: string, args?: unknown): Promise<void>;
}

// PlatformAdapter.activities?: PlatformActivityBridge   (an app may supply its own)
// HudsonAppTabConfig.activityRef?: (params) => ActivityRef | null
// HudsonAppTabConfig.paramsForActivity?: (ref) => params | null   (the inverse; lets
//   the indicator open a tab for an activity that has none)
// useActivity(ref) → ActivitySnapshot | null
// useActivitySender() → (ref, command, args?) => Promise<boolean>
// useActivities() → ReadonlyMap<string, ActivitySnapshot>, one shared list()
//   and subscription per bridge however many components read it
```

- The shell subscribes once and derives strip status for every tab whose
  `activityRef` matches, mounted or not.
- **The status bar shows an activity indicator** ("1 recording · 1
  playing"). It lists every activity, including those with no open tab, with
  "open its tab" and the standard controls. HudsonKit ships a plain
  `<ActivityControls>` for the standard verbs; apps can draw richer ones.
- **Quit:** the shell ends session work and leaves activities alone.
  **Relaunch:** `list()` runs before restore, tabs re-attach by ref, and
  activities with no tab appear in the indicator. An ended activity's tab
  shows its final state (principle 2). An unreachable host shows
  `unreachable`, not a tombstone.
- Two windows can attach to the same activity. That is how two views share
  live work; instances themselves are never shared (section 5).

**Finding and starting the host.** These rules come from reading the
source of Orca, Paradev and T3 Code on 2026-11-27 (see Reuse).

- **Adopt or start.** On launch the UI looks for a running host through a
  manifest file (pid, socket path or port, version) in the app's data folder,
  checks that the pid is alive, and probes the socket. If the host answers, the
  UI attaches. If not, the UI starts it detached and does not own it. The host
  is a separate Rust, Swift or Bun process, never Electron run as Node.
- **One host per data folder.** The host holds a lock on its data folder, so
  two hosts never write the same state. A second UI attaches to the existing
  host; it never starts another one.
- **Replay on attach.** The host keeps a bounded output buffer for each
  activity that streams (terminal output, transcript, agent events), so a UI
  that attaches late catches up without the host re-running anything.
- **Two ways to quit.** A normal quit only detaches the UI: session work
  ends and activities continue. A separate "Quit Completely" command, in the
  app menu and the host's menu-bar item or tray, asks the host to stop its
  activities and exit. The activity indicator shows what Quit Completely will
  stop.
- **Versions.** The manifest carries the host's protocol version. If the UI
  and host disagree, the UI says so and offers to restart the host once its
  `'host'` activities have finished; it never kills them silently.
- **Development builds restart the host** on every launch, so stale host code
  never lingers.
- **Headless.** A host can run with no UI at all, and can be installed as a
  login item or launchd agent. HudsonKit does not install it; the app does.

**Per platform:**

- **Web:** no adapter bridge, so all work is session work unless the app
  supplies a bridge over its own server. Scout's broker is in effect a host,
  so Scout supplies one.
- **Electron is a UI, never a host.** No long-running work runs in
  Electron's main process, and there is no background Electron: ⌘Q quits
  everything Electron started, and that work is session work. Long-running
  work lives in a separate host process written in Rust, Swift or
  TypeScript on Bun. Electron's main process only relays the bridge between
  the renderer (over the preload script) and that host, and stays in sync
  with it.
- **WKWebView:** a script message handler in, `evaluateJavaScript` out. This
  is the strongest case for the bridge, because the web content process can
  be reloaded or killed at any time. The owner is the native app's
  menu-bar agent or another host process.
- **Hosts** are Rust, Swift or TypeScript on Bun, whichever suits the app.
  The bridge contract is the same for all of them.

**App channels.** An app often needs its own messages to the host as well:
Scout's web client talks to Scout.app through about a dozen WKWebView
handlers (settings, companion, glass, voice, native navigation), each with
its own small protocol. Under Electron none of them exist. The bridge
therefore also carries named app channels, so an app needs one seam
instead of one handler per feature:

```ts
interface PlatformHostChannel {
  request(body?): Promise<unknown>;   // the host answers, or rejects if it doesn't serve the channel
  post(body?): void;                  // fire and forget
  subscribe(listener: (body) => void): () => void;   // host pushes
}
// PlatformAdapter.channels?: { channel(name): PlatformHostChannel; has(name): Promise<boolean> }
```

- Wire: `channel.request` and `channel.post` requests, `channel` events.
  `hello` lists the channels the host serves, so a page can hide a feature
  its host lacks instead of failing.
- Pushes that arrive before the page subscribes wait, like commands.
- Channel names and bodies are the app's; HudsonKit only carries them.

**Electron: `@hudsonkit/electron`.** The window, preload and menu setup that
Linea built for itself, made reusable:

- `createHudsonBridge({ activities, channels })` in the main process answers
  the bridge over `ipcMain` and relays: `send(command)`, `publish(snapshot)`,
  `emit(channel, body)`. It serves only pages it attached to.
- The preload (`exposeHudsonBridge()`, or the ready-made
  `HUDSON_PRELOAD`) exposes `window.__hudsonHost` through `contextBridge`
  and buffers events until the page subscribes. It is one CommonJS file, so
  windows keep the sandbox on.
- `createHudsonWindow()`: hidden-inset title bar, context isolation, the
  sandbox, external links to the system browser.
- `installHudsonMenu()`: the section 9 tab commands on their native keys,
  sent to the focused window, plus an optional "Quit Completely".
- `quitWhenWindowsClose()`: no background Electron.
- `createElectronAdapter()` in the page finds the preload and wires
  commands, activities and channels; explicit bridges still win, as Linea
  passes today.

WKWebView carries the same requests and events. `HudWebBridge` (Swift) does
not serve channels yet and rejects them as unsupported, so `has()` is false
there until it does.

**What stays out of HudsonKit:** process supervision, login items, the IPC
transport, media and recording engines, storage of activity records, the
menu-bar UI itself, system Now Playing integration, and each kind's lifetime
choice. Activities are also separate from the existing `services` types
(`types/service.ts`): a service is a daemon that is installed or running; an
activity is one unit of work inside it. The service registry is only how the
shell learns that an activity's owner is unreachable.

## Reuse

| Source | Use it for |
| --- | --- |
| OpenScout `packages/web/client/OpenScoutAppShell.tsx` | Command registration from `hooks.useCommands`, and the editable-target key guard (section 9) |
| Scout `lib/router.ts` (`routeFromUrl`, `routePath`, `routeKey`), `lib/types.ts` (`Route`) | The pattern for URL params and reuse keys (sections 3, 6) |
| Scout `lib/scoutbot.ts`, `lib/world-command.ts` | Opening views from outside the UI, including before it mounts (section 6) |
| Scout `components/hud-grid/hud-grid-layout.ts` | Pure, DOM-free layout operations (principle 5) |
| Scout `lib/sessionRead.ts` | The shape of unread state behind badges (section 7) |
| Scout `lib/persistent-state.ts`, `lib/host-layout.ts` | Versioned persistent keys (section 5) |
| Talkie `TerminalDrawer.swift` | A bottom dock that keeps its height (section 4) |
| Talkie `TalkieDetailLayout.swift`, `layout.json` | Per-kind default layouts (`defaultPlacement`, `defaultSize`) |
| Talkie `ConsolePopoutManager.swift` | Drag a tab out to a window (v2) |
| Talkie `TabDefinitionRegistry.swift` | User-defined tab kinds as files, if Hudson wants presets later |
| Orca `src/main/daemon/` (endpoint adoption, `desktop-core-shutdown.ts`) | Adopt a running host, detach on normal quit (section 13) |
| Paradev `packages/host-service/src/daemon/DaemonSupervisor.ts`, `quit-sequence.ts`, tray | Manifest and socket discovery, output replay buffer, "Quit Completely" (section 13) |
| T3 Code `apps/desktop/src/backend/DesktopHomeOwner.ts`, `server/src/cli/service.ts` | One owner per data folder; installing the host as a launchd service (section 13) |

## Linea migration

| Linea today | With HudsonKit |
| --- | --- |
| dockview `DockviewReact` | `TabShell` |
| `registerTab({ kind, glyph, component })` | One `HudsonApp` per kind, `multiInstance: 'spawnable'`, `tab.glyph` |
| `TabDescriptor.params` | `AppInstance.params`, read through `useTab()` |
| `open(kind, title, params, placement, { pane })` | `useTabs().open({ appId, title, params }, { placement: { dock } })` |
| Guest links into the right pane, ⌘-click in background | `{ placement: { dock: 'right' }, inactive: true }` |
| `openCanvas` one-per-book check | `reuseKey: p => p.bookId`, then `find` the book and open `{ beside }` it |
| `ws.pane.right` / `ws.pane.bottom` prefs, `adoptPanes` | `TabLayoutSnapshot.docks`, set by the importer |
| `workspace:save-layout` IPC | A file-backed `TabStore` on the same IPC, with `windowBounds` under `hostState` |
| `reopenTab` routing by kind | `ClosedTab.from`, falling back to the app's `defaultPlacement` if that group or dock is gone |
| Cycling `api.panels` | `tabs.next` with scope `'workspace'` |
| Terminal cleanup on close | `onClose`, plus `holdWork` while a process runs |
| `shell:command` → `runCommand` | Adapter `commands` bridge → `TabShell` |

The migration is one change, with the shell owner's agreement. It replaces
dockview with `TabShell` and ships with:

- **An importer.** It converts saved dockview JSON, the `ws.pane.*` prefs (running
  `adoptPanes` logic for pre-pane layouts), open tabs and the closed-tab
  history (old `{ kind, title, params }` entries) into a `TabWorkspaceState`.
  It keeps the original file for rollback and imports only after validation
  passes.
- **A compatibility suite.** It runs `TabShell` against real saved Linea
  layouts: pre-pane snapshots, hidden docks, closed history, book and canvas
  placement, background guest links, favicon failures, terminal close and
  reset, and restart.

The webview guest, the terminal and the reading context stay Linea app code.
The Electron window setup, preload bridge and menu move to
`@hudsonkit/electron` (section 13) as a separate change.

## Delivery

1. Extract shared shell parts from `WorkspaceShell`. No change in behaviour.
2. `AppInstance.params`, `HudsonApp.tab`, `useTab()`, `useTabs()`, and the
   activity types (`ActivityRef`, `activityRef`, `useActivity`,
   `useActivities`), since they shape `useTab()`. Works in `WorkspaceShell`
   too.
3. Pure layout module: the split tree, docks, moves, repairs and import. Full
   unit tests, no DOM.
4. `<Docks>`, `<TabArea>`, `<TabShell>` v1, including edge-drop and lazy
   restore. A Hudson example workspace runs at `/demo/tabs`, and an
   `AppShell` example mounts `<TabArea>` in its content at
   `/demo/tabs-in-appshell`. (The first draft said `/app?shell=tabs`; a
   static page can't read the query until hydration, so `/app` would mount
   the canvas shell first.)
5. The platform-neutral command and activity bridges, with Electron and
   WKWebView adapters, and the status-bar activity indicator. Shipped as:
   `createElectronAdapter({ commands, activities, guestHosting })`;
   `createWebKitAdapter()` over a versioned wire protocol
   (`platform/bridgeProtocol.ts`) whose native end is `HudWebBridge` in
   HudsonUIWeb; `<ActivityIndicator>` and `<ActivityControls>` in
   `TabShell`'s status bar. The `/demo/tabs` Recorder app runs a simulated
   host, so closing a recording's tab and reopening it from the indicator
   can be checked on the web.
6. Linea migration, as one change (Linea repo).
   - Alongside: app channels on the bridge, and `@hudsonkit/electron`
     (section 13). Its example runs `/demo/tabs` in an Electron window and
     checks the preload, the sandbox, a channel round trip and menu commands
     reaching the shell.
   - Next: channels in `HudWebBridge`, and OpenScout moving its WKWebView
     handlers onto channels so the same client runs in Electron.
7. v2 items as needed.

Every step ships with vitest tests. Step 4 also ships a browser check at
desktop and phone widths.

## Open questions

None. Every question from the three review rounds is settled (see Review).

## Review

Reviewed on 2026-11-27 by agents in OpenScout (this Mac), Linea (this Mac,
as the LIN-063 shell owner), Talkie (mini) and Scout (arts-mini). A second
round added the operator's direction on long-running work and a review by
Fable.

**First-draft open questions, all settled:**

| Question | Outcome |
| --- | --- |
| Separate `TabShell` or a mode of `WorkspaceShell`? | Separate, and split into `TabArea`, `Docks` and `TabShell` so tabs and docks can be used inside `AppShell` (Scout, Talkie). |
| Free splits plus docks, or docks only? | Both, unanimously. Dock invariants are now explicit. |
| Web shortcuts? | None by default, unanimously. Palette entries plus opt-in bindings; native hosts get keys through the bridge. |
| Mixed canvas and tab layouts? | Not in v1, unanimously. |

**Main changes from the first draft:**

- Principles: tabs are views, the shell never closes a tab itself, hidden is
  not paused, no focus stealing, pure layout logic.
- `TabArea` and `Docks` as embeddable layers (section 2).
- Params name durable objects, may be URLs, and carry a version and
  migration (section 3).
- Docks are separate from the main tree, with invariants (section 4).
- Per-window store key, flush on quit, lazy and tolerant restore
  (section 5).
- App-supplied `reuseKey`, `besideTabWith`, `move`, and opening from outside
  the tree (section 6).
- `setActivity`, `setBadge`, `close`, `onClose`, glyph fallback, confirm
  before closing a busy tab (section 7).
- No unmounting in v1; sleeping in v2 skips busy tabs (section 8).
- Workspace-wide cycling, a platform-neutral command bridge with arguments
  and a WKWebView adapter, editable-target guard (section 9).
- Edge-drop splitting moved into v1; overflow menu, tab switcher, collision
  labels, focus-after-close rules (section 10).
- Docks as sheets on phone-width web; native iOS out of scope (section 12).
- Corrected the guest-link behaviour and expanded the Linea migration into an
  adapter, importer, compatibility suite and switch.

**Second round (operator and Fable):**

| Question | Outcome |
| --- | --- |
| Shared instances across windows? | No. Two windows attach to the same activity instead (section 13). |
| A shell-level "now playing" owner? | No player in HudsonKit. Activities plus a status-bar indicator cover it (section 13). |
| User-defined tab kinds? | App-specific; cut. |

- Principle 1 split work into session work (dies with the UI) and
  activities (owned by a host, survive quit). The first draft's principle
  contradicted itself: "closing never stops a recording", yet `onClose`
  killed terminals.
- New section 13: `ActivityRef`, `ActivitySnapshot`, an activity bridge on
  the platform adapter, `useActivity`, and a status-bar indicator.
- Section 7: activity status is derived from the host, never pushed or
  persisted. Closing a tab attached to an activity never asks.
  `holdWork` replaces "confirm before closing a busy tab". `onClose` runs on
  user close only. `unread` became `badge > 0`.
- Section 8: sleeping is blocked by held session work, not by activity; audio
  follows the same lifetime rule.
- Smaller cuts: `besideTabWith` became `find` plus `{ beside }`; params
  versioning is optional; host data in the store goes under `hostState`; no
  default for ⌘1–⌘9; phone sheets wait for a phone consumer.

**Third round (operator):**

| Question | Outcome |
| --- | --- |
| ⌘1–⌘9 on native hosts? | Select tab N by default; the app can target groups instead or rebind (section 9). |
| Keep the Linea adapter step? | No. The migration is one change, with the importer and compatibility suite in it. |
| Electron quit for long-running work? | No background Electron. Long-running work lives in a Rust, Swift or Bun host; Electron is only a UI that stays in sync with it, and ⌘Q quits it fully (section 13). |

**Fourth round (source survey):** Orca, Paradev and T3 Code, read on
2026-11-27, all keep long-running work outside the Electron UI. Orca and
Paradev keep terminals alive after quit in a detached daemon and reattach;
T3 Code stops its server on quit unless it is installed as a service. None
keeps all work alive, and Orca and T3 Code run their background process as
Electron-as-Node. Section 13 adopts their discovery, replay, quit and
ownership patterns, keeping the rule that hosts are never Electron.
