// browserTabApp: a ready-made tab app that shows one web page per tab.
//
// An Electron app adds it to a TabArea's `apps`. It is an ordinary HudsonApp:
// it restores, sleeps and wakes from its `{ url }` params like any other tab,
// and nothing in core knows it exists. Apps that want another placement (a
// side pane, a split) render <BrowserView> themselves.
import type { ReactNode } from 'react';
import type { HudsonApp } from 'hudsonkit';
import { useTab } from 'hudsonkit/context';
import { BROWSER_TAB_APP_ID, DEFAULT_BROWSER_PARTITION } from '../browser-defaults';
import { displayAddress } from 'hudsonkit/browser';
import { BrowserView, type BrowserViewProps } from './BrowserView';

/** What a browser tab passes through to its BrowserView. */
export type BrowserTabViewOptions = Pick<
  BrowserViewProps,
  | 'search'
  | 'suggestions'
  | 'onNavigate'
  | 'onVisit'
  | 'onElementPick'
  | 'onGrab'
  | 'onSendConsole'
  | 'actions'
  | 'toolbar'
  | 'driverPlacement'
  | 'renderDriver'
  | 'onDriverChange'
> & {
  /** Overlays above the page, such as an app's grab card. */
  children?: ReactNode;
};

export interface BrowserTabOptions extends BrowserTabViewOptions {
  /** App id. Default `hudson.browser`, the id `installBrowser` opens pages in by default. */
  id?: string;
  /** Default "Browser". */
  name?: string;
  /** Must be a partition `installBrowser` accepts. Default `persist:hudson-browser`. */
  partition?: string;
  /** Strip glyph when the page has no favicon. */
  glyph?: string;
  /**
   * A hook, called in each browser tab, for options that change while the
   * app runs: history suggestions, handlers that read app state. Its values
   * win over the static ones.
   */
  useOptions?: () => BrowserTabViewOptions;
}

/** A browser tab's params. */
export interface BrowserTabParams {
  url: string;
}

/** The tab's URL, or null when the params don't hold an http(s) URL. */
export function readBrowserTabParams(params: unknown): BrowserTabParams | null {
  const url = (params as { url?: unknown } | null | undefined)?.url;
  // Saved destinations must already be absolute. Avoid URL's repairs of
  // missing hosts, backslashes and embedded whitespace on automatic reload.
  if (typeof url !== 'string' || !/^https?:\/\/[^/?#]/i.test(url) || /[\\\s]/.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.hostname && !parsed.username && !parsed.password ? { url } : null;
  } catch {
    return null;
  }
}

const PassThrough: HudsonApp['Provider'] = ({ children }) => <>{children}</>;
const noCommands = () => [];
const quietStatus = () => ({ label: '', color: 'neutral' as const });
const noOptions = (): BrowserTabViewOptions => ({});

/** A tab app for web pages. Open one with `tabs.open({ appId, params: { url } })`. */
export function browserTabApp(options: BrowserTabOptions = {}): HudsonApp {
  const { id = BROWSER_TAB_APP_ID, name = 'Browser', partition = DEFAULT_BROWSER_PARTITION, glyph = '◎', useOptions = noOptions, ...fixed } = options;

  function BrowserTab() {
    const tab = useTab();
    const live = useOptions();
    const view = { ...fixed, ...live };
    const params = readBrowserTabParams(tab.params);
    if (!params) {
      return <div style={{ padding: 16, fontSize: 12, opacity: 0.7 }}>{"This tab doesn't point at a web page."}</div>;
    }
    return (
      <BrowserView
        {...view}
        url={params.url}
        partition={partition}
        appId={id}
        onNavigate={(url) => {
          tab.setParams({ url });
          tab.setTitle(displayAddress(url));
          view.onNavigate?.(url);
        }}
        onTitle={(title) => tab.setTitle(title.trim() || displayAddress(params.url))}
        onFavicon={tab.setIcon}
      />
    );
  }

  return {
    id,
    name,
    mode: 'panel',
    Provider: PassThrough,
    slots: { Content: BrowserTab },
    hooks: { useCommands: noCommands, useStatus: quietStatus },
    tab: {
      glyph,
      paramsVersion: 1,
      migrateParams: (params) => readBrowserTabParams(params),
      // A hidden page can unmount and reload from its URL when shown again.
      // One an agent drives stays awake: BrowserView holds it.
      sleeps: true,
    },
  };
}
