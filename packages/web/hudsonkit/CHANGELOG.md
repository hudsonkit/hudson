# Changelog

All notable changes to `hudsonkit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This changelog was backfilled from git history on 2026-07-02; entries marked “inferred” were reconstructed from version-bump commits, package diffs, and nearby merged PR history rather than from pre-existing release notes.

## [Unreleased]

## [0.7.1] - 2026-12-29

### Desktop workspaces

- Move a tab within a strip, into a split or to a dock while keeping its
  component mounted. The tab search and command palette also accept keyboard
  moves. Closing a tab selects its right neighbor first. Moving it away
  selects the left neighbor first.
- Restore the layout and keyboard focus together. Save panel sizes, theme
  and custom shortcuts. Use the same commands from a menu or the palette.
- Opt into window transfers with a compatible Electron host. Apps provide
  serializable state and reconnect to their own live sessions. See
  [the transfer contract](https://github.com/hudsonkit/hudson/tree/main/packages/web/hudsonkit#moving-tabs-between-windows).
- Keep managed terminals connected across view changes. The new bridge
  types also describe a single picked browser element.
- The Electron adapter builds from the [Hudson source tree](https://github.com/hudsonkit/hudson/tree/main/packages/web/electron).
  The npm release includes the web SDK.

### Added

- `hudsonkit/browser` returns as a small set of address and capture helpers
  for apps that supply their own browser surface. It works in plain web
  builds. `BrowserView` and `browserTabApp` remain in
  `@hudsonkit/electron/browser`.
- `hudsonkit/terminal` exports Hudson's seven terminal themes
  (`HUD_TERMINAL_THEMES`, `terminalThemeById`, `xtermThemeFor`), with the
  same ids and colors as `HudTerminalThemes` in HudsonKit. A test fails when
  the web colors drift from the Swift ones.
- `TerminalRelay` takes `themeId`. A known id sets the colors and overrides
  `colorScheme`; no id or an unknown one keeps the current palettes. Nothing
  changes for callers that omit it.

## [0.7.0] - 2026-12-07

### Removed

- **Breaking:** remove the `hudsonkit/browser` subpath (added in 0.6.0). The
  browser view moved to `@hudsonkit/electron/browser`, available from
  the Hudson source tree. The 0.6.0 subpath broke pure web builds:
  it reached the Electron `<webview>` path from a package that web apps also
  install.

  To migrate:

  1. Install `@hudsonkit/electron` next to `hudsonkit` (`hudsonkit` is its
     peer, `>=0.7.0 <0.8.0`).
  2. In main, call `installBrowser({ bridge })` and pass `guests: {}` to
     `createHudsonWindow`.
  3. In the page, add `browserTabApp()` from `@hudsonkit/electron/browser` to
     your `TabArea`'s `apps`, or import `BrowserView` from there for a custom
     placement. The address and chat-text helpers (`normalizeAddress`,
     `displayAddress`, `isLocalUrl`, `DUCKDUCKGO_SEARCH`, `describeGrab`,
     `describeConsoleEntries`) moved with it, under the same names.
  4. Keep `@hudsonkit/electron/browser` out of web builds: import it only on
     the Electron path.

  To keep tabs saved by your own browser tab app, pass its id and partition:
  `browserTabApp({ id: 'my-browser', partition: 'persist:hudson-my-browser' })`.
  The `hudson.browser` channel types stay in `hudsonkit/bridge-protocol`.

### Added

- Add the `hudsonkit/context` subpath: `PlatformProvider`, `usePlatform`,
  `WEB_ADAPTER`, `useTab`, `useTabs` and `useOptionalTabs`, with no UI. Its
  import graph is React only, so a package that renders inside a HudsonKit
  app (such as `@hudsonkit/electron/browser`) can read the platform adapter
  and its tab without pulling in the workspace UI and its optional peers.
  The contexts are the same objects `hudsonkit` and `hudsonkit/workspace`
  use.

## [0.6.0] - 2026-12-07

### Added

- Add the `hudsonkit/browser` subpath (#303). `<BrowserView url partition>`
  shows a web page in a tab, with an address bar (port shorthand, omnibox
  suggestions), back, forward, reload and stop, a DevTools toggle, a console
  error popover, find in page, viewport presets, zoom, crash recovery, an
  agent-driver banner with takeover, and element, region and page grab.
  It needs an Electron renderer whose main process runs `installBrowser` from
  `@hudsonkit/electron`; anywhere else it renders a placeholder. The subpath
  also exports `normalizeAddress`, `displayAddress`, `isLocalUrl`,
  `DUCKDUCKGO_SEARCH`, `describeGrab` and `describeConsoleEntries`.
  Removed in 0.7.0; see above.
- Add the `hudson.browser` app channel to `hudsonkit/bridge-protocol`:
  `HUDSON_BROWSER_CHANNEL` and the `HudsonBrowserRequest`,
  `HudsonBrowserEvent`, `HudsonGrabPayload`, `HudsonGrabResult`,
  `HudsonGrabKind`, `HudsonBrowserDriver`, `HudsonBrowserCapture`,
  `HudsonBrowserRect` and `HudsonDevToolsMode` types.
- Add `visibility`, `hold` and `release` requests to the `hudson.guests`
  channel, and `debugger`, `visible` and `holds` fields to `HudsonGuestState`.

### Fixed

- Tabs opened before a `TabArea` store finishes loading now open on top of the
  restored tabs instead of being replaced by them. Seed tabs are skipped when
  an early open exists.

### Notes

- A pure web build should not import `hudsonkit/browser`. Import it only on
  the Electron path, for example with a dynamic import behind a host check.

## 0.3.4 to 0.6.0 (not yet sorted by version)

These changes shipped in versions 0.3.4 to 0.6.0, which have no entries of
their own yet. Each should move to the version that shipped it.

### License

- Release project-owned source under Apache-2.0, replacing FSL-1.1-MIT. Previously published versions retain their included license.

### Added

- Add the framework-free `hudsonkit/agent-composer` and
  `hudsonkit/agent-composer/styles` subpaths, with controlled composer and
  runtime-picker APIs for attachments, context actions, send/queue/steer/stop,
  host-owned icon-only dictation beside the primary send action, IME-safe shortcuts,
  custom models, and runtime selection.
- Add the framework-free `hudsonkit/agent-workspace` slot shell for hybrid
  navigation, conversation/composer, editor, and results surfaces, including
  accessible host-owned tool tabs and optional split panes.
- Add an optional peer-panel mode to `hudsonkit/agent-workspace`. Hosts can keep
  arbitrary DOM content mounted while users show, focus, reorder, resize, and
  arrange panels as a single surface, columns, rows, or a grid. The layout state
  is JSON-serializable for host persistence.

- Add the `hudsonkit/nav` subpath with a data-driven `HudSideNav`, provider-
  backed composable primitives, icon/off-canvas collapse modes, persistence,
  breadcrumbs, roving focus, and responsive snap-collapse behavior.
- Add `HudSideNavLayout` for full-height anchored navigation with an inset top
  row, plus `HudSideRail` for a separate real-width compact context rail whose
  expanded subtree remains mounted.
- Add shared pointer-capture and keyboard rail resizing with drag-through
  collapse, compact-state revival, remembered widths, plain-click protection,
  Escape cancellation, and double-click reset.
- Add opt-in anchored navigation to `WorkspaceShell`; Hudson's `/app` route now
  uses workspace apps as primary destinations and the focused app's left panel
  as independent contextual navigation.
- Ship TypeScript declarations for the `./styles` and `./styles/tokens.css`
  export subpaths (clears TS2882 under strict tsc for side-effect CSS imports).
- Themeable `--hud-nav-live` token on `HudSideNav` live signal (dot, count
  badge, left spine). Defaults to accent; consumers retint without `!important`
  on generated utilities.
- Opt-in `hudsonkit/behaviors` subpath: Base UI wrappers `HudTooltip` (+
  Provider), `HudMenu`, `HudPopover`, `HudSelectBase` (popup select alongside
  native `HudSelect`). Shared `menuChrome` (`OVERLAY_*`) is the single
  register for ContextMenu + behaviors — edges on the chrome/border ladder,
  accent only for highlight/selected.
- Pack gate for sealed artifacts: `assert-dist` (pre-pack: dist must contain
  `styles.css` + tokens + type decls) and `verify-pack` (post-pack: tarball
  listing must include those paths). `bun run pack` runs both.
- Add `HudWindowFrame` to `hudsonkit/nav` for macOS windows with an overlay
  title bar. When the nav folds to the icon rail, a title bar appears with
  room for the traffic lights and a `brand` slot, and the page becomes an
  inset sheet with a curved corner. It uses the rail's transition curve and
  takes its colors and motion from `--hud-window-frame-*` template tokens.
- `HudRailResizeHandle`: `lineVisibility` (`always` / `hover` / `never`) and a
  `[data-hud-rail-resize-line]` hook for the hairline. The handle no longer
  adds `relative` when the caller positions it. A click that doesn't drag now
  focuses the handle.
- `HudSideNav`: `collapsedHeader={false}` / `collapsedFooter={false}` are now
  documented and typed as "none while collapsed".

### Changed

- Make peer-panel drag placement explicit with a compact labeled pointer proxy,
  a dim accent fill on the prospective destination panel, and a stable
  `data-dragging-panel` bridge signal for native overlays. The component-local
  pointer gesture avoids exporting internal layout drags to native drop systems.
- Replaced Lucide with Hudson's shared Iconoir adapter and added the
  `hudsonkit/icons` export.
- Preserve CSS pipeline outputs across JavaScript-only tsup cleans, and recover
  missing styles with the cheaper CSS build during source-package preparation.
- Clear `useSnapCollapseAt`'s pending programmatic-width guard after a bounded
  180ms timeout when host clamping prevents the requested width from settling.
- Replace compact side-nav browser titles with Hudson Base UI tooltips using a
  configurable `500ms` settled-hover delay.
- Allow `HudSideNav` header and footer chrome to provide explicit compact
  presentations instead of clipping expanded labels into the icon rail.
- Animate discrete primary/context rail expansion while keeping pointer resizing
  transition-free; keep both presentations mounted and use asymmetric content
  fades with fixed inner widths to prevent clipped-label reflow.
- Use one `HUD_SIDE_NAV_HEADER_HEIGHT` register for the primary brand, app top
  row, contextual header, and resize seam, including custom top-row heights.
- Remove the compact selected-item edge strip in favor of one uninterrupted
  rounded selection surface.
- Align anchored logo, title, and contextual header bands at `48px`, and use
  one directional-caret language for primary and contextual collapse controls.

## [0.3.3] - 2026-07-01

### Changed

- Bumped `hudsonkit` package version to `0.3.3` (commit `aa98116`).

## [0.3.2] - 2026-07-01

### Added

- Added the `hudsonkit/terminal` subpath and terminal relay client surface, including relay hook/component tests (commit `cbc4e7c`).

### Fixed

- Fixed published-package subpath exports for `hudsonkit` and `@hudsonkit/ai` (commit `053a220`).

## [0.3.1] - 2026-06-21 (inferred)

### Added

- Shipped the HudsonKit XCFramework distribution metadata/version handoff (commit `5ec441f`).

### Notes

- No committed `packages/web/hudsonkit/package.json` state with version `0.3.1` was found in this repository history. The package version moved from `0.3.0` history to `0.3.2`; this section is retained as an inferred backfill because release activity between `0.3.0` and `0.3.2` appears in git history.

## [0.3.0] - 2026-05-20

### Added

- Published the post-runaway-fixes `0.3.0` release marker (commit `54dc8cd`).
- Added `createEmbedApp` and the minimal explicit-placement `WorkspaceShell` API for passive embeds (inferred from commit `91ff99d`).
- Added the `prepare` hook that builds `dist/` for file/git installs (inferred from commit `ed863d3`).
- Added `hudsonkit preflight` to fail fast on dangerous consumer configuration and watcher hazards (inferred from commit `247fc06`).
- Added `hudsonkit status` and `hudsonkit panic` commands for identifying and safely terminating escaped Hudson-related dev processes (inferred from commit `c92db70`).

### Changed

- Sealed the npm package contents to built artifacts (`dist/` and `bin/`) instead of publishing source (inferred from commit `fe5d4da`).

### Fixed

- Backfilled as the “post-runaway-fixes” release; the release notes above focus on the package-safety and consumer-preflight work visible in the preceding git history.
