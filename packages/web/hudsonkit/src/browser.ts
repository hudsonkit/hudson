// hudsonkit/browser — a web page in a tab, with a browser's toolbar, element
// grab and agent handoff. Runs on @hudsonkit/electron's guest policy and
// `installBrowser` (HUD-016 §6); outside Electron it shows a placeholder.
//
// Deprecated: the maintained copy is `@hudsonkit/electron/browser`, and this
// subpath is removed in hudsonkit 0.7. Until then, change both copies: a
// parity test in @hudsonkit/electron fails if they drift apart.
export { BrowserView } from './browser/BrowserView';
export type { BrowserGrab, BrowserSuggestion, BrowserViewProps, BrowserViewportPreset } from './browser/BrowserView';
export { displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress } from './browser/address';
export { describeConsoleEntries, describeGrab } from './browser/describe';
export type { BrowserConsoleEntry, DescribeGrabOptions } from './browser/describe';
export {
  HUDSON_BROWSER_CHANNEL,
  type HudsonBrowserCapture,
  type HudsonBrowserDriver,
  type HudsonBrowserEvent,
  type HudsonBrowserRect,
  type HudsonBrowserRequest,
  type HudsonDevToolsMode,
  type HudsonGrabKind,
  type HudsonGrabPayload,
  type HudsonGrabResult,
} from './platform/bridgeProtocol';
