// @vitest-environment node
import { describe, expect, it } from 'vitest';
import * as browser from '../src/browser';
import { HUDSON_BROWSER_CHANNEL, type HudsonGrabResult } from '../src/platform/bridgeProtocol';

describe('browser helpers without a renderer', () => {
  it('shares the host protocol without exposing the Electron view', () => {
    expect(browser.HUDSON_BROWSER_CHANNEL).toBe(HUDSON_BROWSER_CHANNEL);
    expect(browser).not.toHaveProperty('BrowserView');
    expect(browser).not.toHaveProperty('browserTabApp');
    expect(browser.normalizeAddress('5173')).toBe('http://localhost:5173/');
    expect(browser.displayAddress('https://example.com/')).toBe('example.com');
    expect(browser.isLocalUrl('http://localhost:5173/')).toBe(true);
    expect(browser.normalizeAddress('two words', browser.DUCKDUCKGO_SEARCH)).toBe('https://duckduckgo.com/?q=two%20words');
  });

  it('formats a native host capture and console entry in a plain process', () => {
    const page = { url: 'https://example.com/', title: 'Notes', viewport: { width: 800, height: 600 } };
    const grab: browser.BrowserGrab = {
      kind: 'page',
      payload: {
        page, capture: null, nearbyText: [], ancestors: [],
        target: {
          tagName: 'body', selector: 'body', path: 'body', textSnippet: '', htmlSnippet: '', attributes: {},
          role: null, accessibleName: null, rect: { x: 0, y: 0, width: 800, height: 600 }, components: [], sourceFile: null,
        },
      },
    } satisfies HudsonGrabResult;
    expect(browser.describeGrab(grab.kind, grab.payload)).toBe('Page: Notes (https://example.com/)\nViewport: 800×600');
    expect(browser.describeConsoleEntries(page, [{ level: 'info', message: 'Saved', at: 1 }])).toContain('[info] Saved');
  });
});
