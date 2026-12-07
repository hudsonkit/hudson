// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserView, describeConsoleEntries, describeGrab, displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress } from '../renderer';
import type { HudsonGrabPayload } from 'hudsonkit/bridge-protocol';

// ---------------------------------------------------------------------------
// @hudsonkit/electron/browser: the address bar's rules, a grab as chat text,
// and the placeholder outside Electron. The guest itself runs in Electron
// only; its main-process half is tested in browser.test.ts.
// ---------------------------------------------------------------------------

afterEach(cleanup);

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
