# Changelog

All notable changes to `@hudsonkit/electron` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

The first published version. Until now the package was `private`, and apps
used it from a Hudson checkout.

### Entries

- `./main`: window, app menu, bridge relay, web guests, browser tabs
  (`installBrowser`), the CDP relay (`serveBrowserRelay`) and grab checks.
- `./preload`: `exposeHudsonBridge()` for apps with their own preload.
- `./preload.cjs`: the ready-made sandboxed preload.

### Added

- `./browser`: the page side of browser tabs. `<BrowserView>`, the address
  helpers (`normalizeAddress`, `displayAddress`, `isLocalUrl`,
  `DUCKDUCKGO_SEARCH`) and the chat-text helpers (`describeGrab`,
  `describeConsoleEntries`), moved from `hudsonkit/browser`. React and
  `hudsonkit` stay external. `react` is an optional peer dependency, needed
  only by this entry.

### Changed

- `hudsonkit` is now a peer dependency (`>=0.6.0 <0.8.0`), not a regular
  dependency. The page and the Electron entries must share the app's single
  copy of `hudsonkit`, or `PlatformContext` and the tab contexts split. Install
  `hudsonkit` next to this package.
