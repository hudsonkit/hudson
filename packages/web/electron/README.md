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

```ts
import { installBrowser, serveBrowserRelay } from '@hudsonkit/electron/main';

const browser = installBrowser({ bridge, partitions: (p) => p === 'persist:hudson-myapp-browser', appId: 'myapp-browser' });
const relay = await serveBrowserRelay({
  browser,
  socketPath: join(app.getPath('userData'), 'browser-relay.sock'),
  infoPath: join(app.getPath('userData'), 'browser-relay.json'),
  app: 'My App',
});
```

`installBrowser` serves page capture, element and area grabs, and takeover to the page that shows the tab.
`serveBrowserRelay` lets a host process drive the tabs over the Chrome DevTools Protocol, with no remote-debugging
port. The page side is `<BrowserView>` from `@hudsonkit/electron/browser` (below).
[HUD-016 §6a](../../../docs/specs/hud-016-tab-lifecycle.md) has the details.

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

### Browser tabs in the page

```tsx
import { BrowserView } from '@hudsonkit/electron/browser';

<BrowserView url={url} partition="persist:hudson-myapp-browser" appId="myapp-browser" onGrab={send} />;
```

The partition must be one that `installBrowser`'s `partitions` accepts. Import this entry only from code that runs in
Electron, or behind a dynamic `import()`: a web-only build should never resolve `@hudsonkit/electron`. Outside Electron
the view renders a placeholder. Its channel types (`HudsonGrabPayload`, `HUDSON_BROWSER_CHANNEL`, …) are in
`hudsonkit/bridge-protocol`.

