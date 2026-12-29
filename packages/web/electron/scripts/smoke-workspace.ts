// macOS, from packages/web/electron: bun scripts/smoke-workspace.ts /path/to/Electron.app
// Drag and reload a TabArea and drive a TabShell with panels through the menu bridge in an offscreen renderer.
// Add --tab-windows to run the hidden cross-window transfer scenario instead.
// Add --tab-window-recovery to force-kill a hidden transfer and the subsequent dock-back.
// BrowserView loads a local-only synthetic page. The xterm transport is simulated.
import type { BunPlugin } from 'bun';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const fixture = `
import React, { createRef, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { browserTabApp } from './electron-src/renderer/tab-app';
import { PlatformProvider } from './hudsonkit/context';
import { createElectronAdapter } from './hudsonkit/platform/electron';
import { TabArea } from './hudsonkit/workspace/tabs/TabArea';
import { TabShell } from './hudsonkit/workspace/tabs/TabShell';
import { useTab } from './hudsonkit/workspace/tabs/controller';
import { TerminalRelay } from './hudsonkit/components/TerminalRelay';
import { useTerminalRelay } from './hudsonkit/hooks/useTerminalRelay';
import { createLocalTabStore, tabStorageKey } from './hudsonkit/workspace/tabs/store';
import { WORKSPACE_TAB_WINDOWS_CHANNEL } from './hudsonkit/types/tabWindows';

const dragFixture = location.search === '?drag';
const windowFixture = location.search === '?windows';
if (windowFixture) {
  document.body.style.margin = '0';
  document.getElementById('search').hidden = true;
  document.getElementById('root').style.cssText = 'width:100vw;height:100vh';
  window.tabWindowReplies = [];
  document.addEventListener('gotpointercapture', event => {
    window.dragCapture = { target: event.target, id: event.pointerId };
  }, true);
}
const storeKey = { workspaceId: dragFixture ? 'drag' : 'workbench', windowId: 'main' };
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
  return <textarea id="notes" data-hudson-restore-focus={commands ? "" : undefined} value={params.value} onChange={e => setParams({ ...params, value: e.target.value })}/>;
}
const app = {
  id: 'fixture', name: 'Fixture', mode: 'panel', multiInstance: 'spawnable', tab: { defaultSize: 0.37 },
  Provider: ({children}) => <>{children}</>, slots: { Content },
  hooks: { useCommands: () => [], useStatus: () => ({ label: 'READY', color: 'emerald' }) },
};
function WindowNote() {
  const tab = useTab();
  const [value, setValue] = useState(tab.params.value);
  useEffect(() => tab.onTransfer(() => ({ ...tab.params, value })), [tab, value]);
  useEffect(() => tab.onClose(() => localStorage.setItem('fixture-closed-tab', tab.instanceId)), [tab]);
  return <textarea id={tab.params.label === 'Private' ? 'private-note' : 'notes'}
    data-hudson-restore-focus="" value={value} onChange={event => setValue(event.target.value)}/>;
}
function WindowContent() {
  const { params } = useTab();
  return params.label === 'Shell' ? <Shell/> : <WindowNote/>;
}
const windowApp = {
  ...app, tab: { ...app.tab, transfer: true }, slots: { Content: WindowContent },
};
const privateApp = { ...windowApp, id: 'private-fixture', name: 'Private' };
const windowApps = location.hash ? [windowApp] : [windowApp, privateApp];
const browser = browserTabApp({ onVisit: ({ title }) => window.pageTitle = title });
let id = 0;
window.tabs = createRef();
const persistent = location.search === '?panels';
const commands = persistent || location.search === '?commands' || location.search === '?page';
const apps = [app, browser];
const initialTabs = [
  { appId: browser.id, title: 'Browser', params: { url: 'https://example.test/' } },
  { appId: app.id, title: 'Notes', params: { label: 'Notes', value: '' } },
  { appId: app.id, title: 'Shell', params: { label: 'Shell' } },
];
const adapter = createElectronAdapter({ bridge: location.search !== '?page' });
if (windowFixture && adapter.channels) {
  const channels = adapter.channels;
  adapter.channels = {
    ...channels,
    channel(name) {
      const channel = channels.channel(name);
      if (name !== WORKSPACE_TAB_WINDOWS_CHANNEL) return channel;
      return {
        ...channel,
        async request(body) {
          const reply = await channel.request(body);
          tabWindowReplies.push({ op: body.op, reply });
          // Simulate a crash after the destination commits, before the source
          // sees the broker reply and releases its still-persisted copy.
          if (window.holdMoved && body.op === 'move' && reply.status === 'moved') {
            window.awaitingRelease = true;
            return new Promise(() => {});
          }
          return reply;
        },
      };
    },
  };
}
createRoot(document.getElementById('root')).render(
  <PlatformProvider adapter={adapter}>
    {windowFixture
      ? <TabShell ref={window.tabs} tabWindows keyBindings
          initialTabs={[
            initialTabs[1], initialTabs[2],
            { appId: privateApp.id, title: 'Private', params: { label: 'Private', value: 'private content' } },
          ]}
          workspace={{ id: 'windows', name: 'Windows', apps: windowApps.map(app => ({ app })) }}/>
      : commands
      ? <TabShell ref={window.tabs} store={persistent ? undefined : null} keyBindings
          initialTabs={[initialTabs[1], initialTabs[0], initialTabs[2]]}
          panels={{
            sidebar: <input aria-label="Sidebar fixture"/>,
            inspector: <input aria-label="Inspector fixture"/>,
            bottom: <input aria-label="Bottom fixture"/>,
          }}
          workspace={{ id: persistent ? 'panels' : 'commands', name: 'Commands', apps: apps.map(app => ({app})) }}/>
      : <TabArea ref={window.tabs} apps={apps} newInstanceId={() => (dragFixture ? 'drag-tab-' : 'tab-') + (++id)}
          store={createLocalTabStore()} storeKey={storeKey} initialTabs={initialTabs}/>}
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
    writeFileSync(join(work, 'input.css'), `@import "./hudsonkit/styles/bundle.css";
      @source "./electron-src/renderer";`);
    const css = Bun.spawnSync([join(root, 'node_modules/.bin/tailwindcss'), '-i', 'input.css', '-o', 'style.css'], { cwd: work });
    assert.equal(css.exitCode, 0, css.stderr.toString());
    // Both the guest bridge and the renderer must exercise this checkout,
    // even if the published package or local dist is absent or out of date.
    const source: BunPlugin = {
      name: 'hudsonkit-source',
      setup(build) {
        build.onResolve({ filter: /^hudsonkit\/browser$/ }, () => ({ path: join(root, 'packages/web/hudsonkit/src/browser.ts') }));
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
    const scenarios = process.argv.includes('--tab-window-recovery')
      ? ['interrupt', 'restore', 'verify'].map(phase => ['--tab-window-recovery=' + phase])
      : [process.argv.slice(3).filter(arg => arg === '--tab-windows')];
    for (const args of scenarios) {
      const result = join(work, 'result');
      rmSync(result, { force: true });
      const run = Bun.spawnSync([
        '/usr/bin/open', '-n', '-g', '-j', '-W', bundle, '--args', join(work, 'smoke-workspace.cjs'),
        '--user-data-dir=' + join(work, 'profile'), '--disable-background-networking', '--no-first-run', ...args,
      ], { timeout: 45_000 });
      assert.equal(run.exitCode, 0, run.stderr.toString());
      const report = readFileSync(result, 'utf8');
      assert(report.startsWith('PASS '), report);
      console.log(report);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function smoke() {
  const { app, BrowserWindow, Menu, dialog, session } = await import('electron');
  const { createHudsonBridge } = await import('../src/bridge');
  const { installHudsonMenu, TAB_PANEL_MENU_COMMANDS, TAB_SHELL_MENU_COMMANDS } = await import('../src/menu');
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
  setTimeout(() => fail('timeout'), 37_000).unref();
  app.setActivationPolicy('prohibited');
  app.on('activate', () => fail('Unexpected activation'));
  const profile = join(work, 'profile');
  mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setAppLogsPath(profile);
  await app.whenReady();
  const bridge = createHudsonBridge();
  function hiddenWindow(options: Electron.BrowserWindowConstructorOptions = {}) {
    const win = new BrowserWindow({
      show: false, focusable: false, skipTaskbar: true, width: 1250, height: 850,
      webPreferences: {
        offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webviewTag: true, preload: join(work, 'preload-entry.cjs'),
      },
      ...options,
    });
    win.on('show', () => fail('Window became visible'));
    win.on('focus', () => fail('Window took focus'));
    win.webContents.on('console-message', (details) => { if (details.level === 'error') logs.push(details.message); });
    bridge.attach(win.webContents);
    installGuests(win, bridge);
    return win;
  }
  const recovery = process.argv.find(arg => arg.startsWith('--tab-window-recovery='))?.split('=')[1];
  const tabWindowSmoke = recovery || process.argv.includes('--tab-windows');
  const win = tabWindowSmoke
    ? hiddenWindow({ x: 24, y: 100, width: 680, height: 480, frame: false })
    : hiddenWindow();
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('file:') }));
  if (tabWindowSmoke) {
    await smokeTabWindows(win, hiddenWindow, bridge, work, (value) => { stage = value; }, recovery);
    assert.deepEqual(logs, []);
    if (recovery === 'interrupt' || recovery === 'restore') {
      writeFileSync(join(work, 'result'), 'PASS Electron ' + process.versions.electron + (recovery === 'interrupt'
        ? ' interrupted with both durable copies'
        : ' restored identity, bounds, selection, focus, draft and terminal, then interrupted at dock-back'));
      process.kill(process.pid, 'SIGKILL');
      return;
    }
    bridge.dispose();
    if (recovery) {
      finish('PASS Electron ' + process.versions.electron + ' relaunched without stale windows and reloaded one renderer without duplicate tabs');
      return;
    }
    finish('PASS Electron ' + process.versions.electron + ' hidden tab windows, captured drag tear-off and round trip, hover cues, rejection and Escape, dock-back and native close, draft reload and terminal reconnect');
    return;
  }
  const page = session.fromPartition('persist:hudson-browser');
  page.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('https://example.test/') }));
  page.protocol.handle('https', (req) => {
    const title = new URL(req.url).pathname === '/' ? 'Start' : 'Docs';
    return new Response('<!doctype html><title>' + title + '</title><input id=entry value=sample>', { headers: { 'Content-Type': 'text/html' } });
  });
  const browser = installBrowser({ bridge });
  wc.debugger.attach('1.3');
  const js = (code: string) => wc.executeJavaScript(code);
  const settle = () => js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  async function waitFor(condition: string, contents = wc) {
    for (let i = 0; i < 150; i++) {
      if (await contents.executeJavaScript(condition)) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error('Timed out waiting for ' + condition);
  }
  async function key(text: string, modifiers = 0) {
    const special: Record<string, number> = { Escape: 27, Enter: 13, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type, modifiers, key: text, code: text === ',' ? 'Comma' : special[text] ? text : 'Key' + text.toUpperCase(),
        windowsVirtualKeyCode: text === ',' ? 188 : special[text] ?? text.toUpperCase().charCodeAt(0),
        text: type === 'keyDown' && !modifiers && !special[text] ? text : '',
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

  // This window cannot receive system accelerators while hidden. Drive the
  // actual Electron menu callbacks, preload and bridge, then check the page
  // shortcuts separately with Chromium keyboard events.
  const meta = 4;
  const shift = 8;
  const control = 2;
  const alt = 1;
  const dialogSelector = 'document.querySelector("[role=dialog]")';
  const active = 'document.activeElement';
  const options = 'document.querySelectorAll("[role=option]")';
  const inPalette = active + '.matches("[role=combobox]")';
  const inSettings = active + '.closest("[data-hudson-settings]") !== null';
  const editor = active + '.id === "notes"';
  const query = async (text: string) => {
    await wc.debugger.sendCommand('Input.insertText', { text });
    await settle();
  };
  const click = async (target: string) => {
    const { x, y, width, height } = await js(target + '.getBoundingClientRect().toJSON()');
    for (const type of ['mousePressed', 'mouseReleased']) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, x: x + width / 2, y: y + height / 2, button: 'left', clickCount: 1,
      });
    }
    await settle();
  };
  stage = 'TabShell legacy palette shortcut and nested tab switcher';
  let hostActions = 0;
  const installMenu = (withPanels = true) => installHudsonMenu({
    bridge, tabCommands: withPanels ? [...TAB_SHELL_MENU_COMMANDS, ...TAB_PANEL_MENU_COMMANDS] : TAB_SHELL_MENU_COMMANDS,
    menus: [{ label: 'Tools', submenu: [{ label: 'Host action', accelerator: 'Cmd+Shift+B', click: () => { hostActions++; } }] }],
    onQuitCompletely: () => fail('Unexpected quit'),
  });
  installMenu();
  await load('commands');
  await js('document.querySelector("#notes").focus()');
  await query('opening line');
  await js('document.querySelector("#notes").setSelectionRange(2, 6)');
  await key('k', meta);
  await waitFor(inPalette);
  await query('switch tab');
  assert.equal(await js(options + '.length'), 1);
  await key('Enter');
  await waitFor(dialogSelector + '?.getAttribute("aria-label") === "Search tabs"');
  await key('Escape');
  await waitFor(editor);
  assert.deepEqual(await js('[document.activeElement.selectionStart, document.activeElement.selectionEnd]'), [2, 6]);

  const menuItems = () => Menu.getApplicationMenu()?.items.flatMap(i => i.submenu?.items ?? []) ?? [];
  const nativeItem = (accelerator: string) => menuItems().find(i => i.accelerator === accelerator);
  const trigger = (accelerator: string, target = win) => {
    const item = nativeItem(accelerator);
    assert(item, 'Missing menu command ' + accelerator);
    item.click(item, target, { triggeredByAccelerator: true });
  };
  const invoke = async (accelerator: string) => {
    trigger(accelerator);
    await waitFor(accelerator === 'Cmd+,' ? inSettings : inPalette);
    await settle();
  };
  stage = 'native menu palette and wrapped selection';
  await invoke('Cmd+Shift+P');
  await key('ArrowUp');
  assert.equal(await js('Array.from(' + options + ').at(-1)?.getAttribute("aria-selected")'), 'true');
  await key('ArrowDown');
  assert.equal(await js(options + '[0]?.getAttribute("aria-selected")'), 'true');
  await key('Escape');
  await waitFor(editor);

  stage = 'native menu search to browser address, then Escape to the embedded web page';
  await invoke('Cmd+P');
  await query('browser');
  assert.equal(await js(options + '.length'), 1);
  await key('Enter');
  await waitFor('window.pageTitle === "Start"');
  await waitFor(active + '.getAttribute("aria-label") === "Address"');
  await settle();
  await query('unfinished address');
  await js('document.activeElement.setSelectionRange(1, 7, "backward")');
  await invoke('Cmd+P');
  bridge.send('browser.find', undefined, wc);
  await settle();
  assert.equal(await js(inPalette), true);
  assert.equal(await js('document.querySelector("[role=search]") === null'), true);
  await key('Escape');
  await waitFor(active + '.getAttribute("aria-label") === "Address"');
  await settle();
  const checkAddressEdit = async () => {
    const selection = await js('[document.activeElement.value, document.activeElement.selectionStart, document.activeElement.selectionEnd, document.activeElement.selectionDirection]');
    assert.deepEqual(selection, ['unfinished address', 1, 7, 'backward']);
  };
  await checkAddressEdit();

  stage = 'settings suspends the address edit and blocks browser commands';
  await invoke('Cmd+,');
  bridge.send('browser.find', undefined, wc);
  trigger('CmdOrCtrl+W');
  await settle();
  assert.equal(await js('tabs.current.tabs.length'), 3);
  assert.equal(await js(inSettings), true);
  assert.equal(await js('document.querySelector("[role=search]") === null'), true);
  await key('Escape');
  await waitFor(active + '.getAttribute("aria-label") === "Address"');
  await checkAddressEdit();

  stage = 'clicking the toolbar palette keeps the in-progress address and selection';
  await click(`document.querySelector('button[aria-label^="Command palette"]')`);
  await waitFor(inPalette);
  await key('Escape');
  assert.equal(await js(active + '.getAttribute("aria-label")'), 'Address');
  await checkAddressEdit();

  stage = 'return to the embedded web page';
  const guest = 'document.querySelector("webview")';
  await js(guest + '.focus()');
  await waitFor(active + ' === ' + guest);
  await js(guest + '.executeJavaScript("entry.focus(); entry.setSelectionRange(1, 3)")');
  await invoke('Cmd+Shift+P');
  await key('Escape');
  await waitFor(active + ' === ' + guest);
  assert.deepEqual(await js(guest + '.executeJavaScript("[document.activeElement.id, entry.selectionStart, entry.selectionEnd]")'), ['entry', 1, 3]);

  stage = 'native menu search to xterm, Escape back to live input, then select Notes';
  await invoke('Cmd+P');
  await query('shell');
  await key('Enter');
  await waitFor('window.term && sent.some(f => f.type === "session:init")');
  await js('sockets[0].receive({type:"session:ready", sessionId:"shell", reconnectToken:"proof"})');
  await waitFor(active + '.classList.contains("xterm-helper-textarea")');
  await invoke('Cmd+P');
  await key('Escape');
  await key('q');
  assert.equal(await typed(), 'q');
  await key('p', control);
  assert.equal(await typed(), 'q' + String.fromCharCode(16));
  assert.equal(await js(dialogSelector), null);
  await invoke('Cmd+P');
  await query('notes');
  await key('Enter');
  await waitFor(editor);
  await key('x');
  assert.equal(await js('document.activeElement.value'), 'opxg line');

  stage = 'Enter on an existing browser tab resumes the loaded guest';
  await invoke('Cmd+P');
  await query('start');
  await key('Enter');
  await waitFor(active + ' === ' + guest);
  assert.equal(await js(guest + '.executeJavaScript("document.activeElement.id")'), 'entry');

  stage = 'settings from a browser guest, live appearance and named theme';
  const second = hiddenWindow();
  await second.loadFile(join(work, 'index.html'), { search: 'commands' });
  await waitFor('window.tabs?.current?.tabs.length === 3', second.webContents);
  trigger('Cmd+,', second);
  await waitFor(inSettings, second.webContents);
  assert.equal(await js(active + ' === ' + guest), true);
  await invoke('Cmd+,');
  const field = (label: string) => `document.querySelector('[data-hudson-settings] [aria-label="${label}"]')`;
  const action = (label: string) => `Array.from(document.querySelectorAll('[data-hudson-settings] button')).find(b => b.textContent.trim() === '${label}')`;
  const select = async (label: string, value: string) => {
    await js(`${field(label)}.value = '${value}'; ${field(label)}.dispatchEvent(new Event('change', { bubbles: true }))`);
    await settle();
  };
  const appearance = async (label: string) => {
    await click(field(label));
    await waitFor(field(label) + '.getAttribute("aria-pressed") === "true"');
    await settle();
  };
  const mode = 'document.documentElement.dataset.hudsonTheme';
  const template = 'document.documentElement.dataset.hudsonTemplate';
  const color = 'getComputedStyle(' + dialogSelector + ').backgroundColor';
  await appearance('Light');
  assert.equal(await js(mode), 'light');
  const light = await js(color);
  await appearance('Dark');
  assert.equal(await js(mode), 'dark');
  const dark = await js(color);
  assert.notEqual(light, dark);
  await select('Theme', 'editorial');
  assert.equal(await js(template), 'editorial');
  assert.notEqual(await js(color), dark);
  await appearance('System');
  for (const value of ['dark', 'light']) {
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    await waitFor(mode + ' === "' + value + '"');
  }
  await appearance('Dark');

  stage = 'reject duplicate keys and a conflicting host menu accelerator';
  const editKey = async (label: string, value: string) => {
    await js(field(label + ' key') + '.focus()');
    await query(value);
  };
  await select('Search tabs modifiers', 'Mod+Shift+');
  await waitFor('document.querySelector("[data-hudson-settings] [role=alert]") !== null');
  assert.equal(await js(action('Apply shortcuts') + '.getAttribute("aria-disabled")'), 'true');
  await editKey('Command palette', 'b');
  await editKey('Search tabs', 'l');
  await click(action('Apply shortcuts'));
  await waitFor('document.querySelector("[data-hudson-settings] [role=alert]")?.textContent.includes("application menu")');
  assert(nativeItem('Cmd+P') && nativeItem('Cmd+Shift+P'));
  assert.equal(await js('localStorage.getItem("hudson.workspaceShortcuts.v1")'), null);
  stage = 'apply both shortcuts and keep host menu actions';
  await editKey('Command palette', 'k');
  await click(action('Apply shortcuts'));
  await waitFor('JSON.parse(localStorage.getItem("hudson.workspaceShortcuts.v1"))?.["tabs.switch"] === "Mod+Shift+L"');
  assert(!nativeItem('Cmd+P') && !nativeItem('Cmd+Shift+P'));
  assert(nativeItem('Cmd+Shift+L') && nativeItem('Cmd+Shift+K'));
  for (const accelerator of ['Cmd+Alt+S', 'Cmd+Alt+L', 'Cmd+Alt+U']) {
    assert.equal(menuItems().filter(item => item.accelerator === accelerator).length, 1, accelerator);
  }
  assert(menuItems().some(item => item.role?.toLowerCase() === 'toggledevtools'));
  assert.equal(await js(inSettings), true);
  trigger('Cmd+Shift+B');
  assert.equal(hostActions, 1);
  assert.equal(nativeItem('CmdOrCtrl+Alt+Q')?.label, 'Quit Completely');
  stage = 'second window reflects live appearance, template and both shortcuts';
  await waitFor(field('Search tabs key') + '.value === "L"', second.webContents);
  assert.equal(await second.webContents.executeJavaScript(field('Command palette key') + '.value'), 'K');
  assert.equal(await second.webContents.executeJavaScript(mode), 'dark');
  assert.equal(await second.webContents.executeJavaScript(template), 'editorial');
  await key('Escape');
  await waitFor(active + ' === ' + guest);
  stage = 'rebound command palette opens Settings and returns to the guest';
  await invoke('Cmd+Shift+K');
  assert.equal(await js(dialogSelector + '.getAttribute("aria-label")'), 'Command palette');
  await query('settings');
  await key('Enter');
  await waitFor(inSettings);
  await key('Escape');
  await waitFor(active + ' === ' + guest);

  stage = 'recreate a default menu and reload the renderer with persisted theme and bindings';
  installMenu();
  assert(nativeItem('Cmd+P') && nativeItem('Cmd+Shift+P'));
  await load('commands');
  assert.equal(await js(mode), 'dark');
  assert.equal(await js(template), 'editorial');
  await js('document.querySelector("#notes").focus()');
  await invoke('Cmd+Shift+L');
  assert.equal(await js(dialogSelector + '.getAttribute("aria-label")'), 'Search tabs');
  await key('Escape');
  await waitFor(editor);
  await invoke('Cmd+,');
  assert.equal(await js(field('Command palette key') + '.value'), 'K');
  assert.equal(await js(field('Search tabs key') + '.value'), 'L');
  await click(action('Reset shortcuts'));
  await waitFor(field('Search tabs key') + '.value === "P"');
  await waitFor(field('Search tabs key') + '.value === "P"', second.webContents);
  second.destroy();
  assert(!nativeItem('Cmd+Shift+K') && !nativeItem('Cmd+Shift+L'));
  assert(nativeItem('Cmd+P') && nativeItem('Cmd+Shift+P'));
  assert.equal(await js(template), 'editorial');
  assert.equal(await js(mode), 'dark');
  await key('Escape');
  await waitFor(editor);

  stage = 'page keyboard shortcuts without a native bridge';
  await load('page');
  await js('document.querySelector("#notes").focus()');
  await key(',', meta);
  await waitFor(inSettings);
  await key('Escape');
  await waitFor(editor);
  await key('P', shift | meta);
  await waitFor(dialogSelector + '?.getAttribute("aria-label") === "Command palette"');
  await key('Escape');
  await waitFor(editor);
  await key('p', meta);
  await waitFor(dialogSelector + '?.getAttribute("aria-label") === "Search tabs"');
  await key('Escape');
  await waitFor(editor);

  const panel = (id: string) => `document.querySelector('[data-workspace-panel="${id}"]')`;
  const toggle = (id: string) => `document.querySelector('[data-panel-toggle="${id}"]')`;
  const separator = (label: string) => `document.querySelector('[role="separator"][aria-label="Resize ${label}"]')`;
  const visible = (id: string) => `!!${panel(id)}?.getClientRects().length`;
  const expectPanel = (id: string, open: boolean) => waitFor(`${visible(id)} === ${open}`);
  const size = async (label: string) => Number(await js(separator(label) + '.getAttribute("aria-valuenow")'));
  const panelSizes = () => Promise.all(['Sidebar', 'Inspector', 'Bottom Panel'].map(size));

  const expectPanelMenu = async (enabled: boolean) => {
    for (let i = 0; i < 150; i++) {
      const menu = Menu.getApplicationMenu();
      if (TAB_PANEL_MENU_COMMANDS.every(({ command }) => menu?.getMenuItemById(command)?.enabled === enabled)) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error('Panel menu did not become ' + (enabled ? 'enabled' : 'disabled'));
  };

  stage = 'page panel shortcut fallback with a native Tabs menu that omits panels';
  installMenu(false);
  await load('panels');
  await expectPanel('sidebar', true);
  await expectPanel('inspector', false);
  await expectPanel('bottom', false);
  await js('document.querySelector("#notes").focus()');
  await key('u', meta | alt);
  await expectPanel('bottom', true);
  await waitFor(editor);
  await key('u', meta | alt);
  await expectPanel('bottom', false);

  stage = 'native panel commands keep the editor and selection in place';
  installMenu();
  await load('panels');
  await expectPanelMenu(true);
  await js('window.note = document.querySelector("#notes"); note.focus()');
  await query('panel fixture draft');
  await js('note.setSelectionRange(2, 8, "backward")');
  // A macOS window with the panel menu leaves these accelerators to AppKit.
  await key('l', meta | alt);
  assert.equal(await js(visible('inspector')), false);
  trigger('Cmd+Alt+S');
  await expectPanel('sidebar', false);
  trigger('Cmd+Alt+S');
  await expectPanel('sidebar', true);
  trigger('Cmd+Alt+L');
  await expectPanel('inspector', true);
  trigger('Cmd+Alt+U');
  await expectPanel('bottom', true);
  assert.equal(await js(active + ' === window.note'), true);
  assert.deepEqual(await js('[note.value, note.selectionStart, note.selectionEnd, note.selectionDirection]'), ['panel fixture draft', 2, 8, 'backward']);
  assert.deepEqual(await panelSizes(), [220, 280, 210]);

  stage = 'panel command palette restores editor focus';
  await invoke('Cmd+Shift+P');
  await expectPanelMenu(false);
  await query('toggle sidebar');
  await waitFor(options + '.length === 1');
  await key('Enter');
  await expectPanel('sidebar', false);
  await waitFor(editor);
  await expectPanelMenu(true);
  assert.deepEqual(await js('[note.selectionStart, note.selectionEnd, note.selectionDirection]'), [2, 8, 'backward']);
  trigger('Cmd+Alt+S');
  await expectPanel('sidebar', true);

  stage = 'resize three panels by keyboard and pointer';
  await js(separator('Sidebar') + '.focus()');
  await key('ArrowRight');
  assert(await size('Sidebar') > 220);
  const inspectorRect = await js(separator('Inspector') + '.getBoundingClientRect().toJSON()');
  const x = inspectorRect.x + inspectorRect.width / 2;
  const y = inspectorRect.y + inspectorRect.height / 2;
  const hit = await js(`document.elementFromPoint(${x}, ${y})?.closest('[role="separator"]')?.ariaLabel`);
  assert.equal(hit, 'Resize Inspector', JSON.stringify(inspectorRect));
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await settle();
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 43, y, button: 'left', buttons: 1 });
  await waitFor(separator('Inspector') + '?.getAttribute("aria-valuenow") === "323"');
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x - 43, y, button: 'left', buttons: 0, clickCount: 1 });
  await settle();
  assert.equal(await size('Inspector'), 323);
  await js(separator('Bottom Panel') + '.focus()');
  await key('ArrowUp');
  assert(await size('Bottom Panel') > 210);
  const customSizes = await panelSizes();
  assert.equal(await js('document.querySelector("#notes") === note && note.value === "panel fixture draft"'), true);
  await click(toggle('inspector'));
  await expectPanel('inspector', false);
  await js('note.focus(); tabs.current.flush()');

  stage = 'reload panel sizes and visibility alongside the draft';
  await load('panels');
  await expectPanelMenu(true);
  await expectPanel('sidebar', true);
  await expectPanel('inspector', false);
  await expectPanel('bottom', true);
  assert.equal(await js('document.querySelector("#notes").value'), 'panel fixture draft');
  await click(toggle('inspector'));
  await expectPanel('inspector', true);
  assert.deepEqual(await panelSizes(), customSizes);

  stage = 'fit a compact shell and restore its panel preferences on expansion';
  await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width: 330, height: 185, deviceScaleFactor: 1, mobile: false,
  });
  for (const id of ['sidebar', 'inspector', 'bottom']) await expectPanel(id, false);
  assert(await js('document.querySelector("#notes").offsetWidth') > 0);
  await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
  for (const id of ['sidebar', 'inspector', 'bottom']) await expectPanel(id, true);
  assert.deepEqual(await panelSizes(), customSizes);

  stage = 'menu toggle and size reset preserve a loaded browser guest';
  await invoke('Cmd+P');
  await query('browser');
  await key('Enter');
  await waitFor('window.pageTitle === "Start"');
  await js(guest + '.focus()');
  await waitFor(active + ' === ' + guest);
  await js(guest + '.executeJavaScript("entry.focus(); entry.value = \'live guest\'; entry.setSelectionRange(1, 3)")');
  const guestId = await js(guest + '.getWebContentsId()');
  trigger('Cmd+Alt+L');
  await expectPanel('inspector', false);
  const reset = menuItems().find(item => item.label === 'Reset Panel Sizes');
  assert(reset);
  reset.click(reset, win, {});
  await waitFor(separator('Sidebar') + '?.getAttribute("aria-valuenow") === "220"');
  assert.equal(await size('Bottom Panel'), 210);
  await expectPanel('inspector', false);
  assert.equal(await js(active + ' === ' + guest), true);
  assert.equal(await js(guest + '.getWebContentsId()'), guestId);
  assert.deepEqual(await js(guest + '.executeJavaScript("[document.activeElement.id, entry.value, entry.selectionStart, entry.selectionEnd]")'), ['entry', 'live guest', 1, 3]);
  trigger('Cmd+Alt+L');
  await expectPanel('inspector', true);
  assert.deepEqual(await panelSizes(), [220, 280, 210]);

  stage = 'prepare live browser, editor and terminal for tab drags';
  await load('drag');
  await waitFor('window.pageTitle === "Start"');
  await js('document.querySelector("[aria-label=Address]").focus()');
  await query(destination);
  await js('document.querySelector("[aria-label=Address]").form.requestSubmit()');
  await waitFor('window.pageTitle === "Docs"');
  await waitFor('!!snapshot()?.layout');
  const { id: mainGroup } = await js('snapshot().layout.root');
  const mainTabs = `[data-tab-group="${mainGroup}"] [role="tab"]`;
  const browserTab = 'drag-tab-1';
  const notesTab = 'drag-tab-2';
  const shellTab = 'drag-tab-3';
  const tabSelector = (id: string) => `[role="tab"][data-tab-id="${id}"]`;
  const dockTarget = (dock: 'right' | 'bottom') => `[data-tab-dock-target="${dock}"]`;
  const dockedTab = (dock: 'right' | 'bottom', id: string) => `[data-dock="${dock}"] ${tabSelector(id)}`;
  const groupTarget = `[data-tab-drop-group="${mainGroup}"]`;
  const insertMarker = '[data-tab-insert-marker]';
  const element = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
  const checkMainOrder = async (expected: string[]) => {
    const tabs = await js(`Array.from(document.querySelectorAll(${JSON.stringify(mainTabs)}), el => el.dataset.tabId)`);
    assert.deepEqual(tabs, expected);
    await waitFor(`snapshot()?.layout.root.tabs?.join(",") === ${JSON.stringify(expected.join(','))}`);
  };

  await js('window.dragGuest = ' + guest);
  const dragGuestId = await js('dragGuest.getWebContentsId()');
  await js('dragGuest.executeJavaScript("entry.focus(); entry.value = \'drag guest\'; entry.setSelectionRange(2, 7)")');
  await click(element(tabSelector(notesTab)));
  await waitFor('!!document.querySelector("#notes")?.offsetWidth');
  await js('window.dragNote = document.querySelector("#notes"); dragNote.focus()');
  await query('drag editor draft');
  await js('dragNote.setSelectionRange(1, 6)');
  await click(element(tabSelector(shellTab)));
  await waitFor('window.term && sent.some(f => f.type === "session:init")');
  await js('sockets[0].receive({type:"session:ready", sessionId:"live", reconnectToken:"proof"})');
  await js('window.dragTerm = term; window.dragSocket = sockets[0]; new Promise(r => term.write("drag marker", () => r(true)))');
  await click(element(tabSelector(browserTab)));

  // Intercept the native drag that these pointer events generate so Chromium
  // can deliver it inside the hidden renderer without starting an OS drag.
  await wc.debugger.sendCommand('Input.setInterceptDrags', { enabled: true });
  const point = async (selector: string, fraction: number) => {
    const { x, y, width, height } = await js(element(selector) + '.getBoundingClientRect().toJSON()');
    return { x: x + width * fraction, y: y + height / 2 };
  };
  async function drag(
    id: string, target: string, preview: string,
    { fraction = 0.5, cancel = false }: { fraction?: number; cancel?: boolean } = {},
  ) {
    const start = await point(tabSelector(id), 0.25);
    const intercepted = once(wc.debugger, 'message', { signal: AbortSignal.timeout(2000) });
    const left = { button: 'left', buttons: 1 };
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, ...left, clickCount: 1 });
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start, ...left, x: start.x + 16 });
    const [, method, params] = await intercepted;
    assert.equal(method, 'Input.dragIntercepted');
    await waitFor('!!' + element(target));
    const end = await point(target, fraction);
    const event = { ...end, data: params.data };
    await wc.debugger.sendCommand('Input.dispatchDragEvent', { type: 'dragEnter', ...event });
    await wc.debugger.sendCommand('Input.dispatchDragEvent', { type: 'dragOver', ...event });
    await waitFor('!!' + element(preview));
    await wc.debugger.sendCommand('Input.dispatchDragEvent', { type: cancel ? 'dragCancel' : 'drop', ...event });
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 });
    await waitFor('!' + element('[data-tab-dock-target], [data-tab-drop-preview], ' + insertMarker));
  }
  async function checkLiveTabs() {
    assert.equal(await js(guest + ' === dragGuest && dragGuest.getWebContentsId() === ' + dragGuestId), true);
    assert.deepEqual(await js('dragGuest.executeJavaScript("[entry.value, entry.selectionStart, entry.selectionEnd]")'), ['drag guest', 2, 7]);
    assert.deepEqual(await js('[document.querySelector("#notes") === dragNote, dragNote.value, dragNote.selectionStart, dragNote.selectionEnd]'), [true, 'drag editor draft', 1, 6]);
    assert.equal(await js('term === dragTerm && sockets.length === 1 && sockets[0] === dragSocket && dragSocket.readyState === WebSocket.OPEN'), true);
    assert.equal(await js('term.buffer.active.getLine(0).translateToString(true)'), 'drag marker');
  }
  async function dockLiveTabs() {
    await drag(browserTab, dockTarget('right'), dockTarget('right') + '[data-drop-active]');
    await waitFor('!!' + element(dockedTab('right', browserTab)));
    await drag(shellTab, dockTarget('bottom'), dockTarget('bottom') + '[data-drop-active]');
    await waitFor('!!' + element(dockedTab('bottom', shellTab)));
    await checkMainOrder([notesTab]);
  }

  stage = 'reorder tabs by dragging within the main strip';
  await drag(browserTab, tabSelector(shellTab), insertMarker, { fraction: 0.7 });
  await checkMainOrder([notesTab, shellTab, browserTab]);

  stage = 'drag live browser and terminal to the right and bottom docks';
  await dockLiveTabs();
  await checkLiveTabs();
  await js('term.focus()');
  await waitFor(active + '.classList.contains("xterm-helper-textarea")');
  await key('z');
  assert.equal(await typed(), 'z');
  await waitFor(`snapshot().layout.docks.bottom?.group.tabs[0] === "${shellTab}"`);
  const beforeCancel = await js('snapshot().layout');

  stage = 'cancel a native drag over a valid group drop target';
  const centerPreview = groupTarget + ' [data-tab-drop-preview="center"]';
  await drag(shellTab, groupTarget, centerPreview, { cancel: true });
  await checkMainOrder([notesTab]);
  assert.equal(await js('!!' + element(dockedTab('bottom', shellTab))), true);
  assert.deepEqual(await js('snapshot().layout'), beforeCancel);

  stage = 'drag both docked tabs back into the main group';
  await drag(shellTab, groupTarget, centerPreview);
  await drag(browserTab, tabSelector(notesTab), insertMarker, { fraction: 0.25 });
  await checkMainOrder([browserTab, notesTab, shellTab]);
  assert.equal(await js(element('[data-dock="right"], [data-dock="bottom"]')), null);
  await checkLiveTabs();

  stage = 'move a focused editor into a new dock and drag it back';
  await click(element(tabSelector(notesTab)));
  await js('dragNote.focus()');
  await waitFor(active + ' === dragNote');
  await js('window.dragNoteBlurred = false; dragNote.addEventListener("blur", () => window.dragNoteBlurred = true, { once: true })');
  await js(`tabs.current.move("${notesTab}", { dock: "right" })`);
  await waitFor('!!' + element(dockedTab('right', notesTab)));
  await settle();
  assert.equal(await js(active + ' === dragNote'), true);
  assert.equal(await js('dragNoteBlurred'), false);
  await checkLiveTabs();
  await drag(notesTab, tabSelector(shellTab), insertMarker, { fraction: 0.25 });
  await checkMainOrder([browserTab, notesTab, shellTab]);
  await waitFor(active + ' === dragNote');
  await checkLiveTabs();

  stage = 'persist pointer-driven tab placements and reload live content';
  await dockLiveTabs();
  await checkLiveTabs();
  await wc.debugger.sendCommand('Input.setInterceptDrags', { enabled: false });
  await waitFor(`snapshot().layout.docks.bottom?.group.tabs[0] === "${shellTab}"`);
  const draggedLayout = await js('snapshot().layout');
  await load('drag');
  await checkMainOrder([notesTab]);
  assert.equal(await js('!!' + element(dockedTab('right', browserTab))), true);
  assert.equal(await js('!!' + element(dockedTab('bottom', shellTab))), true);
  assert.deepEqual(await js('snapshot().layout'), draggedLayout);
  await waitFor('window.pageTitle === "Docs"');
  assert.equal(await js('document.querySelector("#notes").value'), 'drag editor draft');
  await reconnect();

  assert.deepEqual(logs, []);
  browser.dispose();
  bridge.dispose();
  finish('PASS Electron ' + process.versions.electron + ' workspace reload, splits, draft, address, terminal, recovery, command routing, tab search, live themes, shortcut conflicts, sync across windows, persistence/reset, panel resize/toggle/compact behavior, editor/guest focus, and pointer-driven tab reorder/dock/return/cancel');
}

async function smokeTabWindows(
  main: Electron.BrowserWindow,
  hiddenWindow: (options?: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow,
  bridge: import('../src/bridge').HudsonBridge,
  work: string,
  stage: (name: string) => void,
  recovery?: string,
) {
  const { installWorkspaceTabWindows } = await import('../src/main');
  const origin = main.getContentBounds();
  const homeURL = pathToFileURL(join(work, 'index.html'));
  homeURL.search = 'windows';
  const childURL = new URL(homeURL);
  // The detached window has the same trusted page, with one fewer registered app.
  childURL.hash = 'detached';
  const children: Electron.BrowserWindow[] = [];
  const recoveryDirectory = recovery ? join(work, 'window-index') : undefined;
  const windows = installWorkspaceTabWindows(bridge, {
    recoveryDirectory,
    openWindow() {
      const child = hiddenWindow({
        x: origin.x + origin.width + 24, y: origin.y, width: 680, height: 480, frame: false,
      });
      children.push(child);
      child.webContents.debugger.attach('1.3');
      void child.loadURL(childURL.href);
      return child;
    },
  });
  windows.attach(main, homeURL.href);
  main.webContents.debugger.attach('1.3');
  const run = (win: Electron.BrowserWindow, code: string) => win.webContents.executeJavaScript(code);
  async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error('Timed out waiting for ' + label);
  }
  const tabIds = 'tabs.current?.tabs.map(tab => tab.instanceId)';
  const order = (win: Electron.BrowserWindow, ids: string[]) => {
    const expected = JSON.stringify(ids);
    return waitFor(() => run(win, `JSON.stringify(${tabIds}) === ${JSON.stringify(expected)}`), 'tab order ' + expected);
  };
  const hasTab = (win: Electron.BrowserWindow, id: string) => run(win, `(${tabIds})?.includes(${JSON.stringify(id)})`);
  async function focus(win: Electron.BrowserWindow, id: string) {
    const match = `tab.instanceId === ${JSON.stringify(id)}`;
    await run(win, `tabs.current.focus(${JSON.stringify(id)})`);
    await waitFor(() => run(win, `tabs.current.tabs.some(tab => ${match} && tab.active)`), 'selected tab ' + id);
  }
  const tabSelector = (id: string) => `[role="tab"][data-tab-id="${id}"]`;
  const insertMarker = '[data-tab-insert-marker]';
  async function tabPoint(win: Electron.BrowserWindow, id: string) {
    return await run(win, `(() => {
      const r = document.querySelector(${JSON.stringify(tabSelector(id))}).getBoundingClientRect();
      return { x: Math.floor(r.left + r.width / 4), y: Math.floor(r.top + r.height / 2) };
    })()`) as { x: number; y: number };
  }
  const boundsPoint = async (win: Electron.BrowserWindow, id: string) => {
    const bounds = win.getContentBounds();
    const local = await tabPoint(win, id);
    return { x: bounds.x + local.x, y: bounds.y + local.y };
  };
  async function drag(
    source: Electron.BrowserWindow,
    id: string,
    screen: { x: number; y: number },
    { cancel = false, cue }: { cancel?: boolean; cue?: { window: Electron.BrowserWindow; before: string } } = {},
  ) {
    const { debugger: cdp } = source.webContents;
    const start = await tabPoint(source, id);
    const left = { button: 'left', buttons: 1, clickCount: 1 };
    await run(source, 'window.dragCapture = undefined; true');
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, ...left });
    for (const offset of [12, 20]) {
      await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start, ...left, x: start.x + offset });
    }
    await waitFor(() => run(source, '!!window.dragCapture?.target.hasPointerCapture(dragCapture.id)'), 'Chromium pointer capture');
    // Deliver screen-space input to the captured target without moving the system cursor.
    const bounds = source.getContentBounds();
    const position = {
      bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true,
      screenX: screen.x, screenY: screen.y, clientX: screen.x - bounds.x, clientY: screen.y - bounds.y,
    };
    const input = (type: 'pointermove' | 'pointerup', button: number, buttons: number) => run(source,
      `dragCapture.target.dispatchEvent(new PointerEvent('${type}', {
        ...${JSON.stringify(position)}, pointerId: dragCapture.id, button: ${button}, buttons: ${buttons},
      })); true`);
    const waitForCueClear = (win: Electron.BrowserWindow) => waitFor(
      () => run(win, `!document.querySelector(${JSON.stringify(insertMarker)})`), 'remote insertion cue to clear');
    await input('pointermove', -1, 1);
    if (cue) {
      const slot = `${insertMarker} + ${tabSelector(cue.before)}`;
      await waitFor(() => run(cue.window, `!!document.querySelector(${JSON.stringify(slot)})`),
                    'remote insertion cue before ' + cue.before);
    }
    if (cancel) {
      for (const type of ['keyDown', 'keyUp']) {
        await cdp.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
      if (cue) await waitForCueClear(cue.window);
    }
    await input('pointerup', 0, 0);
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...start, ...left, buttons: 0 });
    if (cue && !cancel) await waitForCueClear(cue.window);
  }
  async function note(win: Electron.BrowserWindow, value: string, selector = '#notes') {
    await waitFor(() => run(win, `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`), value);
  }
  async function command(win: Electron.BrowserWindow, id: string) {
    assert.equal(await run(win, `tabs.current.runCommand(${JSON.stringify(id)})`), true, id);
  }
  async function terminal(win: Electron.BrowserWindow, reconnect: boolean) {
    const type = reconnect ? 'session:reconnect' : 'session:init';
    await waitFor(() => run(win, `!!window.term && sent.some(frame => frame.type === '${type}')`), type);
    const requests = await run(win, "sent.filter(frame => frame.type === 'session:init' || frame.type === 'session:reconnect')");
    assert.equal(requests.filter((frame: {type: string}) => frame.type === type).length, 1);
    if (reconnect) {
      const last = requests.at(-1);
      assert.equal(last.type, 'session:reconnect');
      assert.equal(last.sessionId, 'window-live');
      assert.equal(last.reconnectToken, 'window-proof');
    }
    await run(win, `sockets.at(-1).receive({
      type:'session:ready', sessionId:'window-live', reconnectToken:'window-proof', closeToken:'window-close',
      capabilities: ['session:close'], reconnected:${reconnect},
    }); true`);
    await run(win, 'new Promise(resolve => term.write("live terminal", () => resolve(true)))');
  }

  const expected = join(work, 'expected.json');
  const draft = 'unsaved cross-window draft';
  const registeredId = "window.tabWindowReplies?.find(frame => frame.op === 'register')?.reply?.windowId";
  const ready = "window.tabWindowReplies?.some(frame => frame.op === 'ready')";
  if (recovery === 'restore' || recovery === 'verify') {
    stage('relaunch the interrupted workspace');
    const { notes, shell, privateNote, homeId, childId, bounds } = JSON.parse(readFileSync(expected, 'utf8'));
    await main.loadURL(homeURL.href);
    await waitFor(() => run(main, ready), 'repaired home');
    assert.equal(await run(main, registeredId), homeId);
    if (recovery === 'restore') {
      await order(main, [privateNote]);
      assert.equal(children.length, 1);
      const child = children[0];
      await waitFor(() => run(child, ready), 'recovered child');
      assert.equal(await run(child, registeredId), childId);
      assert.deepEqual(child.getNormalBounds(), bounds);
      await order(child, [notes, shell]);
      assert.equal(await run(child, 'tabs.current.tabs.find(tab => tab.active)?.instanceId'), notes);
      await note(child, draft);
      await waitFor(() => run(child, 'document.activeElement.id === "notes"'), 'restored draft focus');
      await focus(child, shell);
      await terminal(child, true);
      await focus(child, notes);
      stage('cancel app quit from the home renderer');
      const { app } = await import('electron');
      let closing = false;
      child.once('close', () => { closing = true; });
      await main.webContents.executeJavaScript('window.onbeforeunload = () => false; true', true);
      const veto = once(main.webContents, 'will-prevent-unload');
      app.quit();
      await veto;
      await new Promise(resolve => setImmediate(resolve));
      await run(main, 'window.onbeforeunload = null; true');
      if (closing) {
        await waitFor(() => children.length === 2, 'reopen child after quit veto');
        await waitFor(() => run(children[1], ready), 'reopened child ready');
        assert.equal(await run(children[1], registeredId), childId);
        await order(children[1], [notes, shell]);
      }
      stage('explicitly close the recovered child and return both tabs');
      const restored = children.at(-1)!;
      const closed = once(restored, 'closed');
      restored.close();
      await closed;
      const index = join(recoveryDirectory!, readdirSync(recoveryDirectory!).find(file => file.endsWith('.json'))!);
      const data = JSON.parse(readFileSync(index, 'utf8'));
      assert.deepEqual(data.windows, []);
      assert.deepEqual(data.retiredWindowIds, [childId]);
      assert.equal(data.owners[notes], homeId);
      assert.equal(data.owners[shell], homeId);
      // Kill the fixture immediately. No explicit flush or renderer round trip.
      return;
    } else {
      assert.equal(children.length, 0);
    }
    await order(main, [notes, shell, privateNote]);
    await focus(main, notes);
    await note(main, draft);
    stage('reload only the source while a committed copy is still in its store');
    await run(main, 'window.holdMoved = true');
    await command(main, 'tabs.detach');
    await waitFor(() => run(main, 'window.awaitingRelease'), 'source awaiting removal');
    await order(main, [notes, shell, privateNote]);
    assert.equal(children.length, 1);
    const owner = children[0];
    await note(owner, draft);
    await main.loadURL(homeURL.href);
    await waitFor(() => run(main, ready), 'reloaded home');
    assert.equal(await run(main, registeredId), homeId);
    await order(main, [shell, privateNote]);
    await order(owner, [notes]);
    await note(owner, draft);
    assert.equal(children.length, 1);
    windows.dispose();
    return;
  }

  stage('seed a workspace with a live terminal and an unsaved draft');
  await main.loadURL(homeURL.href);
  await waitFor(() => run(main, "tabs.current?.tabs.length === 3 && tabWindowReplies.some(frame => frame.op === 'ready')"),
                'initial workspace and tab-window bridge');
  const [notes, shell, privateNote] = await run(main, tabIds) as string[];
  await focus(main, shell);
  await terminal(main, false);
  await focus(main, notes);
  await note(main, '');
  await run(main, 'document.getElementById("notes").focus()');
  await main.webContents.debugger.sendCommand('Input.insertText', { text: draft });
  await note(main, draft);

  stage('cancel captured drag with Escape before detaching');
  const outside = { x: origin.x + origin.width + 16, y: origin.y + origin.height / 2 };
  await drag(main, shell, outside, { cancel: true });
  await order(main, [notes, shell, privateNote]);
  assert.equal(await run(main, "tabWindowReplies.some(frame => frame.op === 'move')"), false);
  assert.equal(children.length, 0);

  stage('tear off the terminal by dragging outside the window');
  await drag(main, shell, outside);
  await waitFor(() => children.length === 1, 'detached window');
  const child = children[0];
  await order(child, [shell]);
  await order(main, [notes, privateNote]);
  await terminal(child, true);
  assert.equal(await run(main, 'sockets[0].readyState'), 3);
  assert.equal(await run(main, "sent.some(frame => frame.type === 'session:close')"), false);

  const childSlot = await boundsPoint(child, shell);
  const childCue = { window: child, before: shell };
  stage('cancel a cross-window hover with Escape and clear the insertion cue');
  const moves = 'tabWindowReplies.filter(frame => frame.op === "move").length';
  await waitFor(() => run(main, `${moves} === 1`), 'terminal tear-off reply');
  const count = await run(main, moves);
  await drag(main, notes, childSlot, { cancel: true, cue: childCue });
  assert.equal(await run(main, moves), count);
  await order(main, [notes, privateNote]);
  await order(child, [shell]);

  stage('transfer the draft to the leading strip slot in the second window');
  if (recovery) await run(main, 'window.holdMoved = true');
  await drag(main, notes, childSlot, { cue: childCue });
  await order(child, [notes, shell]);
  if (recoveryDirectory) {
    stage('interrupt a committed move while the source still owns a second copy');
    await waitFor(() => run(main, 'window.awaitingRelease'), 'destination ACK');
    await order(main, [notes, privateNote]);
    await note(child, draft);
    const homeId = await run(main, registeredId);
    const childId = await run(child, registeredId);
    assert(homeId && childId && homeId !== childId);
    const { screen } = await import('electron');
    const area = screen.getPrimaryDisplay().workArea;
    child.setBounds({ x: area.x + 24, y: area.y + 32, width: 610, height: 410 });
    const bounds = child.getNormalBounds();
    const index = join(recoveryDirectory, readdirSync(recoveryDirectory).find(file => file.endsWith('.json'))!);
    await waitFor(() => {
      const data = JSON.parse(readFileSync(index, 'utf8'));
      return data.owners[notes] === childId && data.windows[0]?.bounds.width === bounds.width;
    }, 'durable destination ownership and geometry');
    const raw = readFileSync(index, 'utf8');
    assert(!raw.includes(draft) && !raw.includes('window-proof') && !raw.includes('window-close'));
    writeFileSync(expected, JSON.stringify({ notes, shell, privateNote, homeId, childId, bounds }));
    main.webContents.session.flushStorageData();
    // The session API schedules a Chromium storage flush without an acknowledgement.
    await new Promise(resolve => setTimeout(resolve, 500));
    return;
  }
  await order(main, [privateNote]);
  await note(child, draft);
  await note(main, 'private content', '#private-note');

  stage('reject a transfer to a window missing the app');
  await drag(main, privateNote, await boundsPoint(child, notes));
  await waitFor(() => run(main, "tabWindowReplies.some(frame => frame.op === 'move' && frame.reply.status === 'rejected')"),
                'private tab transfer rejection');
  await order(main, [privateNote]);
  await order(child, [notes, shell]);
  await note(main, 'private content', '#private-note');
  assert.equal(children.length, 1);

  stage('drag the same draft back to its original window');
  await drag(child, notes, await boundsPoint(main, privateNote), { cue: { window: main, before: privateNote } });
  await order(main, [notes, privateNote]);
  await order(child, [shell]);
  await note(main, draft);

  stage('return the live terminal on a native close request');
  child.close();
  await waitFor(() => child.isDestroyed(), 'detached native window to close');
  await waitFor(() => hasTab(main, shell), 'returned terminal');
  await focus(main, shell);
  await terminal(main, true);
  assert.equal(await run(main, "sent.some(frame => frame.type === 'session:close')"), false);

  stage('detach and dock back using tab commands');
  await focus(main, notes);
  await command(main, 'tabs.detach');
  await waitFor(() => children.length === 2, 'command-created window');
  const detached = children[1];
  await order(detached, [notes]);
  await note(detached, draft);
  await waitFor(async () => !(await hasTab(main, notes)), 'notes removed from the source after command detach');
  await command(detached, 'tabs.dock-back');
  await waitFor(() => detached.isDestroyed(), 'dock-back to close empty window');
  await waitFor(() => hasTab(main, notes), 'dock-back to restore draft');
  await focus(main, notes);
  await note(main, draft);
  assert.equal(await run(main, 'localStorage.getItem("fixture-closed-tab")'), null);
  const returned = await run(main, tabIds) as string[];
  assert.deepEqual([...returned].sort(), [notes, shell, privateNote].sort());
  await run(main, 'tabs.current.reopen(); tabs.current.flush(); true');
  await order(main, returned);

  stage('reload the persisted main window after the round trip');
  await main.loadURL(homeURL.href);
  await order(main, returned);
  await focus(main, notes);
  await note(main, draft);
  await focus(main, shell);
  await terminal(main, true);
  assert.equal(await run(main, "sent.some(frame => frame.type === 'session:init' || frame.type === 'session:close')"), false);
  windows.dispose();
}

if (process.versions.electron) void smoke();
else void launch();
