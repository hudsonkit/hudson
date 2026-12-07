# Changelog

All notable changes to `hudsonkit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This changelog was backfilled from git history on 2026-07-02; entries marked “inferred” were reconstructed from version-bump commits, package diffs, and nearby merged PR history rather than from pre-existing release notes.

## [Unreleased]

### Deprecated

- `hudsonkit/browser` is deprecated and is removed in 0.7. Use
  `@hudsonkit/electron/browser` (`BrowserView`, `browserTabApp`) instead.
  Until then the two copies are kept identical, apart from imports, by a
  parity test in `@hudsonkit/electron`.

### Fixed

- `BrowserView` in an Electron window says which setup piece is missing (a
  guest policy on the window, `installBrowser` in main, or a host bridge),
  instead of showing a page that never loads.

### License

- Release project-owned source under Apache-2.0, replacing FSL-1.1-MIT. Previously published versions retain their included license.

### Added

- Add the `hudsonkit/context` subpath: `PlatformProvider`, `usePlatform`,
  `WEB_ADAPTER`, `useTab`, `useTabs` and `useOptionalTabs`, with no UI. Its
  import graph is React only, so a package that renders inside a HudsonKit
  app (such as `@hudsonkit/electron/browser`) can read the platform adapter
  and its tab without pulling in the workspace UI and its optional peers.
  The contexts are the same objects `hudsonkit` and `hudsonkit/workspace`
  use.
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
