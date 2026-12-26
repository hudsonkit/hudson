// @hudsonkit/electron/main — for Electron's main process.
//
// Electron is a UI, never a host (HUD-015 §13): these helpers set up windows,
// the menu and the bridge relay. Long-running work belongs in a separate host
// process that the app talks to from the bridge's providers.
export { createHudsonBridge, HudsonBridgeError } from './bridge';
export type { HudsonActivityProvider, HudsonBridge, HudsonBridgeOptions, HudsonChannelHandler } from './bridge';
export { createHudsonWindow, HUDSON_PRELOAD } from './window';
export type { HudsonWindowOptions } from './window';
export { installWorkspaceTabWindows } from './tab-windows';
export type { HudsonWorkspaceTabWindowOptions, HudsonWorkspaceTabWindows } from './tab-windows';
export {
  allGuests,
  checkGuestAttach,
  findGuest,
  guestRegistry,
  guestRegistryFor,
  hardenGuestPreferences,
  installGuests,
  isHudsonPartition,
  isWebUrl,
  onGuestAttached,
  resolveGuestLink,
  resolveGuestOptions,
  visibilityScript,
} from './guests';
export type {
  GuestAttachCheck,
  HudsonGuestAttached,
  HudsonGuestContext,
  HudsonGuestLinkAction,
  HudsonGuestOptions,
  HudsonGuestRegistry,
} from './guests';
export { capturePng, installBrowser, isBlockedCdpMethod } from './browser';
export { BROWSER_TAB_APP_ID, DEFAULT_BROWSER_PARTITION } from './browser-defaults';
export type { HudsonBrowser, HudsonBrowserOptions, HudsonDebuggerLease } from './browser';
export { HUDSON_BROWSER_RELAY_VERSION, serveBrowserRelay } from './browser-relay';
export type { HudsonBrowserRelay, HudsonBrowserRelayInfo, HudsonBrowserRelayOptions } from './browser-relay';
export { clampGrabPayload, GRAB_BUDGET, looksSecret, stripUrl } from './grab';
export { hudsonMenuTemplate, installHudsonMenu, TAB_MENU_COMMANDS, TAB_PANEL_MENU_COMMANDS, TAB_SHELL_MENU_COMMANDS } from './menu';
export type { HudsonMenuCommand, HudsonMenuOptions } from './menu';
export { quitWhenWindowsClose } from './lifecycle';
