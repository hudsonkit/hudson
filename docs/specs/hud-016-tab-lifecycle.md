# HUD-016 — Tab lifecycle

Status: draft. Delivery step 1 (content states and the sleep policy) is
implemented in `hudsonkit/workspace`; steps 2 to 5 are not. It extends HUD-015 section
8 ("Hidden tabs and sleeping") and the session-work rules in HUD-015 section
13.

## What

This spec defines what happens to a tab's content from the moment it opens to
the moment it closes:

- how a hidden tab stays cheap;
- when a hidden tab sleeps (unmounts), and what keeps it awake;
- how web guests are created, hardened, throttled and destroyed in Electron;
- how the shell recovers when a renderer or a guest crashes;
- how the host measures memory so the limits can be tuned.

The goal is a window that can stay open all day, with dozens of tabs, and use
a predictable, bounded amount of memory. The user does not manage this
directly. HudsonKit enforces it in one place, so an app cannot leak a guest
or a listener by forgetting a cleanup step.

## Where this comes from

On 2026-11-27 we read the tab code of three Electron apps that ship tabbed
workspaces to many users. Each finding below was checked against the
source at these commits:

| App | Commit | Electron |
| --- | --- | --- |
| Paradev (`ParadevAI/Paradev`) | `b0b0cdc6` | 44.10.0 |
| Orca (`stablyai/orca`) | `ea95a405` | 45.4.1 |
| T3 Code (`pingdotgg/t3code`) | `abd37ea3` | 44.10.1 |

The three apps agree on these points:

1. **Tabs are state in one renderer.** Tabs and the split layout are store
   records saved with a short debounce. No app uses one BrowserWindow or one
   WebContentsView for each tab. HudsonKit's `TabArea` already works this way.
2. **A web guest never moves in the DOM.** Electron destroys a `<webview>`'s
   guest when its element is removed or reparented. All three apps render
   guests in a fixed layer and position them over the tab's box. T3 uses a
   measured slot, Orca uses CSS anchor positioning, and Paradev uses a
   body-level root. `TabArea`'s content layer already does this.
3. **Main enforces guest security.** `will-attach-webview` rejects unknown
   partitions, deletes any preload the page asked for, and forces the sandbox
   and context isolation. The page's markup counts only as a request.
4. **Hiding has stages.** A hidden tab is first kept mounted and not painted.
   Then a policy unloads it: Paradev uses an LRU under a memory budget
   (`budgetShare: 0.06, minLoaded: 3, maxLoaded: 20`, swept every 60 s),
   Orca uses a timer (4 awake hours). T3 never unloads guests.
5. **Some state blocks unloading.** Orca does not discard a page while it is
   loading, has DevTools open, has a debugger attached, holds form edits,
   shows a POST result, plays audio, is captured, or is held by an agent.
6. **Throttling is off only on request.** Background guests are throttled.
   An agent, a recording or a capture holds a counted lease that turns
   throttling off until the last lease is released (Orca's
   `RendererPublicationThrottle`, Paradev's `agentWakes`).
7. **Crashes reload, within a budget.** T3 reloads a crashed window up to 3
   times in 60 s and then backs off, but never leaves the window blank. T3
   remounts a crashed guest up to 3 times in 30 s, with backoff from 250 ms,
   by changing the key of the guest's wrapper element.
8. **PTYs never live in the window.** All three run terminals in a separate
   Node process. Hidden terminal views are capped (Paradev 12, Orca 6 warm,
   T3 10) and an evicted view replays from history when it is shown again.

Gaps that none of the three apps fill: none uses the Page Lifecycle
freeze/discard API, and only Paradev evicts by memory. Timers and count caps
are enough at their scale.

Two platform facts came out of the same reading:

- On macOS, T3 found that Electron 43 can permanently blank a `<webview>`
  after `visibility: hidden` (`HostedBrowserWebview.tsx:365`).
- Electron does not change a guest's `document.visibilityState` when its tab
  is hidden, only when the window is hidden. Orca sends the real state to the
  guest itself (`browser-guest-page-visibility.ts`).

## What stays as it is

- HUD-015's principles. In particular, the shell never closes a tab on its
  own, and hidden does not mean paused.
- The ownership table in HUD-015 section 13. Session work stops when its tab
  closes and when the UI quits. Activities live in a host and are never
  affected by tab state.
- No background Electron. `@hudsonkit/electron` quits when the last window
  closes. Paradev and Orca keep a terminal daemon running after quit; Hudson
  does not, because work that must outlive the window is an activity and
  belongs to the host (the menu-bar app, a daemon, the broker).
- `TabArea`'s content layer: panels are keyed by `instanceId`, in a stable
  order, and are never reparented.

## Decisions

### 1. Four content states

Each open tab is in exactly one content state. `TabArea` owns the state.

| State | Mounted | Painted | Entered when |
| --- | --- | --- | --- |
| `unloaded` | No | No | The tab was restored and has never been shown (lazy restore, HUD-015 section 5). |
| `visible` | Yes | Yes | The tab is the active tab of a shown group. |
| `hidden` | Yes | No | The tab was `visible` and another tab or group took its place. |
| `sleeping` | No | No | The sleep policy (section 3) unmounted a `hidden` tab. |

Transitions:

- `unloaded` → `visible`: when the tab is first shown.
- `visible` ↔ `hidden`: when the tab or its group is shown or hidden.
- `hidden` → `sleeping`: only by the sleep policy.
- `sleeping` → `visible`: when the tab is shown. The app remounts from
  `params`.
- Any state → closed: when the user or the app closes the tab.

`useTab()` adds `state: 'visible' | 'hidden'`. A mounted tab can only be in
one of those two states. The existing `visible` boolean stays.

### 2. A hidden tab is not painted

- `TabArea` must hide a panel with `display: none` (the `hidden` attribute,
  as now). It must not use `visibility: hidden` on a panel that can hold a
  guest, because of the macOS blanking bug.
- A panel must not be reparented, and the content layer must keep its stable
  order. A guest's element must not move when tabs are reordered, moved
  between groups, or docked.
- A tab moved to another window is a new mount. A guest cannot move between
  windows. The app restores the page from `params`.
- In Electron, the host sends the real visibility to each guest (section 6),
  so pages that pause on `visibilitychange` behave as they do in a browser.

### 3. Sleep policy

A tab sleeps only if its app declares `tab.sleeps: true`. The default stays
`false`, as in HUD-015. A tab that is attached only to an activity should set
`sleeps: true`, because its strip status comes from the activity bridge.

A sleepable `hidden` tab sleeps when either rule matches:

- **Idle:** it has been hidden for `idleMs` and it is not in the warm set.
- **Cap:** more than `maxHiddenMounted` tabs are hidden and mounted. The
  least recently visible sleepable tab sleeps first, until the count is
  within the cap.

In Electron, a third rule applies to tabs that hold a guest:

- **Memory:** total guest memory is over `guestMemoryBudget`. The least
  recently visible sleepable guest tab sleeps first, until memory is within
  budget or only `minWarm` guest tabs are mounted.

| Setting | Default | Source of the default |
| --- | --- | --- |
| `warm` | 4 most recently visible hidden tabs | Orca's 4 hot worktrees and 6 hot tabs |
| `idleMs` | 10 minutes of awake time | Between Orca's 5-minute hot retention and its 4-hour discard |
| `maxHiddenMounted` | 16 | Between T3's 10 and Paradev's 20 |
| `guestMemoryBudget` | 6% of physical memory | Paradev's `budgetShare: 0.06` |
| `minWarm` | 3 guest tabs | Paradev's `minLoaded: 3` |

These defaults are starting values. A soak test (see Acceptance) sets the
final values. Apps can override them through `<TabArea lifecycle={...}>`.

Rules for the clock and the sweep:

- `idleMs` counts awake time only. In Electron, the host pauses the clock on
  `powerMonitor` `suspend` and resumes it on `resume`. On the web, the shell
  pauses it while `document.visibilityState` is `hidden`.
- The policy runs when a tab is hidden, when a hold is released, and once
  every 60 s. It sleeps at most 4 tabs in each run (Orca's limit on
  concurrent discards).

### 4. Sleep holds

A tab with a sleep hold must not sleep. The policy skips it and does not
count it against `maxHiddenMounted`.

The shell adds these holds itself:

- The tab contains the focused element.
- The tab has session work held through `holdWork()`. A tab that is running
  session work must not lose it to sleep.
- The tab holds a keep-awake lease (section 5).
- In Electron, the tab's guest is loading, plays audio, has DevTools open, or
  has a debugger attached. The host reports these states (section 6).

An app adds its own holds with a new call:

```ts
interface TabHandle {
  // …existing members…
  /** Keep this tab mounted while hidden. Returns a release function. */
  holdAwake(reason: string): () => void;
  /** Runs before the tab sleeps. Save view state with setParams here. */
  onSleep(handler: () => void): () => void;
}
```

`holdWork` and `holdAwake` are different:

- `holdWork` means "closing this tab stops work". Closing asks first. It also
  prevents sleep.
- `holdAwake` means "this tab must stay mounted, but closing it is safe". Use
  it for an unsaved scroll position you cannot store in `params`, a form with
  typed text, or a page that an agent is reading.

Before a tab sleeps, the shell calls its `onSleep` handlers in order, then
unmounts it. `onSleep` must be synchronous. A handler that throws does not
block the sleep. The shell logs the error and continues.

A tab sleeps only while hidden, so its panel is already `display: none` when
`onSleep` runs, and layout reads such as `scrollTop` return 0. An app must
record those values while the tab is visible (for example, on `scroll`) and
save the recorded value in `onSleep`.

The warm set counts only tabs that can sleep. A tab whose app does not set
`sleeps` never takes a warm place, because it would not use it.

The strip shows a sleeping tab with its normal title and icon, dimmed. Its
badge and status stay, because the app sets them through `useTabs()` or
because they come from the activity bridge.

### 5. Keep-awake leases

```ts
interface TabHandle {
  /** Keep this tab running at full speed while hidden. Returns a release function. */
  keepAwake(reason: string): () => void;
}
```

- A lease is counted. The tab is awake while one or more leases are held.
- A lease is also a sleep hold (section 4).
- In Electron, the host turns `setBackgroundThrottling(false)` on for the
  tab's guest while a lease is held, and turns it back on when the count
  reaches 0.
- On the web and in WKWebView, a lease is only a sleep hold. HudsonKit cannot
  turn browser timer throttling off.
- Use a lease for an agent that drives a page, a capture, or a recording
  preview. Do not use one to keep a page fresh for when the user comes back.
  That is what `warm` is for.

### 6. Web guests in Electron

`@hudsonkit/electron` adds a guest policy to `createHudsonWindow`:

```ts
interface HudsonGuestOptions {
  /**
   * Partitions a guest may use. Each must start with `persist:hudson-` or
   * `hudson-` (in-memory). Default: any partition with those prefixes.
   */
  partitions?: (partition: string) => boolean;
  /** URLs a guest may load. Default: http and https only. It can only narrow that. */
  allowUrl?: (url: string, guest: HudsonGuestContext) => boolean;
  /** A preload chosen by main for every guest. Default: none. */
  preload?: string;
  /** What happens to window.open and target=_blank in a guest. Default 'tab'. */
  openLinks?: 'tab' | 'external' | ((url: string, guest: HudsonGuestContext) => 'tab' | 'external' | 'deny');
}

createHudsonWindow({ url, bridge, guests: { /* HudsonGuestOptions */ } });
```

If `guests` is set:

1. The window enables `webviewTag`. If `guests` is not set, `webviewTag` stays
   off, as now.
2. On `will-attach-webview`, main:
   - prevents the attach if the partition or the URL is not allowed;
   - deletes `preload`, `preloadURL` and `additionalArguments` from the
     request, then sets `preload` to `guests.preload` if one is given;
   - sets `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`,
     `webSecurity: true` and `allowRunningInsecureContent: false`.
3. On `did-attach-webview`, before the guest loads, main installs:
   - a `setWindowOpenHandler` that applies `openLinks`. `'tab'` sends a
     `tabs.open` command over the command bridge with the URL as `params`,
     then denies the native window. `'external'` opens the system browser.
   - `will-navigate` and `will-redirect` handlers that apply `allowUrl`;
   - the throttling, visibility and state reporting below.

   Orca installs these at attach time because an early redirect or a
   `target=_blank` can run before a later registration.
4. Main keeps one guest registry for each window, keyed by `webContents.id`,
   with the tab's `instanceId`. The renderer reports the `instanceId` when a
   guest attaches. Every listener main adds to a guest is recorded in the
   registry. Main removes them all on the guest's `destroyed` event.
5. Main reports guest state to the shell over a `hudson.guests` channel:
   `loading`, `audible`, `devtools`, `debugger`, `crashed`, `unresponsive`,
   and memory (section 8). The shell uses it for sleep holds (section 4),
   crash recovery (section 7) and the strip.
6. Main sends each guest its real visibility when its tab becomes `visible`
   or `hidden`: it sets `document.visibilityState` and `document.hidden` in
   the page and fires `visibilitychange`, and sets them again after each load
   while the tab is hidden.
7. A guest with a hold (`hold`/`release` on `hudson.guests`, for example an
   agent driving it) keeps background throttling off until its last hold ends.

Partition names:

- `persist:hudson-<appId>` is the default for an app's guests.
- `persist:hudson-<appId>-<profile>` is for apps with more than one profile.
- `hudson-<appId>-<id>` (no `persist:`) is for a private session that is
  cleared when its last guest closes.

The guest element and its page stay app code, as HUD-015 says for Linea.
HudsonKit owns only the policy in main and the lifecycle around the element,
and, for browser tabs, the parts in section 6a.

### 6a. Browser tabs

A browser tab is a guest that shows any web page: an agent's dev server, docs,
the app being built. HudsonKit provides the parts every app would write the
same way. The app chooses what it does with a picked element, and can keep
its own tab id and partition by passing them to `browserTabApp`.

**The view (`@hudsonkit/electron/browser`).** The view ships in the Electron
package, not in `hudsonkit`: it needs a `<webview>`, and a web build that
imports `hudsonkit` must not reach the Electron path. Since 0.7.1,
`hudsonkit/browser` contains only address and capture helpers, the browser
channel and types. The 0.6 browser view moved to the Electron adapter in
0.7.0. The view reads its platform
adapter and its tab through `hudsonkit/context`, whose import graph is React
only. `browserTabApp(options?)` wraps the view as a tab app that an Electron
app adds to its `TabArea`'s `apps`; its params are `{ url }`, and it sleeps
and restores from them. Core has no built-in browser tab.

`<BrowserView url partition>` draws a
toolbar (back, forward, reload or stop, an address bar) above the guest. The
address bar takes a URL, a host, a port (`5173` opens
`http://localhost:5173/`) or `host:port`. It never loads another scheme.
Free text searches only when the app passes a search URL. The view binds the
guest to its tab, sends it its visibility, and recovers a crashed page by
remounting it three times in 30 seconds (after 250, 500 and 1000 ms) before
it shows a notice. With `onGrab`, the toolbar adds three buttons: pick an
element, capture an area, capture the page. `describeGrab` turns a result into
Markdown for a chat.

**Main (`installBrowser` in `@hudsonkit/electron`).** It serves the
`hudson.browser` channel to the page that owns the guest, and only to that
page. Its tab app id and partition default to `browserTabApp()`'s
(`hudson.browser`, `persist:hudson-browser`). In an Electron window without a
guest policy or without `installBrowser`, the view names the missing piece
and logs it once with `console.error`, instead of showing a page that never
loads. The channel:

- `capture`: a PNG of the page or a rectangle, scaled down until it fits a
  byte budget (2 MB by default).
- `grab`: runs the picker in an isolated world (1717) with its overlay in a
  closed shadow root, so page scripts can't read or move it. React component
  names and the source file come from the main world through a marker
  attribute. `clampGrabPayload` limits every field, strips query strings and
  fragments from URLs, and drops attributes that look like secrets.
- `takeover`: ends an agent's debugger lease on the page.

**Agents (`attachDebugger`, `serveBrowserRelay`).** An agent drives a tab over
the Chrome DevTools Protocol through one `webContents.debugger` lease per tab.
It is never a remote-debugging port. While a lease is held, the view shows
"<driver> is using this page" and a Take over button. The guest holds
`agent:<driver>`, so its tab doesn't sleep and isn't throttled. The lease
refuses browser-wide domains (`Browser.*`, `Target.createTarget`,
`Target.attachToBrowserTarget`, `SystemInfo.*`, `Tethering.*`,
`Storage.clearDataForOrigin`). The lease ends when the page closes.

`serveBrowserRelay` puts the leases on a Unix socket for a host process. The
socket and its info file (`{ version, socketPath, token, pid, app }`) have
mode 0600. A client sends `hello` with the token first. Then it can send
`targets`, `open`, `attach`, `send`, `detach` and `capture`, one JSON object
per line. When a client disconnects, its leases end. The socket path must fit
in 103 bytes.

### 7. Crash and hang recovery

**Window renderer.** In `createHudsonWindow`, main listens for
`render-process-gone`.

- If the reason is `crashed`, `oom`, `killed` or `abnormal-exit`, main
  reloads the window after 500 ms.
- Main allows 3 reloads in 60 s. After that, it waits until the oldest
  reload is 60 s old, then reloads again. The window must not stay blank.
- If the reason is `clean-exit`, main does nothing.
- Tabs restore from the saved layout, as on relaunch. Session work in the
  renderer is lost. Activities are not affected.

**Guest.** When main reports `crashed` for a guest:

1. The shell remounts the tab's content by changing the key of the tab's
   wrapper element, not of the guest. A destroyed guest's element might
   already be detached.
2. The shell allows 3 remounts in 30 s, with a delay of 250 ms, then 500 ms,
   then 1 s.
3. After the third failure in 30 s, the tab shows a "This page crashed"
   state with a Reload button. The tab stays open (HUD-015 principle 2).

**Unresponsive.** When a guest or the window is `unresponsive` for 5 s, the
strip shows the tab's status as "Not responding". On `responsive`, the status
clears. The shell does not reload an unresponsive page on its own.

### 8. Memory measurement

In Electron, main samples `app.getAppMetrics()`:

- every 5 s while a Hudson window is focused;
- every 30 s otherwise;
- every 30 s on battery.

Main maps each process to its guest through the registry and reports:

- memory for each guest tab;
- memory for the window renderer;
- the total.

The sleep policy uses this for the memory rule (section 3). A development
overlay shows the same numbers, one row for each tab. Production builds do
not show it.

On the web and in WKWebView there is no per-tab memory. Only the idle and
cap rules apply.

### 9. Closing and teardown

- Closing a tab unmounts its content. If the tab holds a guest, removing the
  element destroys the guest. Main's registry removes the guest's listeners
  on `destroyed` (section 6).
- The shell waits one task (`setTimeout(0)`) before it unmounts a closed
  tab's content. If the same `instanceId` mounts again in that task (React
  StrictMode, or an undo), the close is cancelled. T3 uses this pattern in
  `desktopTabLifetime.ts`.
- `onClose` handlers run only on close, never on sleep. `onSleep` handlers run
  only on sleep, never on close.
- When the window closes, main destroys every guest in the window's registry
  and then clears the registry.
- A terminal tab whose PTY runs in the renderer, or in a child process the
  renderer started, holds session work while the PTY runs. That tab must not
  sleep. A terminal tab may set `sleeps: true` only if its PTY lives outside
  the UI process and the tab can reattach with history when it wakes.

### 10. What this spec does not do

- No Page Lifecycle freeze or discard. None of the three apps uses it.
- No WebContentsView or BrowserView for each tab. `<webview>` in the stable
  layer is enough, and it keeps all layout in React.
- No processes that outlive the app. Work that must continue after quit is
  an activity (HUD-015 section 13).
- No automatic reload of a page that is unresponsive.
- No discard of a tab that has a sleep hold, even under memory pressure. If
  the held tabs use too much memory, the development overlay shows it.

## API summary

```ts
// hudsonkit/workspace
interface TabHandle {
  state: 'visible' | 'hidden';
  holdAwake(reason: string): () => void;
  keepAwake(reason: string): () => void;
  onSleep(handler: () => void): () => void;
  // existing: visible, holdWork, onClose, setParams, …
}

interface TabLifecycleOptions {
  warm?: number;               // default 4
  idleMs?: number;             // default 600_000
  maxHiddenMounted?: number;   // default 16
  guestMemoryBudget?: number;  // bytes; default 6% of physical memory (Electron)
  minWarm?: number;            // default 3 (Electron)
}

<TabArea lifecycle={TabLifecycleOptions} />

// @hudsonkit/electron
createHudsonWindow({ guests?: HudsonGuestOptions });
// channel: 'hudson.guests' (guest state and memory, main → shell)
```

## Delivery

1. **Content states and the sleep policy**, in `hudsonkit/workspace`. Add
   `state`, `holdAwake`, `onSleep` and the idle and cap rules. The policy is a
   pure function over the tab list, the hold set and the clock, tested without
   a DOM. Add a sleeping example to `/demo/tabs`.
2. **The guest policy in `@hudsonkit/electron`**: `guests` in
   `createHudsonWindow`, the attach and navigation policy, the registry and
   the `hudson.guests` channel. Unit tests for the policy, plus an Electron
   example that opens a guest, rejects an unknown partition, and checks that
   a guest's preload request is replaced.
3. **Crash recovery**: the window reload budget in main and the guest remount
   in the shell. The Electron example crashes a guest with
   `webContents.forcefullyCrashRenderer()` and checks the remount and the
   crashed state.
4. **Keep-awake leases and memory**: `keepAwake`, throttling in main,
   `getAppMetrics` sampling, the memory rule, and the development overlay.
5. **Soak test**, then set the final defaults in section 3.

Every step ships with vitest tests. Steps 2 to 4 also run the Electron
example.

## Acceptance

- A guest tab moved between groups, into a dock and back does not reload.
  Check this with a page that counts its own loads.
- On macOS, a guest tab that was hidden and shown 50 times still paints.
- With 30 sleepable hidden tabs, no more than 16 stay mounted. With the
  default settings, a sleepable tab outside the warm set unmounts within
  11 minutes of being hidden.
- A tab with `holdWork`, `holdAwake`, `keepAwake` or focus does not sleep.
- A sleeping tab wakes with the view state it saved in `onSleep`.
- A guest page cannot load a preload that main did not choose, and cannot
  use a partition outside the allowed set.
- A crashed guest remounts by itself. After 3 crashes in 30 s, it shows the
  crashed state, and the tab stays open.
- A crashed window renderer reloads and restores its tabs.
- Closing a guest tab leaves no listener in main's registry for that guest.
- **Soak test:** an Electron window with 40 tabs (20 guests, 10 terminals,
  10 app views) runs for 8 hours with a script that switches tabs every 30 s.
  Total memory at hour 8 is within 15% of memory at hour 1, and no guest
  listener or registry entry survives its tab.

## Open questions

1. Should `warm` count tabs in each window or across all windows? This spec
   assumes each window.
2. Should the memory rule also apply to the window renderer, by sleeping
   non-guest tabs when the renderer's heap is high? This spec says no until
   the soak test shows a need.
3. OpenScout's Electron shell will use `guests` for web previews. Linea
   already has its own guest code. Does Linea move to the shared policy in
   its migration (HUD-015 Delivery step 6), or later?
