// ---------------------------------------------------------------------------
// The Hudson host bridge wire protocol (HUD-015 §9, §13), version 1.
//
// Shared by every native host. The Swift side lives in
// HudsonUIWeb/HudWebBridge.swift and the Electron side in @hudsonkit/electron;
// both must match this file. hostBridge.ts is the page end for any transport.
//
// WKWebView:
//   Page → host: `window.webkit.messageHandlers[handler].postMessage(request)`.
//     The host replies through WKScriptMessageHandlerWithReply.
//   Host → page: the host evaluates `window[global].receive(event)`.
//     A user script installs a buffer at document start, so events that
//     arrive before the app mounts wait until the adapter connects.
// Electron:
//   The preload exposes `window[global]` = { request(req), subscribe(fn) }
//   over ipcRenderer (see ElectronBridgeGlobal), and buffers events the same
//   way until the page subscribes.
// ---------------------------------------------------------------------------
import type { ActivityRef, ActivitySnapshot } from '../types/activity';

export const HUDSON_BRIDGE_VERSION = 1;
/** Default WKScriptMessageHandler name. */
export const HUDSON_BRIDGE_HANDLER = 'hudsonBridge';
/** Default window global the host evaluates into. */
export const HUDSON_BRIDGE_GLOBAL = '__hudsonBridge';
/** Events the document-start buffer keeps before the adapter connects. */
export const HUDSON_BRIDGE_BUFFER_LIMIT = 100;
/** Window global an Electron preload exposes through contextBridge. */
export const HUDSON_ELECTRON_GLOBAL = '__hudsonHost';
/** ipcRenderer.invoke channel for page → host requests. */
export const HUDSON_ELECTRON_REQUEST = 'hudson:bridge:request';
/** webContents.send channel for host → page events. */
export const HUDSON_ELECTRON_EVENT = 'hudson:bridge:event';

// --- web guests (HUD-016 §6) --------------------------------------------------

/** The app channel for web guests: the shell binds guests to tabs, main reports their state. */
export const HUDSON_GUESTS_CHANNEL = 'hudson.guests';

/** One guest as main sees it. `guestId` is the guest's `webContents.id`. */
export interface HudsonGuestState {
  guestId: number;
  /** The tab that holds the guest, once the shell binds it. */
  instanceId: string | null;
  appId: string | null;
  url: string;
  partition: string;
  loading: boolean;
  audible: boolean;
  devtools: boolean;
  crashed: boolean;
  unresponsive: boolean;
  /** A debugger is attached (an agent drives the page over CDP). */
  debugger: boolean;
  /** Whether the guest's tab is shown. Main sends it to the page as `document.visibilityState`. */
  visible: boolean;
  /** Reasons that hold background throttling off (HUD-016 §6, Orca's publication throttle). Empty: throttled when hidden. */
  holds: string[];
}

/** Shell → main, as `channel.request` bodies on HUDSON_GUESTS_CHANNEL. */
export type HudsonGuestsRequest =
  | { op: 'bind'; guestId: number; instanceId: string; appId?: string }
  | { op: 'list' }
  /** The guest's tab was shown or hidden. */
  | { op: 'visibility'; guestId: number; visible: boolean }
  /** Hold throttling off for `reason` (a capture, a recording). Answers a hold id for `release`. */
  | { op: 'hold'; guestId: number; reason: string }
  | { op: 'release'; holdId: string };

/** Main → shell, as `channel` events on HUDSON_GUESTS_CHANNEL. */
export type HudsonGuestsEvent =
  | { type: 'state'; guest: HudsonGuestState }
  | { type: 'closed'; guestId: number; instanceId: string | null }
  | { type: 'rejected'; reason: 'partition' | 'url'; src: string; partition: string };

// --- browser guests -------------------------------------------------------------

/**
 * The app channel for browser guests: captures, element grab, and who is
 * driving the page. A browser guest is a web guest in one of the partitions
 * the app passes to `installBrowser` (@hudsonkit/electron).
 */
export const HUDSON_BROWSER_CHANNEL = 'hudson.browser';

export interface HudsonBrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A single element picked by the person in a browser, without a screenshot or DOM dump. */
export interface HudsonElementPick {
  page: { url: string };
  target: {
    tagName: string;
    selector: string;
    role: string | null;
    accessibleName: string | null;
    /** In the page's viewport, CSS pixels. */
    rect: HudsonBrowserRect;
  };
}

/** A PNG of a guest, or part of it, in CSS pixels of the page's viewport. */
export interface HudsonBrowserCapture {
  dataUrl: string;
  width: number;
  height: number;
  bytes: number;
}

/**
 * What a pick returns (Orca's grab payload, trimmed). Main clamps every field
 * and strips query strings and secret-looking values: the page is untrusted.
 */
export interface HudsonGrabPayload {
  page: { url: string; title: string; viewport: { width: number; height: number } };
  target: {
    tagName: string;
    selector: string;
    /** `main > div.card:nth-of-type(2) > button` */
    path: string;
    textSnippet: string;
    htmlSnippet: string;
    attributes: Record<string, string>;
    role: string | null;
    accessibleName: string | null;
    /** In the page's viewport, CSS pixels. */
    rect: HudsonBrowserRect;
    /** React component names, innermost first, when the page is a React dev build. */
    components: string[];
    /** `src/components/Card.tsx:42`, when the dev build records it. */
    sourceFile: string | null;
  };
  ancestors: string[];
  nearbyText: string[];
  /** The picked element (or region), when asked for. */
  capture: HudsonBrowserCapture | null;
}

/** What the person picked: an element, a dragged region, or the visible page. */
export type HudsonGrabKind = 'element' | 'region' | 'page';

/** Who holds the page's debugger. */
export interface HudsonBrowserDriver {
  /** A name the agent gave when it attached (`scout-mcp`, `claude`…). */
  name: string;
  since: number;
}

/** How DevTools opens for a browser guest. */
export type HudsonDevToolsMode = 'right' | 'bottom' | 'undocked' | 'detach';

/** Shell → main, as `channel.request` bodies on HUDSON_BROWSER_CHANNEL. */
export type HudsonBrowserRequest =
  | { op: 'capture'; guestId: number; rect?: HudsonBrowserRect }
  /** Answers with a HudsonElementPick, or null on cancellation. */
  | { op: 'element.pick'; guestId: number }
  /** Start picking in the page. Answers when the person picks or cancels. */
  | { op: 'grab'; guestId: number; kind?: HudsonGrabKind; capture?: boolean }
  /** Cancel the guest's active element pick or grab. */
  | { op: 'grab.cancel'; guestId: number }
  /** Take the page back from the agent that drives it. */
  | { op: 'takeover'; guestId: number }
  | { op: 'drivers' }
  /** Open, close, or toggle DevTools for a browser guest. */
  | { op: 'devtools.toggle'; guestId: number; mode?: HudsonDevToolsMode }
  | { op: 'devtools.open'; guestId: number; mode?: HudsonDevToolsMode }
  | { op: 'devtools.close'; guestId: number }
  /** Open, close, or toggle a floating Picture-in-Picture preview for a browser guest. */
  | { op: 'pip.toggle'; guestId: number }
  | { op: 'pip.open'; guestId: number; note?: string }
  | { op: 'pip.close'; guestId?: number }
  /** Open a web URL in the host's default system browser. */
  | { op: 'openExternal'; url: string };

/** The answer to `grab`. `null` when the person cancelled. */
export type HudsonGrabResult = { kind: HudsonGrabKind; payload: HudsonGrabPayload } | null;

/** Main → shell, as `channel` events on HUDSON_BROWSER_CHANNEL. */
export type HudsonBrowserEvent =
  | { type: 'driver'; guestId: number; driver: HudsonBrowserDriver | null }
  | { type: 'pip'; guestId: number; open: boolean };

/**
 * Page → host requests. Each gets one reply.
 *
 * `channel.*` carries an app's own messages under a name the app picks
 * (Scout's settings, chat, glass…), so an app needs one bridge rather than a
 * message handler per feature. `channel.request` expects an answer;
 * `channel.post` is fire-and-forget and its reply is ignored. A host that
 * doesn't serve the channel rejects the request.
 */
export type HudsonBridgeRequest =
  | { op: 'hello'; version: number }
  | { op: 'activities.list' }
  | { op: 'activities.send'; ref: ActivityRef; command: string; args?: unknown }
  | { op: 'channel.request'; channel: string; body?: unknown }
  | { op: 'channel.post'; channel: string; body?: unknown };

/** The host's answer to `hello`. */
export interface HudsonBridgeHello {
  version: number;
  /** Which bridges the host serves: 'commands', 'activities', 'channels'. */
  capabilities: string[];
  /** App channels the host serves. Empty when it serves none. */
  channels: string[];
}

/** Host → page events. */
export type HudsonBridgeEvent =
  | { type: 'command'; command: string; args?: unknown }
  | { type: 'activity'; snapshot: ActivitySnapshot }
  | { type: 'channel'; channel: string; body?: unknown };

/** What the host evaluates into. The buffer and the live adapter share it. */
export interface HudsonBridgeGlobal {
  receive(event: unknown): void;
  /** Events received before the adapter connected, with when they arrived (ms). */
  queue?: Array<{ event: unknown; at: number }>;
}

/**
 * What an Electron preload exposes as `window[HUDSON_ELECTRON_GLOBAL]`.
 * `subscribe` replays events that arrived before the page subscribed, each
 * with when it arrived (ms).
 */
export interface ElectronBridgeGlobal {
  version: number;
  request(message: HudsonBridgeRequest): Promise<unknown>;
  subscribe(listener: (event: unknown, at: number) => void): () => void;
}

/**
 * The user script a host installs at document start. Kept here so the Swift
 * side can embed it verbatim (and a test can check the two stay in step).
 */
export function hudsonBridgeBootstrapScript(global = HUDSON_BRIDGE_GLOBAL, limit = HUDSON_BRIDGE_BUFFER_LIMIT): string {
  const key = JSON.stringify(global);
  return `(function(){var w=window,k=${key};if(w[k])return;var q=[];w[k]={queue:q,receive:function(e){q.push({event:e,at:Date.now()});if(q.length>${limit})q.shift();}};})();`;
}

export function isBridgeEvent(value: unknown): value is HudsonBridgeEvent {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.type === 'command') return typeof v.command === 'string';
  if (v.type === 'activity') return isActivitySnapshot(v.snapshot);
  if (v.type === 'channel') return typeof v.channel === 'string' && v.channel.length > 0;
  return false;
}

export function isActivitySnapshot(value: unknown): value is ActivitySnapshot {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const ref = v.ref as Record<string, unknown> | undefined;
  return (
    !!ref &&
    typeof ref.kind === 'string' &&
    typeof ref.id === 'string' &&
    typeof v.state === 'string' &&
    (v.lifetime === 'ui' || v.lifetime === 'host') &&
    Array.isArray(v.controls)
  );
}

export {
  DEFAULT_WORKSPACE_SHORTCUTS,
  WORKSPACE_SHORTCUTS_CHANNEL,
  isWorkspaceShortcuts,
  type WorkspaceShortcuts,
} from './workspaceShortcuts';

export { PANEL_COMMANDS, WORKSPACE_PANEL_COMMANDS_CHANNEL } from '../workspace/tabs/panels';
export { WORKSPACE_TAB_WINDOWS_CHANNEL } from '../types/tabWindows';
export type {
  TabWindowEvent, TabWindowIdentity, TabWindowMoveResult, TabWindowPoint,
  TabWindowRequest, TabWindowTarget, TabWindowTransfer,
} from '../types/tabWindows';
