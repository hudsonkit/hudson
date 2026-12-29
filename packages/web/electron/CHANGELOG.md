# Changelog

All notable changes to `@hudsonkit/electron` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.1] - 2026-12-29

- Build from source alongside HudsonKit 0.7.1 for the new workspace channels.
- Move tabs across windows and recover detached windows after a restart.
- Route workspace commands and shortcuts through the native menu.
- Pick an element in a browser tab and control floating preview windows.
- Share address and capture helpers with `hudsonkit/browser`. The adapter
  continues to export them for existing desktop apps.

## [0.1.0] - 2026-12-07

The first source version paired with `hudsonkit` 0.7.0.

### Entries

- `./main`: window, app menu, bridge relay, web guests, browser tabs
  (`installBrowser`), the CDP relay (`serveBrowserRelay`) and grab checks.
- `./preload`: `exposeHudsonBridge()` for apps with their own preload.
- `./preload.cjs`: the ready-made sandboxed preload.

### Added

- `./browser`: the page side of browser tabs, moved from `hudsonkit/browser`
  (removed in `hudsonkit` 0.7.0).
  - `browserTabApp(options?)`: a ready-made tab app for a `TabArea`'s `apps`.
    Its params are `{ url }`, it sleeps and restores from them, and it takes
    `partition`, `suggestions`, `onGrab`, `onSendConsole`, `onVisit`,
    `actions`, overlays and a `useOptions` hook for values that change at
    run time.
  - `<BrowserView>` for custom placement, the address helpers
    (`normalizeAddress`, `displayAddress`, `isLocalUrl`, `DUCKDUCKGO_SEARCH`)
    and the chat-text helpers (`describeGrab`, `describeConsoleEntries`).
  - React and `hudsonkit` stay external. The view reads the platform adapter
    and its tab through `hudsonkit/context`, so it pulls in none of the
    workspace UI or hudsonkit's optional peers. `react` is an optional peer,
    needed only by this entry.
- `BROWSER_TAB_APP_ID` (`hudson.browser`) and `DEFAULT_BROWSER_PARTITION`
  (`persist:hudson-browser`), from `./main` and `./browser`.
- `bun run check:consumer`: packs this package and hudsonkit and builds
  throwaway apps outside the monorepo.

### Changed

- `installBrowser`'s `partitions` and `appId` are optional. They default to
  `persist:hudson-browser` and `hudson.browser`, which match
  `browserTabApp()`, so `installBrowser({ bridge })` is enough.
- A browser tab that can't load in its window says why, instead of showing a
  page that never loads. The reason is one of: the window has no guest policy
  (`createHudsonWindow` without `guests`), main doesn't run `installBrowser`,
  or the page has no host bridge. Each reason is logged once with
  `console.error`.
- `hudsonkit` is now a peer dependency (`>=0.7.0 <0.8.0`), not a regular
  dependency. 0.7.0 is the first version with `hudsonkit/context`. The page
  and the Electron entries must share the app's single copy of `hudsonkit`,
  or `PlatformContext` and the tab contexts split. Install `hudsonkit` next to
  this package.
