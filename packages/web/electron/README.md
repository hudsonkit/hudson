# @hudsonkit/electron

This package sets up a HudsonKit app in Electron: the window, the preload script, the app menu, and the bridge relay. It
follows the rules in [HUD-015 §13](../../../docs/specs/hud-015-tabs.md):

- **Electron is a UI, never a host.** The main process only relays. Recording, transcription and agent work run in a
  separate host process (Swift, Rust or Bun). The bridge's providers talk to that process.
- **There is no background Electron.** When the last window closes, the app quits.

## Install

```sh
bun add @hudsonkit/electron hudsonkit
bun add -d electron
```

`hudsonkit` and `electron` are peer dependencies: the app owns one copy of each.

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

**Web builds.** `@hudsonkit/electron/browser` is for code that runs in Electron. An app whose page also ships as a
plain web build should import it only from its desktop entry, or alias it to a stub in the web build, so the web build
never resolves `@hudsonkit/electron`. The channel types (`HudsonGrabPayload`, `HUDSON_BROWSER_CHANNEL`, …) are in
`hudsonkit/bridge-protocol`, which web code may import.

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
