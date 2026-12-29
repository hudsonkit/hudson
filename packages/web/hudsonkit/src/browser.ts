// Address bars and capture summaries are shared by web and native hosts.
// The guest view and its tab app live in @hudsonkit/electron/browser.
import type { HudsonGrabResult } from './platform/bridgeProtocol';

export { displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress } from './browser/address';
export { describeConsoleEntries, describeGrab } from './browser/describe';
export type { BrowserConsoleEntry, DescribeGrabOptions } from './browser/describe';
export { HUDSON_BROWSER_CHANNEL } from './platform/bridgeProtocol';
export type { HudsonBrowserDriver } from './platform/bridgeProtocol';
export type BrowserGrab = NonNullable<HudsonGrabResult>;
