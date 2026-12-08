// hudsonkit/context: the shell's React contexts, with no UI.
//
// For packages that render inside a HudsonKit app but are not part of it,
// such as @hudsonkit/electron/browser. They need the app's platform adapter
// and the tab they sit in, and must not pull the workspace UI (and its
// optional peers: Markdown, terminal, CodeMirror) into the app's build.
//
// These are the same contexts `hudsonkit` and `hudsonkit/workspace` use:
// the build puts each in one shared chunk, so a provider from either entry
// and a hook from this one meet.
export { PlatformProvider, usePlatform } from './platform/PlatformContext';
export { WEB_ADAPTER } from './platform/defaults';
export type {
  PlatformAdapter,
  PlatformChannelBridge,
  PlatformCommandBridge,
  PlatformGuestHosting,
  PlatformHostChannel,
} from './platform/types';
export { useOptionalTabs, useTab, useTabs } from './workspace/tabs/controller';
export type { TabHandle, TabsApi } from './workspace/tabs/controller';
