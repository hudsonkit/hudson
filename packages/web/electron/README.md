# @hudsonkit/electron

This package sets up a HudsonKit app in Electron: the window, the preload script, the app menu, and the bridge relay. It
follows the rules in [HUD-015 §13](../../../docs/specs/hud-015-tabs.md):

- **Electron is a UI, never a host.** The main process only relays. Recording, transcription and agent work run in a
  separate host process (Swift, Rust or Bun). The bridge's providers talk to that process.
- **There is no background Electron.** When the last window closes, the app quits.

## Install

The Electron adapter ships as source. Build it from a pinned Hudson checkout
with the matching SDK. From the repository root, run

```sh
bun install --frozen-lockfile
bun run --filter @hudsonkit/ai build
bun run --cwd packages/web/hudsonkit build
bun run --cwd packages/web/electron build
bun run --cwd packages/web/electron check:consumer --skip-build
bun pm pack --cwd packages/web/electron --filename "$PWD/hudsonkit-electron.tgz"
```

In the consuming app, install that archive alongside the SDK and Electron.
Keep one copy of each peer in the app.

```sh
bun add ./hudsonkit-electron.tgz hudsonkit@0.7.1
bun add -d electron@44.9.3
```

Copy the archive to the app first, or use its full path. The adapter uses
the workspace channels introduced in HudsonKit 0.7.1.

## Main process

```ts
import { app } from 'electron';
import { createHudsonBridge, createHudsonWindow, installHudsonMenu, quitWhenWindowsClose } from '@hudsonkit/electron/main';

const bridge = createHudsonBridge({
  // Relays the page's activity requests to the process that owns them.
  activities: { list: () => host.activities(), send: (ref, command, args) => host.send(ref, command, args) },
  // App channels: your own messages, under names you choose.
  channels: { settings: (body) => host.settings(body) },
});
host.onActivity((snapshot) => bridge.publish(snapshot));

quitWhenWindowsClose();
app.whenReady().then(() => {
  installHudsonMenu({ bridge, onQuitCompletely: () => host.stopAll() });
  createHudsonWindow({ url: process.env.DEV_URL, file: 'out/index.html', bridge });
});
```

`createHudsonWindow` turns on context isolation and the sandbox, and loads the ready-made preload (`HUDSON_PRELOAD`).
If your app has its own preload, call `exposeHudsonBridge()` from `@hudsonkit/electron/preload` in it, and pass it as
`preload`.

### Tab windows

Install once per bridge, then enroll each independent home window. Use a
trusted app URL for the home and its children. The URL including the query
must match. A hash can select the view. The factory returns a fresh window
synchronously and loads the same workspace with the same preload and guest
policies. The bridge enrolls each child automatically.

```ts
import { app } from 'electron'
import { join } from 'node:path'
import { installWorkspaceTabWindows } from '@hudsonkit/electron/main'

const windows = installWorkspaceTabWindows(bridge, {
  recoveryDirectory: join(app.getPath('userData'), 'tab-windows'),
  openWindow({ point }) {
    return createHudsonWindow({
      bridge, url, showInactive: true,
      window: point ? { x: Math.round(point.x), y: Math.round(point.y) } : {},
    })
  },
})
const home = createHudsonWindow({ bridge, url })
windows.attach(home, url)
```

Here `url` is the absolute document URL. For multiple workspaces, use the
factory’s `workspaceId` to select the matching renderer state. The renderer
must [enable transfers](../hudsonkit/README.md#moving-tabs-between-windows)
for its tab area and participating apps. Only windows under the same home
with the same workspace can exchange tabs. The main process resolves the
desktop point and the receiver computes placement at its own zoom level.

A native close returns the child’s tabs to its home. If the return fails,
a visible window offers to stay open or close explicitly. Keep the
coordinator until the windows close, then call `windows.dispose()`.

#### Restore detached windows after quit or a crash

Set `recoveryDirectory` as above and use a persistent renderer store shared
by every window. The default local store works when the windows share an
origin and a persistent Electron session. Give each home a stable, unique
`windowId` within its workspace. The default is `main`. Reopen the same
document URL, workspace and home key on launch. Without a recovery directory
or with `store={null}`, quitting returns tabs to the home.

With recovery enabled, quitting keeps detached windows in the session.
The main process atomically saves an index of window IDs, child bounds,
focus and tab ownership. On next launch the home renderer checks the
snapshots, resolves interrupted moves and reopens children with surviving
tabs. Bounds are constrained to available displays. Use `showInactive`
so children can open without stealing focus while the shell restores it.
An unreadable index is left untouched and prevents transfer registration
for that home. A missing or empty child snapshot cannot restore a window.

Chromium writes local storage to disk asynchronously. After docking back,
the index keeps the old window ID until a later launch confirms all its
tabs are accounted for. A surviving draft can then return to the home
without reopening a closed window. A transfer counter on each tab lets
the renderer distinguish a newer draft from a stale home copy after
consecutive crashes. If only one renderer reloads, it checks
the other window's saved copy before dropping a duplicate. A cancelled
quit restores children that closed before their home vetoed the quit.

The renderer store holds the draft itself. Read `const { params, setParams } = useTab()`
in the component, then call `setParams({ ...params, draft: nextText })` in
the change handler or persist edits in your app’s document store. `onTransfer` captures a move
only. A crash can lose edits held in component state or waiting for a
debounced save. A terminal needs its own surviving session to reconnect.

Run `bun scripts/smoke-workspace.ts /path/to/Electron.app --tab-windows`
for the hidden two-window check. It uses Chromium pointer capture, injects
desktop coordinates for offscreen windows and checks a simulated session relay.
On macOS use `--tab-window-recovery` instead to force-stop the hidden fixture
with a move in progress, restore its draft, selection, focus and bounds,
and cancel a quit. It force-stops again immediately after docking back, then
checks for missing tabs and duplicates both on relaunch and when only the
source renderer reloads mid-transfer. The test uses a temporary profile.

### TabShell commands

If your renderer uses `TabShell`, install its menu before loading the page.
The default menu keeps the existing `TabArea` bindings.

```ts
import { installHudsonMenu, TAB_SHELL_MENU_COMMANDS } from '@hudsonkit/electron/main';

installHudsonMenu({ bridge, tabCommands: TAB_SHELL_MENU_COMMANDS });
```

On macOS, `⌘,` opens Settings, ⌘⇧P opens the command palette and ⌘P searches tabs, even
inside a browser guest. Other platforms handle Ctrl shortcuts in the page so terminal
control keys still reach the shell. The palette also offers **Settings…** and **Switch Tab…**.

For a TabShell with sidebar, inspector, and bottom panel slots, set
`tabCommands: [...TAB_SHELL_MENU_COMMANDS, ...TAB_PANEL_MENU_COMMANDS]`.
Import both lists from `@hudsonkit/electron/main`. If the shell supplies only some slots,
include the corresponding toggle entries and **Reset Panel Sizes**. On macOS, the panel
accelerators also work while a browser guest has focus. The focused window
enables only the commands available for its active tab. Settings, the palette
and close confirmation temporarily disable the panel menu. A panel shortcut
claimed by an app command stays with the app.

Settings applies appearance and named themes live. The palette and tab search shortcuts
can be changed or reset together. The host checks both against reserved shortcuts and
extra menu accelerators before accepting either change. Windows sharing an origin and
session sync their preferences. On macOS the focused window supplies the application
menu bindings. Read `Menu.getApplicationMenu()` for the current menu after a change.

Escape returns to the previous input, including an unfinished address and its selection.
Choosing a loaded browser tab resumes the page. A tab still opening focuses the address bar.
In a split workspace, only the focused browser tab receives native browser commands.

### Browser tabs

Three pieces: `installBrowser` in main, a window with a guest policy, and `browserTabApp()` in the page.

```ts
// main
import { app } from 'electron';
import { createHudsonBridge, createHudsonWindow, installBrowser } from '@hudsonkit/electron/main';

const bridge = createHudsonBridge({ /* activities, channels */ });

app.whenReady().then(() => {
  // Serves capture, grab and takeover on the `hudson.browser` channel. Defaults: partition
  // `persist:hudson-browser`, tab app `hudson.browser`, which match browserTabApp()'s.
  installBrowser({ bridge });
  // `guests` lets this window host <webview> tabs. Without it there is no <webview> tag in the
  // window, and a browser tab says so instead of loading.
  createHudsonWindow({ url: process.env.DEV_URL, file: 'out/index.html', bridge, guests: {} });
});
```

```tsx
// page
import { createElectronAdapter, PlatformProvider } from 'hudsonkit';
import { TabArea } from 'hudsonkit/workspace';
import { browserTabApp } from '@hudsonkit/electron/browser';

const browser = browserTabApp(); // options: partition, suggestions, onGrab, onSendConsole, useOptions, …

<PlatformProvider adapter={createElectronAdapter()}>
  <TabArea apps={[...apps, browser]} />
</PlatformProvider>;

// Open a page: tabs.open({ appId: browser.id, params: { url: 'https://example.com/' } })
```

A browser tab is an ordinary tab app: it restores, sleeps and wakes from its `{ url }` params. To put a page somewhere
else (a side pane, a split), render `<BrowserView url partition />` from the same entry yourself. A custom partition
must be one `installBrowser`'s `partitions` accepts, and a custom app id must match its `appId`.

When the window can't host a browser tab, the tab shows which piece is missing and logs it with `console.error`: no
guest policy on the window, no `installBrowser` in main, or no host bridge in the page.

**Web builds.** Import `BrowserView` and `browserTabApp` only from the Electron entry of your app.
Shared pages can use `hudsonkit/browser` for address handling, capture descriptions and the browser channel.
The full wire types live in `hudsonkit/bridge-protocol`. Both SDK entries work without Electron.

### Pick an element

Pass `onElementPick` to `browserTabApp` or `BrowserView` to enable **Pick an element**.
Click a page element to inspect it. Escape and the toolbar button cancel the pick.

```ts
const browser = browserTabApp({
  onElementPick({ page, target }) {
    showPickedElement(page.url, target.selector, target.accessibleName ?? target.tagName);
  },
});
```

The host can also call `browser.pickElement(guestId)` and `browser.cancelGrab(guestId)`.
The `element.pick` request returns a `HudsonElementPick` or `null` on cancellation.
The renderer callback receives successful picks only. With both callbacks installed,
`onGrab` continues to handle region and page captures. Supplying only `onGrab` keeps
the rich element capture.

Electron and `HudsonUIWeb.HudElementPicker` run the same script in an isolated world.
Keep one picker per WebKit pane and call `cancel()` on hide, process loss or close.
Replacing a pick or navigating abandons the pending request. No debugger is needed.
Treat the selection as a description of the current document, never as code.

- `page.url` comes from the host. Credentials, query and fragment are removed.
- `target` contains a lowercase tag name, CSS selector, optional role and label, and
  a viewport rectangle in CSS pixels. Selectors identify the main document element
  at pick time. Embedded frames and shadow trees are represented by their outer element.
- Picks omit HTML, form values, screenshots and framework internals.

After changing the picker script, run `bun scripts/element-picker.ts` in this
package to refresh the Swift source. `bun run test` checks that they match.
On macOS, `bun scripts/smoke-element-picker.ts /path/to/Electron.app` exercises
the host bridge and a hidden guest with a synthetic page.

### Agents in browser tabs

```ts
import { serveBrowserRelay } from '@hudsonkit/electron/main';

const browser = installBrowser({ bridge });
const relay = await serveBrowserRelay({
  browser,
  socketPath: join(app.getPath('userData'), 'browser-relay.sock'),
  infoPath: join(app.getPath('userData'), 'browser-relay.json'),
  app: 'My App',
});
```

`serveBrowserRelay` lets a host process drive the tabs over the Chrome DevTools Protocol, with no remote-debugging
port. [HUD-016 §6a](../../../docs/specs/hud-016-tab-lifecycle.md) has the details.

## Page

```tsx
import { createElectronAdapter, PlatformProvider } from 'hudsonkit';

<PlatformProvider adapter={createElectronAdapter()}>…</PlatformProvider>
```

The adapter finds the preload bridge, and wires up:

- **Commands:** menu keys such as ⌘W, ⌃⇥ and ⌘1–9 run the shell's tab commands.
- **Activities:** they show in the status-bar indicator.
- **Channels:** `adapter.channels.channel('settings').request(…)`. Use `has(name)` to hide a feature that the host
  doesn't serve.

The same page code runs under WKWebView, through `createWebKitAdapter()` and `HudWebBridge`, and on the plain web,
where these bridges don't exist.

## Checks

```bash
bun run test             # main, preload and page halves, against hudsonkit's source
bun run typecheck
bun run check:consumer   # packs hudsonkit and this package, and builds throwaway apps outside the repo
```

On macOS, `bun scripts/smoke-workspace.ts /path/to/Electron.app` runs hidden windows with
a synthetic browser page and simulated terminal transport. It checks workspace restore,
native menu callbacks through the preload, Chromium keyboard events, tab search, focus
return, theme changes and shortcut sync, persistence and reset. The hidden windows cannot
receive system keyboard shortcuts.

`check:consumer` builds three apps with no monorepo aliases or hoisting. A web-only app must build without this package
and contain no browser view code. An app that imports only `./browser` must build without hudsonkit's optional peers.
An app with a `TabArea` and `browserTabApp()` must build, and in jsdom its tab must read its URL, which proves the
page and hudsonkit share one copy of each context. It needs the npm registry or bun's cache.

## Example

```bash
bun run --cwd packages/web/electron build
```

```bash
bun dev
```

```bash
bun run --cwd packages/web/electron example
```

The example opens `/demo/tabs` in a window. Set `HUDSON_EXAMPLE_CHECK=/path/out.json` to run a scripted check instead.
The check covers the preload, the sandbox, a channel round trip, and menu commands reaching the shell. It writes the
results and a screenshot, then quits.

Bun doesn't run Electron's install script by default. Before the first run, fetch the binary:

```bash
node node_modules/electron/install.js
```
