// @hudsonkit/electron/browser: the page side of browser tabs.
//
// `<BrowserView>` shows a web page in a <webview> guest, with a browser's
// toolbar, element grab and agent handoff. It needs an Electron renderer
// whose main process runs `installBrowser` from `@hudsonkit/electron/main`;
// anywhere else it renders a placeholder. `browserTabApp()` wraps it as a
// ready-made tab app for a TabArea's `apps`. A web-only app never imports this
// entry. The channel types it speaks live in `hudsonkit/bridge-protocol`.
export { BROWSER_TAB_APP_ID, DEFAULT_BROWSER_PARTITION } from '../browser-defaults';
export { browserTabApp, readBrowserTabParams } from './tab-app';
export type { BrowserTabOptions, BrowserTabParams, BrowserTabViewOptions } from './tab-app';
export { BrowserView } from './BrowserView';
export type { HudsonElementPick } from 'hudsonkit/bridge-protocol';
export type {
  BrowserDriverControls,
  BrowserDriverPlacement,
  BrowserGrab,
  BrowserSuggestion,
  BrowserViewProps,
  BrowserViewportPreset,
} from './BrowserView';
export { displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress } from './address';
export { describeConsoleEntries, describeGrab } from './describe';
export type { BrowserConsoleEntry, DescribeGrabOptions } from './describe';
