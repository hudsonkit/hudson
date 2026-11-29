// hudsonkit/browser — a web page in a tab, with a browser's toolbar, element
// grab and agent handoff. Runs on @hudsonkit/electron's guest policy and
// `installBrowser` (HUD-016 §6); outside Electron it shows a placeholder.
export { BrowserView } from './browser/BrowserView';
export type { BrowserGrab, BrowserViewProps } from './browser/BrowserView';
export { displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress } from './browser/address';
export { describeGrab } from './browser/describe';
export type { DescribeGrabOptions } from './browser/describe';
export {
  HUDSON_BROWSER_CHANNEL,
  type HudsonBrowserCapture,
  type HudsonBrowserDriver,
  type HudsonBrowserEvent,
  type HudsonBrowserRect,
  type HudsonBrowserRequest,
  type HudsonGrabKind,
  type HudsonGrabPayload,
  type HudsonGrabResult,
} from './platform/bridgeProtocol';
