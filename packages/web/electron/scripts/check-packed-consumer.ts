#!/usr/bin/env bun
// ---------------------------------------------------------------------------
// Packed-consumer check for @hudsonkit/electron/browser.
//
// The package tests alias hudsonkit to its source and share the monorepo's
// hoisted node_modules, so they can't see what an app sees. This packs
// hudsonkit and @hudsonkit/electron as they would publish, installs them in
// throwaway apps outside the repo (no aliases, no hoisting) and checks:
//
//   web       A web-only app (hudsonkit/workspace and hudsonkit/browser)
//             builds, and its bundle has no browser-tab view code.
//   browser   An app that imports only @hudsonkit/electron/browser and
//             hudsonkit/context builds without any of hudsonkit's optional
//             peers installed.
//   tabs      An app with a TabArea and browserTabApp() builds, and in jsdom
//             the tab gets its URL: the TabArea (hudsonkit/workspace) and the
//             tab's useTab (hudsonkit/context) share one context.
//
// Usage: bun run check:consumer [--skip-build] [--keep]
// Needs the npm registry (or bun's cache) for react, vite's peers and jsdom.
// ---------------------------------------------------------------------------
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = new Set(process.argv.slice(2));
const repo = resolve(import.meta.dir, '../../../..');
const hudsonkitDir = join(repo, 'packages/web/hudsonkit');
const electronDir = join(repo, 'packages/web/electron');
const vite = join(repo, 'node_modules/.bin/vite');

/** No step should take this long; a hung one (a process that never exits) fails instead of stalling. */
const STEP_TIMEOUT_MS = 5 * 60_000;

function run(cmd: string[], cwd: string): string {
  const result = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', timeout: STEP_TIMEOUT_MS, env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' } });
  const out = `${result.stdout.toString()}${result.stderr.toString()}`;
  if (result.exitedDueToTimeout) throw new Error(`${cmd.join(' ')} (in ${cwd}) took longer than ${STEP_TIMEOUT_MS / 1000} s:\n${out}`);
  if (result.exitCode !== 0) throw new Error(`${cmd.join(' ')} (in ${cwd}) failed:\n${out}`);
  return out;
}

function step(label: string) {
  console.log(`• ${label}`);
}

const hudsonkitPkg = JSON.parse(readFileSync(join(hudsonkitDir, 'package.json'), 'utf8'));
/** The optional peers hudsonkit/workspace reaches, at the versions hudsonkit asks for. */
const workspacePeers = Object.fromEntries(
  Object.entries(hudsonkitPkg.peerDependencies as Record<string, string>).filter(
    ([name]) => name !== 'react' && name !== 'react-dom' && name !== '@voxd/client' && name !== 'codemirror',
  ),
);

// Real path: on macOS tmpdir() is behind the /var → /private/var link, which trips Vite's HTML output.
const work = realpathSync(mkdtempSync(join(tmpdir(), 'hudson-consumer-')));
let failed = false;
try {
  if (!args.has('--skip-build')) {
    step('building hudsonkit (JS) and @hudsonkit/electron');
    run(['bun', 'run', 'build:js'], hudsonkitDir);
    run(['bun', 'run', 'build'], electronDir);
  }

  step('packing');
  const packs = join(work, 'packs');
  mkdirSync(packs);
  run(['bun', 'pm', 'pack', '--destination', packs, '--quiet'], hudsonkitDir);
  run(['bun', 'pm', 'pack', '--destination', packs, '--quiet'], electronDir);
  const tarball = (prefix: string) => {
    const name = readdirSync(packs).find((f) => f.startsWith(prefix) && f.endsWith('.tgz'));
    if (!name) throw new Error(`no ${prefix} tarball in ${packs}`);
    return `file:${join(packs, name)}`;
  };
  const hudsonkit = tarball('hudsonkit-');
  const electron = tarball('hudsonkit-electron-');

  function app(name: string, dependencies: Record<string, string>, files: Record<string, string>) {
    const dir = join(work, name);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: `consumer-${name}`, private: true, type: 'module', dependencies: { react: '19.2.3', 'react-dom': '19.2.3', ...dependencies } }, null, 2),
    );
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div><script type="module" src="/src/main.js"></script>\n');
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    // A normal install: required peers come in (electron without its binary,
    // which bundling a page doesn't need); hudsonkit's optional peers only when
    // the app lists them, the way an app would.
    run(['bun', 'install'], dir);
    return dir;
  }

  function build(dir: string): string {
    run([vite, 'build', '--outDir', 'dist', '--emptyOutDir', '--logLevel', 'error'], dir);
    const assets = join(dir, 'dist/assets');
    return readdirSync(assets)
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(assets, f), 'utf8'))
      .join('\n');
  }

  const VIEW_CODE = ['getWebContentsId', '"webview"', "'webview'"];

  step('web: workspace and browser helpers without @hudsonkit/electron');
  {
    const dir = app('web', { hudsonkit, ...workspacePeers }, {
      'src/main.js': `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { PlatformProvider, WEB_ADAPTER } from 'hudsonkit/context';
import { TabArea } from 'hudsonkit/workspace';
import { HUDSON_BROWSER_CHANNEL, describeConsoleEntries, describeGrab, displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress } from 'hudsonkit/browser';
console.log(HUDSON_BROWSER_CHANNEL, describeConsoleEntries, describeGrab, displayAddress, DUCKDUCKGO_SEARCH, isLocalUrl, normalizeAddress);
createRoot(document.getElementById('root')).render(h(PlatformProvider, { adapter: WEB_ADAPTER }, h(TabArea, { apps: [] })));
`,
    });
    const bundle = build(dir);
    const found = VIEW_CODE.filter((marker) => bundle.includes(marker));
    if (found.length) throw new Error(`web bundle has browser-tab view code: ${found.join(', ')}`);
  }

  step('browser: @hudsonkit/electron/browser with no optional hudsonkit peers');
  {
    const dir = app('browser', { hudsonkit, '@hudsonkit/electron': electron }, {
      'src/main.js': `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { PlatformProvider, WEB_ADAPTER } from 'hudsonkit/context';
import { BrowserView, browserTabApp } from '@hudsonkit/electron/browser';
console.log(browserTabApp().id);
createRoot(document.getElementById('root')).render(
  h(PlatformProvider, { adapter: WEB_ADAPTER }, h(BrowserView, { url: 'https://example.com/', partition: 'persist:hudson-browser' })),
);
`,
    });
    const bundle = build(dir);
    if (!bundle.includes('getWebContentsId')) throw new Error('browser bundle is missing BrowserView');
  }

  step('tabs: TabArea + browserTabApp builds, and the tab reads its URL in jsdom');
  {
    const dir = app('tabs', { hudsonkit, '@hudsonkit/electron': electron, jsdom: '^28.1.0', ...workspacePeers }, {
      'src/app.js': `import { createElement as h } from 'react';
import { PlatformProvider, WEB_ADAPTER } from 'hudsonkit/context';
import { TabArea } from 'hudsonkit/workspace';
import { browserTabApp } from '@hudsonkit/electron/browser';
export const App = () =>
  h(PlatformProvider, { adapter: WEB_ADAPTER },
    h(TabArea, { apps: [browserTabApp()], initialTabs: [{ appId: 'hudson.browser', params: { url: 'https://example.com/' } }] }));
`,
      'src/main.js': `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.js';
createRoot(document.getElementById('root')).render(h(App));
`,
      'mount.mjs': `import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver', 'matchMedia', 'localStorage']) {
  if (key in dom.window && !(key in globalThis)) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
dom.window.ResizeObserver ??= globalThis.ResizeObserver;
dom.window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
const { act, createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { App } = await import('./src/app.js');
const root = createRoot(document.getElementById('root'));
await act(async () => root.render(h(App)));
await act(async () => new Promise((r) => setTimeout(r, 50)));
const text = document.body.textContent;
if (text.includes("doesn't point at a web page")) throw new Error('the tab got no params: TabArea and useTab are on different contexts');
if (!text.includes('Web pages open in the desktop app.')) throw new Error('the browser tab did not render its view. Page text: ' + text.slice(0, 300));
console.log('mounted: one context identity across hudsonkit/workspace and hudsonkit/context');
// jsdom and React's scheduler keep the event loop alive.
process.exit(0);
`,
    });
    build(dir);
    console.log(`  ${run(['node', 'mount.mjs'], dir).trim()}`);
  }

  console.log('packed-consumer check passed');
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
  console.error(`work dir kept: ${work}`);
} finally {
  if (!failed && !args.has('--keep')) rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
