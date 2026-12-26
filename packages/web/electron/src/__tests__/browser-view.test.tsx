// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatformProvider, WEB_ADAPTER, type PlatformAdapter, type PlatformChannelBridge } from 'hudsonkit/context';
import { TabArea } from 'hudsonkit/workspace';
import { BrowserView, describeConsoleEntries, describeGrab, displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress, browserTabApp, readBrowserTabParams } from '../renderer';
import type { HudsonGrabPayload } from 'hudsonkit/bridge-protocol';

// ---------------------------------------------------------------------------
// @hudsonkit/electron/browser: the address bar's rules, a grab as chat text,
// and the placeholder outside Electron. The guest itself runs in Electron
// only; its main-process half is tested in browser.test.ts.
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__hudsonHost;
});

/** Make `<webview>` look like Electron's, as it does in a window with a guest policy. */
function withWebviewTag() {
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const el = create(tag, options);
    if (tag === 'webview') Object.assign(el, { getWebContentsId: () => 7, canGoBack: () => false, canGoForward: () => false, loadURL: async () => {} });
    return el;
  }) as typeof document.createElement);
}

/** A host bridge that serves the named channels; `hudson.guests` answers `list` unless `guestsError` is set. */
function hostChannels(served: string[], guestsError?: string): PlatformChannelBridge {
  return {
    has: async (name) => served.includes(name),
    channel: (name) => ({
      name,
      request: async (body?: unknown) => {
        const op = (body as { op?: string } | undefined)?.op;
        if (name === 'hudson.guests' && guestsError) throw new Error(guestsError);
        return op === 'drivers' || op === 'list' ? [] : null;
      },
      post: () => {},
      subscribe: () => () => {},
    }),
  };
}

function renderWith(adapter: PlatformAdapter, ui: React.ReactElement) {
  return render(<PlatformProvider adapter={adapter}>{ui}</PlatformProvider>);
}

describe('address bar', () => {
  it('sends ports and local hosts to http on this machine', () => {
    expect(normalizeAddress('5173')).toBe('http://localhost:5173/');
    expect(normalizeAddress(':3000/settings')).toBe('http://localhost:3000/settings');
    expect(normalizeAddress('localhost:8080')).toBe('http://localhost:8080/');
    expect(normalizeAddress('127.0.0.1:43120/work')).toBe('http://127.0.0.1:43120/work');
    expect(normalizeAddress('app.localhost')).toBe('http://app.localhost/');
    expect(normalizeAddress('scout.test:4000')).toBe('http://scout.test:4000/');
    expect(normalizeAddress('devbox:9000')).toBe('http://devbox:9000/');
  });

  it('gives a bare host https and keeps explicit web URLs', () => {
    expect(normalizeAddress('example.com')).toBe('https://example.com/');
    expect(normalizeAddress('docs.example.com/guide?x=1')).toBe('https://docs.example.com/guide?x=1');
    expect(normalizeAddress('http://example.com')).toBe('http://example.com/');
  });

  it('never loads other schemes, and searches free text only when asked', () => {
    expect(normalizeAddress('file:///etc/hosts')).toBeNull();
    expect(normalizeAddress('javascript:alert(1)')).toBeNull();
    expect(normalizeAddress('javascript:alert(1)', DUCKDUCKGO_SEARCH)).toBe('https://duckduckgo.com/?q=javascript%3Aalert(1)');
    expect(normalizeAddress('how do tabs sleep')).toBeNull();
    expect(normalizeAddress('how do tabs sleep', DUCKDUCKGO_SEARCH)).toBe('https://duckduckgo.com/?q=how%20do%20tabs%20sleep');
    expect(normalizeAddress('   ')).toBeNull();
  });

  it('shows addresses without https:// or a bare trailing slash', () => {
    expect(displayAddress('https://example.com/')).toBe('example.com');
    expect(displayAddress('https://example.com/a?b#c')).toBe('example.com/a?b#c');
    expect(displayAddress('http://localhost:5173/')).toBe('http://localhost:5173');
    expect(displayAddress('about:blank')).toBe('about:blank');
  });

  it('knows a page on this machine', () => {
    expect(isLocalUrl('http://localhost:5173/x')).toBe(true);
    expect(isLocalUrl('http://app.localhost/')).toBe(true);
    expect(isLocalUrl('http://[::1]:3000/')).toBe(true);
    expect(isLocalUrl('https://localhost.example.com/')).toBe(false);
  });
});

const payload: HudsonGrabPayload = {
  page: { url: 'http://localhost:5173/settings', title: 'Settings', viewport: { width: 1200, height: 800 } },
  target: {
    tagName: 'button',
    selector: '#save',
    path: 'main > form > button#save',
    textSnippet: 'Save changes',
    htmlSnippet: '<button id="save">Save changes</button>',
    attributes: { id: 'save' },
    role: 'button',
    accessibleName: 'Save changes',
    rect: { x: 10.4, y: 20.6, width: 80, height: 32 },
    components: ['SaveButton', 'SettingsForm'],
    sourceFile: 'src/settings/SaveButton.tsx:12',
  },
  ancestors: ['form', 'main'],
  nearbyText: ['Display name'],
  capture: null,
};

describe('describeGrab', () => {
  it('says where an element is, what it is, and where its code lives', () => {
    const text = describeGrab('element', payload);
    expect(text).toContain('Element on Settings (http://localhost:5173/settings)');
    expect(text).toContain('- Selector: `#save`');
    expect(text).toContain('- Role: button "Save changes"');
    expect(text).not.toContain('- Text:');
    expect(text).toContain('- Component: SaveButton < SettingsForm');
    expect(text).toContain('- Source: `src/settings/SaveButton.tsx:12`');
    expect(text).toContain('- Box: 80×32 at 10,21 in a 1200×800 viewport');
    expect(text).toContain('```html\n<button id="save">Save changes</button>\n```');
  });

  it('leaves out the HTML on request, and describes a page by its address', () => {
    expect(describeGrab('element', payload, { html: false })).not.toContain('```');
    expect(describeGrab('page', payload)).toBe('Page: Settings (http://localhost:5173/settings)\nViewport: 1200×800');
  });
});

describe('describeConsoleEntries', () => {
  it('formats console errors and warnings with source locations', () => {
    const text = describeConsoleEntries(
      { url: 'http://localhost:5173/settings', title: 'Settings' },
      [
        { level: 'error', message: 'TypeError: Cannot read properties of undefined', source: 'App.tsx', line: 42, at: 1 },
        { level: 'warning', message: 'Each child in a list should have a unique key', at: 2 },
      ],
    );
    expect(text).toContain('Console output on Settings (http://localhost:5173/settings)');
    expect(text).toContain('- [error] TypeError: Cannot read properties of undefined (App.tsx:42)');
    expect(text).toContain('- [warning] Each child in a list should have a unique key');
  });
});

describe('BrowserView', () => {
  it('shows a placeholder where there is no <webview>', () => {
    render(<BrowserView url="https://example.com" partition="persist:hudson-test-browser" />);
    expect(screen.getByText('Web pages open in the desktop app.')).toBeTruthy();
  });
});

describe('BrowserView element picker', () => {
  const pick = {
    page: { url: payload.page.url },
    target: { tagName: 'button', selector: '#save', role: 'button', accessibleName: 'Save', rect: payload.target.rect },
  };

  async function mountPicker(ui: React.ReactElement, response = Promise.resolve(pick)) {
    withWebviewTag();
    const base = hostChannels(['hudson.browser', 'hudson.guests']);
    const request = vi.fn(async (body?: unknown) => {
      const { op, kind } = body as { op: string; kind?: string };
      if (op === 'element.pick') return response;
      if (op === 'grab') return { kind, payload };
      return op === 'drivers' ? [] : null;
    });
    const channels = {
      ...base,
      channel: (name: string) => name === 'hudson.browser' ? { ...base.channel(name), request } : base.channel(name),
    };
    const { container, unmount } = renderWith({ ...WEB_ADAPTER, channels }, ui);
    await waitFor(() => expect(container.querySelector('webview')).toBeTruthy());
    fireEvent(container.querySelector('webview')!, new Event('dom-ready'));
    return { request, unmount };
  }
  const button = (name: string) => screen.getByRole('button', { name });

  it('prefers the lightweight picker for elements and keeps rich captures for other buttons', async () => {
    const onElementPick = vi.fn();
    const onGrab = vi.fn();
    const { request } = await mountPicker(
      <BrowserView url={pick.page.url} partition="persist:hudson-browser" onElementPick={onElementPick} onGrab={onGrab} />,
    );
    fireEvent.click(button('Pick an element'));
    await waitFor(() => expect(onElementPick).toHaveBeenCalledWith(pick));
    expect(request).toHaveBeenCalledWith({ op: 'element.pick', guestId: 7 });
    expect(onGrab).not.toHaveBeenCalled();
    fireEvent.click(button('Capture an area'));
    await waitFor(() => expect(onGrab).toHaveBeenCalledWith({ kind: 'region', payload }));
  });

  it('keeps rich element grabs for onGrab-only callers', async () => {
    const onGrab = vi.fn();
    await mountPicker(<BrowserView url={pick.page.url} partition="persist:hudson-browser" onGrab={onGrab} />);
    fireEvent.click(button('Pick an element'));
    await waitFor(() => expect(onGrab).toHaveBeenCalledWith({ kind: 'element', payload }));
  });

  it('offers only the element button for narrow picks and drops responses after cancel or unmount', async () => {
    const onElementPick = vi.fn();
    let answer!: (value: typeof pick) => void;
    const response = new Promise<typeof pick>((resolve) => { answer = resolve; });
    const { request, unmount } = await mountPicker(
      <BrowserView url={pick.page.url} partition="persist:hudson-browser" onElementPick={onElementPick} />,
      response,
    );
    expect(screen.queryByRole('button', { name: /Capture (an area|the page)/ })).toBeNull();
    fireEvent.click(button('Pick an element'));
    fireEvent.click(button('Cancel pick'));
    expect(request).toHaveBeenLastCalledWith({ op: 'grab.cancel', guestId: 7 });
    fireEvent.click(button('Pick an element'));
    expect(request).toHaveBeenLastCalledWith({ op: 'element.pick', guestId: 7 });
    unmount();
    expect(request).toHaveBeenLastCalledWith({ op: 'grab.cancel', guestId: 7 });
    await act(async () => { answer(pick); });
    expect(onElementPick).not.toHaveBeenCalled();
  });
});

describe('BrowserView setup errors', () => {
  const view = <BrowserView url="https://example.com" partition="persist:hudson-browser" />;

  it('says the window has no guest policy when Electron is there but <webview> is not', () => {
    (window as unknown as Record<string, unknown>).__hudsonHost = { request: async () => null, subscribe: () => () => {} };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderWith({ ...WEB_ADAPTER, channels: hostChannels(['hudson.browser', 'hudson.guests']) }, view);
    expect(screen.getByRole('alert').textContent).toContain('created without a guest policy');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Pass `guests` to createHudsonWindow'));
  });

  it("says installBrowser isn't running when the host doesn't serve hudson.browser", async () => {
    withWebviewTag();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderWith({ ...WEB_ADAPTER, channels: hostChannels(['hudson.guests']) }, view);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('call installBrowser'));
  });

  it("says so when main has no guest policy for this window", async () => {
    withWebviewTag();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderWith({ ...WEB_ADAPTER, channels: hostChannels(['hudson.browser', 'hudson.guests'], 'This page has no guests') }, view);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('This page has no guests'));
  });

  it('shows the page once the host serves browser tabs and guests for this window', async () => {
    withWebviewTag();
    const { container } = renderWith({ ...WEB_ADAPTER, channels: hostChannels(['hudson.browser', 'hudson.guests']) }, view);
    await waitFor(() => expect(container.querySelector('[data-hudson-browser]')).toBeTruthy());
    expect(container.querySelector('webview')?.getAttribute('partition')).toBe('persist:hudson-browser');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('BrowserView driver placement and controls', () => {
  function drivenChannels(onRequest?: (name: string, body: unknown) => void): PlatformChannelBridge {
    return {
      has: async (name) => name === 'hudson.browser' || name === 'hudson.guests',
      channel: (name) => ({
        name,
        request: async (body?: unknown) => {
          onRequest?.(name, body);
          const op = (body as { op?: string } | undefined)?.op;
          if (name === 'hudson.browser' && op === 'drivers') {
            return [{ guestId: 7, driver: { name: 'scout-mcp', attachedAt: 1 } }];
          }
          return op === 'list' ? [] : null;
        },
        post: () => {},
        subscribe: () => () => {},
      }),
    };
  }

  async function mountWithDriver(ui: React.ReactElement, onRequest?: (name: string, body: unknown) => void) {
    withWebviewTag();
    const rendered = renderWith({ ...WEB_ADAPTER, channels: drivenChannels(onRequest) }, ui);
    await waitFor(() => expect(rendered.container.querySelector('webview')).toBeTruthy());
    fireEvent(rendered.container.querySelector('webview')!, new Event('dom-ready'));
    return rendered;
  }

  it('defaults to a toolbar pill that never covers the page and dispatches takeover', async () => {
    const requests: Array<{ name: string; body: unknown }> = [];
    const { container } = await mountWithDriver(
      <BrowserView url="https://example.com" partition="persist:hudson-browser" />,
      (name, body) => requests.push({ name, body }),
    );
    await waitFor(() => expect(container.querySelector('[data-hudson-driver="toolbar"]')).toBeTruthy());
    expect(container.querySelector('form [data-hudson-driver="toolbar"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }));
    expect(requests.some((r) => r.name === 'hudson.browser' && (r.body as { op?: string }).op === 'takeover')).toBe(true);
  });

  it('falls back to a docked header strip when toolbar is hidden', async () => {
    const { container } = await mountWithDriver(
      <BrowserView url="https://example.com" partition="persist:hudson-browser" toolbar={false} />,
    );
    await waitFor(() => expect(container.querySelector('[data-hudson-driver="header"]')).toBeTruthy());
    expect(container.querySelector('form')).toBeNull();
  });

  it('supports driverPlacement="none" with onDriverChange and custom renderDriver', async () => {
    const requests: Array<{ name: string; body: unknown }> = [];
    let hostTakeOver: (() => void) | null = null;
    const onDriverChange = vi.fn((driver, controls: { takeOver: () => void }) => {
      if (driver) hostTakeOver = controls.takeOver;
    });
    const { container } = await mountWithDriver(
      <BrowserView
        url="https://example.com"
        partition="persist:hudson-browser"
        driverPlacement="none"
        onDriverChange={onDriverChange}
      />,
      (name, body) => requests.push({ name, body }),
    );
    await waitFor(() => expect(hostTakeOver).toBeTruthy());
    expect(container.querySelector('[data-hudson-driver]')).toBeNull();
    hostTakeOver!();
    expect(requests.some((r) => r.name === 'hudson.browser' && (r.body as { op?: string }).op === 'takeover')).toBe(true);
  });

  it('delegates rendering to renderDriver when supplied', async () => {
    await mountWithDriver(
      <BrowserView
        url="https://example.com"
        partition="persist:hudson-browser"
        driverPlacement="header"
        renderDriver={({ driver, takeOver }) => (
          <div data-custom-driver="">
            <span>Custom: {driver.name}</span>
            <button type="button" onClick={takeOver}>Claim</button>
          </div>
        )}
      />,
    );
    await waitFor(() => expect(screen.getByText('Custom: scout-mcp')).toBeTruthy());
  });
});

describe('browserTabApp', () => {
  it('is an ordinary tab app with the defaults installBrowser uses', () => {
    const app = browserTabApp();
    expect(app.id).toBe('hudson.browser');
    expect(app.tab?.sleeps).toBe(true);
    expect(app.tab?.migrateParams?.({ url: 'https://example.com/' }, 1)).toEqual({ url: 'https://example.com/' });
    expect(app.tab?.migrateParams?.({ url: 'file:///etc/passwd' }, 1)).toBeNull();
    expect(readBrowserTabParams(null)).toBeNull();
    expect(browserTabApp({ id: 'scout-browser' }).id).toBe('scout-browser');
  });

  it('only reopens explicit web destinations without credentials', () => {
    for (const url of ['https://', 'http:///path', 'https://host:99999', 'https://bad\nhost', 'https://user:pass@host/', 'https://\\host', 'localhost:5173']) {
      expect(readBrowserTabParams({ url })).toBeNull();
    }
    for (const url of ['http://localhost:5173/work?panel=main#draft', 'https://example.org/a%20b']) {
      expect(readBrowserTabParams({ url })).toEqual({ url });
    }
  });

  it('routes a native browser command only to the active split', async () => {
    withWebviewTag();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 640));
    const listeners = new Set<(command: string) => void>();
    const commands = {
      subscribe(callback: (command: string) => void) {
        listeners.add(callback);
        return () => { listeners.delete(callback); };
      },
    };
    const app = browserTabApp();
    const { container } = renderWith(
      { ...WEB_ADAPTER, commands, channels: hostChannels(['hudson.browser', 'hudson.guests']) },
      <TabArea apps={[app]} initialTabs={[
        { appId: app.id, params: { url: 'https://one.test/' } },
        { appId: app.id, params: { url: 'https://two.test/' }, placement: 'right' },
      ]} />,
    );
    await waitFor(() => expect(container.querySelectorAll('[role=tabpanel]:not([hidden]) webview')).toHaveLength(2));
    const second = screen.getAllByLabelText('Address')[1]!;
    act(() => second.focus());
    act(() => { for (const send of listeners) send('browser.find'); });
    expect(screen.getByRole('search').closest('[data-tab-panel]')).toBe(second.closest('[data-tab-panel]'));
  });

  it.each(['command-palette', 'settings'])('resumes an address edit on %s dismissal and discards it on ordinary blur', async (dialog) => {
    withWebviewTag();
    renderWith(
      { ...WEB_ADAPTER, channels: hostChannels(['hudson.browser', 'hudson.guests']) },
      <>
        <input aria-label="Command" {...{ ['data-hudson-' + dialog]: '' }} />
        <input aria-label="Elsewhere" />
        <BrowserView url="https://example.com/" partition="persist:hudson-browser" />
      </>,
    );
    const address = await screen.findByLabelText<HTMLInputElement>('Address');
    act(() => address.focus());
    fireEvent.change(address, { target: { value: 'partial draft' } });
    address.setSelectionRange(1, 5, 'backward');
    act(() => screen.getByLabelText('Command').focus());
    expect(address.value).toBe('example.com');
    address.dataset.hudsonReturningFocus = '';
    act(() => address.focus());
    delete address.dataset.hudsonReturningFocus;
    expect(address.value).toBe('partial draft');
    expect([address.selectionStart, address.selectionEnd, address.selectionDirection]).toEqual([1, 5, 'backward']);
    act(() => screen.getByLabelText('Elsewhere').focus());
    act(() => address.focus());
    expect(address.value).toBe('https://example.com/');
  });

  it('only offers a ready page as a tab command target', async () => {
    withWebviewTag();
    const { container } = renderWith(
      { ...WEB_ADAPTER, channels: hostChannels(['hudson.browser', 'hudson.guests']) },
      <BrowserView url="https://example.com/" partition="persist:hudson-browser" />,
    );
    await screen.findByLabelText('Address');
    const page = container.querySelector('webview')!;
    expect(page.hasAttribute('data-hudson-command-focus')).toBe(false);
    fireEvent(page, new Event('dom-ready'));
    expect(page.hasAttribute('data-hudson-command-focus')).toBe(true);
    fireEvent(page, new Event('did-start-loading'));
    expect(page.hasAttribute('data-hudson-command-focus')).toBe(false);
    fireEvent(page, new Event('did-stop-loading'));
    expect(page.hasAttribute('data-hudson-command-focus')).toBe(true);
    fireEvent(page, Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -1 }));
    expect(page.hasAttribute('data-hudson-command-focus')).toBe(false);
  });

  it('leaves search focused if the user moved there while the guest policy was loading', async () => {
    withWebviewTag();
    const channels = hostChannels(['hudson.browser', 'hudson.guests']);
    let resolve!: (served: boolean) => void;
    const pending = new Promise<boolean>(done => { resolve = done; });
    const { container } = renderWith(
      { ...WEB_ADAPTER, channels: { ...channels, has: () => pending } },
      <>
        <input aria-label="Search" />
        <BrowserView url="https://example.com/" partition="persist:hudson-browser" />
      </>,
    );
    const placeholder = container.querySelector<HTMLElement>('[data-hudson-restore-focus]')!;
    placeholder.focus();
    expect(document.activeElement).toBe(placeholder);
    const search = screen.getByLabelText('Search');
    search.focus();
    await act(async () => resolve(true));
    await screen.findByLabelText('Address');
    expect(document.activeElement).toBe(search);
  });

  it('shows its page in a TabArea, with the partition and live options it was given', async () => {
    withWebviewTag();
    const useOptions = vi.fn(() => ({ suggestions: [] }));
    const app = browserTabApp({ partition: 'persist:hudson-test-browser', useOptions });
    const { container } = renderWith(
      { ...WEB_ADAPTER, channels: hostChannels(['hudson.browser', 'hudson.guests']) },
      <TabArea apps={[app]} initialTabs={[{ appId: 'hudson.browser', params: { url: 'https://example.com/' } }]} />,
    );
    await waitFor(() => expect(container.querySelector('webview')).toBeTruthy());
    expect(container.querySelector('webview')?.getAttribute('partition')).toBe('persist:hudson-test-browser');
    expect(useOptions).toHaveBeenCalled();
  });
});
