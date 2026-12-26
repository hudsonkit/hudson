// macOS, from packages/web/electron: bun scripts/smoke-workspace.ts /path/to/Electron.app
// Reload a real TabArea and local tab store in an offscreen Chromium renderer.
// BrowserView loads a local-only synthetic page. The xterm transport is simulated.
import type { BunPlugin } from 'bun';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const fixture = `
import React, { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { browserTabApp } from './electron-src/renderer/tab-app';
import { PlatformProvider } from './hudsonkit/context';
import { createElectronAdapter } from './hudsonkit/platform/electron';
import { TabArea } from './hudsonkit/workspace/tabs/TabArea';
import { useTab } from './hudsonkit/workspace/tabs/controller';
import { TerminalRelay } from './hudsonkit/components/TerminalRelay';
import { useTerminalRelay } from './hudsonkit/hooks/useTerminalRelay';
import { createLocalTabStore, tabStorageKey } from './hudsonkit/workspace/tabs/store';

const storeKey = { workspaceId: 'workbench', windowId: 'main' };
const key = tabStorageKey(storeKey);
window.snapshot = () => JSON.parse(localStorage.getItem(key));
if (location.search === '?stale') {
  const saved = snapshot();
  saved.layout.focusedGroup = 'removed';
  saved.layout.root.children[0].active = 'removed';
  saved.layout.root.children[0].tabs.unshift('removed');
  localStorage.setItem(key, JSON.stringify(saved));
}
if (location.search === '?search') document.getElementById('search').focus();

window.fetch = async () => new Response('ok');
window.sockets = [];
window.sent = [];
window.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  constructor() {
    sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(text) { sent.push(JSON.parse(text)); }
  receive(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
  close() {
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.());
  }
};

function Shell() {
  const { instanceId } = useTab();
  const relay = useTerminalRelay({
    url: 'ws://fixture.test', sessionKey: instanceId, agent: 'shell', autoConnect: true, lifecycle: 'managed',
  });
  return <TerminalRelay relay={relay} renderer="dom" imageUploadUrl={null} quiet onReady={term => window.term = term}/>;
}
function Content() {
  const { params, setParams } = useTab();
  if (params.label === 'Shell') return <Shell/>;
  return <textarea id="notes" value={params.value} onChange={e => setParams({ ...params, value: e.target.value })}/>;
}
const app = {
  id: 'fixture', name: 'Fixture', mode: 'panel', multiInstance: 'spawnable', tab: { defaultSize: 0.37 },
  Provider: ({children}) => <>{children}</>, slots: { Content },
  hooks: { useCommands: () => [], useStatus: () => ({ label: 'READY', color: 'emerald' }) },
};
const browser = browserTabApp({ onVisit: ({ title }) => window.pageTitle = title });
let id = 0;
window.tabs = createRef();
createRoot(document.getElementById('root')).render(
  <PlatformProvider adapter={createElectronAdapter()}>
    <TabArea ref={window.tabs} apps={[app, browser]} newInstanceId={() => 'tab-' + (++id)}
      store={createLocalTabStore()} storeKey={storeKey} initialTabs={[
        { appId: browser.id, title: 'Browser', params: { url: 'https://example.test/' } },
        { appId: app.id, title: 'Notes', params: { label: 'Notes', value: '' } },
        { appId: app.id, title: 'Shell', params: { label: 'Shell' } },
      ]}/>
  </PlatformProvider>
);
`;

async function launch() {
  const bundle = resolve(process.argv[2] || '.');
  assert(process.platform === 'darwin' && existsSync(join(bundle, 'Contents/MacOS/Electron')), 'Pass the path to Electron.app');
  const entry = resolve(process.argv[1]);
  const root = resolve(dirname(entry), '../../../..');
  const work = mkdtempSync(join(tmpdir(), 'hudson-workspace-'));
  try {
    symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'), 'dir');
    symlinkSync(join(root, 'packages/web/hudsonkit/src'), join(work, 'hudsonkit'), 'dir');
    symlinkSync(join(root, 'packages/web/electron/src'), join(work, 'electron-src'), 'dir');
    writeFileSync(join(work, 'fixture.tsx'), fixture);
    writeFileSync(join(work, 'index.html'), `<!doctype html><meta charset="utf-8">
      <link rel="stylesheet" href="style.css"><input id="search" aria-label="Search"><div id="root" style="width:1150px;height:780px"></div>
      <script defer src="fixture.js"></script>`);
    writeFileSync(join(work, 'input.css'), `@import "tailwindcss" source(none);
      @source "./hudsonkit/workspace/tabs"; @source "./hudsonkit/components/TerminalRelay.tsx";`);
    const css = Bun.spawnSync([join(root, 'node_modules/.bin/tailwindcss'), '-i', 'input.css', '-o', 'style.css'], { cwd: work });
    assert.equal(css.exitCode, 0, css.stderr.toString());
    // Both the guest bridge and the renderer must exercise this checkout,
    // even if the published package or local dist is absent or out of date.
    const source: BunPlugin = {
      name: 'hudsonkit-source',
      setup(build) {
        build.onResolve({ filter: /^hudsonkit\/context$/ }, () => ({ path: join(root, 'packages/web/hudsonkit/src/context.ts') }));
        build.onResolve({ filter: /^hudsonkit\/bridge-protocol$/ }, () => ({ path: join(root, 'packages/web/hudsonkit/src/platform/bridgeProtocol.ts') }));
      },
    };
    await Bun.build({
      entrypoints: [join(work, 'fixture.tsx')], target: 'browser', outdir: work, plugins: [source],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    await Bun.build({
      entrypoints: [entry, resolve(dirname(entry), '../src/preload-entry.ts')],
      external: ['electron'], format: 'cjs', target: 'node', outdir: work, naming: '[name].cjs', plugins: [source],
    });
    const run = Bun.spawnSync([
      '/usr/bin/open', '-n', '-g', '-j', '-W', bundle, '--args', join(work, 'smoke-workspace.cjs'),
      '--user-data-dir=' + join(work, 'profile'), '--disable-background-networking', '--no-first-run',
    ], { timeout: 45_000 });
    assert.equal(run.exitCode, 0, run.stderr.toString());
    const report = readFileSync(join(work, 'result'), 'utf8');
    assert(report.startsWith('PASS '), report);
    console.log(report);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function smoke() {
  const { app, BrowserWindow, dialog, session } = await import('electron');
  const { createHudsonBridge } = await import('../src/bridge');
  const { installGuests } = await import('../src/guests');
  const { installBrowser } = await import('../src/browser');
  const work = app.getAppPath();
  let stage = 'startup';
  const logs: string[] = [];
  function finish(message: string) {
    writeFileSync(join(work, 'result'), message + '\n' + logs.join('\n'));
    app.exit(message.startsWith('PASS ') ? 0 : 1);
  }
  const fail = (e: unknown) => finish(stage + ' ' + String(e instanceof Error ? e.stack : e));
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  dialog.showErrorBox = (title, message) => fail(title + ' ' + message);
  setTimeout(() => fail('timeout'), 25_000).unref();
  app.setActivationPolicy('prohibited');
  app.on('activate', () => fail('Unexpected activation'));
  app.setAppLogsPath(app.getPath('userData'));
  await app.whenReady();
  const win = new BrowserWindow({
    show: false, focusable: false, skipTaskbar: true, width: 1250, height: 850,
    webPreferences: {
      offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webviewTag: true, preload: join(work, 'preload-entry.cjs'),
    },
  });
  win.on('show', () => fail('Window became visible'));
  win.on('focus', () => fail('Window took focus'));
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('file:') }));
  const page = session.fromPartition('persist:hudson-browser');
  page.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('https://example.test/') }));
  page.protocol.handle('https', (req) => {
    const title = new URL(req.url).pathname === '/' ? 'Start' : 'Docs';
    return new Response('<!doctype html><title>' + title + '</title>', { headers: { 'Content-Type': 'text/html' } });
  });
  const bridge = createHudsonBridge();
  bridge.attach(wc);
  installGuests(win, bridge);
  const browser = installBrowser({ bridge });
  wc.on('console-message', (details) => { if (details.level === 'error') logs.push(details.message); });
  wc.debugger.attach('1.3');
  const js = (code: string) => wc.executeJavaScript(code);
  const settle = () => js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  async function waitFor(condition: string) {
    for (let i = 0; i < 150; i++) {
      if (await js(condition)) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error('Timed out waiting for ' + condition);
  }
  async function key(text: string) {
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type, key: text, code: 'Key' + text.toUpperCase(),
        windowsVirtualKeyCode: text.toUpperCase().charCodeAt(0), text: type === 'keyDown' ? text : '',
      });
    }
    await settle();
  }
  async function load(search = '') {
    await wc.loadFile(join(work, 'index.html'), { search });
    await waitFor('window.tabs?.current?.tabs.length === 3');
    await settle();
  }
  async function reconnect() {
    await waitFor('window.term && sent.some(f => f.type === "session:reconnect")');
    const requests = await js('sent.filter(f => f.type.startsWith("session:"))');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].type, 'session:reconnect');
    assert.equal(requests[0].sessionId, 'live');
    await js('sockets[0].receive({type:"session:ready", sessionId:"live", reconnected:true, reconnectToken:"proof"})');
    await settle();
  }
  const typed = () => js('sent.filter(f => f.type === "terminal:input").map(f => f.data).join("")');

  stage = 'split a live shell beside a browser and notes';
  await load();
  await waitFor('window.pageTitle === "Start"');
  await js('tabs.current.focus("tab-2")');
  await waitFor('!!document.querySelector("#notes")?.offsetWidth');
  await js('document.querySelector("#notes").focus()');
  await key('n');
  await js('tabs.current.move("tab-3", "right")');
  await waitFor('window.term && sent.some(f => f.type === "session:init")');
  await js('sockets[0].receive({type:"session:ready", sessionId:"live", reconnectToken:"proof"})');
  await js('tabs.current.move("tab-1", { beside: "tab-2" })');
  await waitFor('!!document.querySelector("[aria-label=Address]")?.offsetWidth');
  await js('document.querySelector("[aria-label=Address]").focus()');
  await settle();
  const destination = 'https://example.test/docs?q=rune#top';
  await wc.debugger.sendCommand('Input.insertText', { text: destination });
  await js('document.querySelector("[aria-label=Address]").form.requestSubmit()');
  await waitFor('window.pageTitle === "Docs"');

  stage = 'reload after navigation without an explicit save';
  await load();
  await waitFor('window.pageTitle === "Docs"');
  await settle();
  const layout = await js('snapshot().layout');
  assert.equal(layout.root.direction, 'row');
  assert.deepEqual(layout.root.sizes, [0.63, 0.37]);
  assert.equal(layout.focusedGroup, layout.root.children[0].id);
  assert.deepEqual(await js('tabs.current.tabs.map(t => [t.instanceId, t.title, t.active])'), [
    ['tab-2', 'Notes', false], ['tab-1', 'Docs', true], ['tab-3', 'Shell', true],
  ]);
  assert.equal(await js('document.querySelector("[role=separator]").getAttribute("aria-valuenow")'), '63');
  assert.equal(await js('document.querySelector("#notes") === null'), true);
  assert.equal(await js('document.querySelector("webview").getURL()'), destination);

  stage = 'the focused address must accept the first key after reload';
  await reconnect();
  assert.equal(await js('document.activeElement.getAttribute("aria-label")'), 'Address');
  await key('k');
  assert.match(await js('document.activeElement.value'), /k/);
  assert.equal(await typed(), '');

  stage = 'reload with the terminal selected';
  await js('term.focus()');
  await settle();
  await key('y');
  assert.equal(await typed(), 'y');
  await load();
  await reconnect();
  await waitFor('window.pageTitle === "Docs"');
  await key('z');
  assert.equal(await typed(), 'z');
  assert.equal(await js('snapshot().layout.focusedGroup'), layout.root.children[1].id);

  stage = 'preserve focus outside the workspace while restoring';
  await load('search');
  await reconnect();
  await waitFor('window.pageTitle === "Docs"');
  await key('s');
  assert.equal(await js('document.activeElement.id'), 'search');
  assert.equal(await js('document.activeElement.value'), 's');
  assert.equal(await typed(), '');

  stage = 'recover missing selection and group without losing the draft';
  await load('stale');
  await reconnect();
  assert.deepEqual(await js('tabs.current.tabs.map(t => [t.instanceId, t.active])'), [
    ['tab-2', true], ['tab-1', false], ['tab-3', true],
  ]);
  assert.equal(await js('document.querySelector("#notes").value'), 'n');
  assert.equal(await js('document.activeElement.getAttribute("data-tab-id")'), 'tab-2');
  await js('tabs.current.flush()');
  const repaired = await js('snapshot().layout');
  assert.equal(repaired.focusedGroup, layout.root.children[0].id);
  assert.equal(repaired.root.children[0].active, 'tab-2');
  assert.deepEqual(repaired.root.children[0].tabs, ['tab-2', 'tab-1']);
  assert.deepEqual(logs, []);
  browser.dispose();
  bridge.dispose();
  finish('PASS Electron ' + process.versions.electron + ' workspace reload, splits, draft, address, terminal, focus and recovery');
}

if (process.versions.electron) void smoke();
else void launch();
