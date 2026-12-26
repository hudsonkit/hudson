// macOS, after bun install: bun scripts/smoke-terminal.ts /path/to/Electron.app
// Exercise real TabArea, TerminalRelay and xterm with Chromium input events.
// Only the relay transport is simulated. Never start a shell or show a window.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const fixture = `
import React, { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { TabArea } from './hudsonkit/workspace/tabs/TabArea';
import { useTab } from './hudsonkit/workspace/tabs/controller';
import { TerminalRelay } from './hudsonkit/components/TerminalRelay';
import { useTerminalRelay } from './hudsonkit/hooks/useTerminalRelay';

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
  const relay = useTerminalRelay({
    url: 'ws://fixture.test', sessionKey: location.search, agent: 'shell', autoConnect: true, lifecycle: 'managed',
    ...(location.search === '?key=observer' && { backend: 'tmux', tmuxSession: 'external', controlMode: 'observe' }),
  });
  return <TerminalRelay relay={relay} renderer="dom" imageUploadUrl={null} quiet onReady={term => window.term = term}/>;
}
function Content() {
  const { label } = useTab().params;
  return label === 'Shell' ? <Shell/> : <input id={label}/>;
}
const app = {
  id: 'fixture', name: 'Fixture', mode: 'panel', multiInstance: 'spawnable', tab: { sleeps: true },
  Provider: ({children}) => <>{children}</>, slots: { Content },
  hooks: { useCommands: () => [], useStatus: () => ({ label: 'READY', color: 'emerald' }) },
};
let id = 0;
window.tabs = createRef();
createRoot(document.getElementById('root')).render(
  <TabArea lifecycle={{ maxHiddenMounted: 0 }} ref={window.tabs} apps={[app]} newInstanceId={() => 'tab-' + (++id)}
    initialTabs={['Shell', 'Notes', 'Editor'].map(label => ({ appId: app.id, params: { label }, title: label }))}/>
);
`;

async function launch() {
  const bundle = resolve(process.argv[2] || '.');
  assert(process.platform === 'darwin' && existsSync(join(bundle, 'Contents/MacOS/Electron')), 'Pass the path to Electron.app');
  const entry = resolve(process.argv[1]);
  const root = resolve(dirname(entry), '../../../..');
  const work = mkdtempSync(join(tmpdir(), 'hudson-terminal-'));
  try {
    symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'), 'dir');
    symlinkSync(join(root, 'packages/web/hudsonkit/src'), join(work, 'hudsonkit'), 'dir');
    writeFileSync(join(work, 'fixture.tsx'), fixture);
    writeFileSync(join(work, 'index.html'), `<!doctype html><meta charset="utf-8">
      <link rel="stylesheet" href="style.css"><div id="root" style="width:1150px;height:780px"></div>
      <script src="fixture.js"></script>`);
    writeFileSync(join(work, 'input.css'), `@import "tailwindcss" source(none);
      @source "./hudsonkit/workspace/tabs"; @source "./hudsonkit/components/TerminalRelay.tsx";`);
    const css = Bun.spawnSync([join(root, 'node_modules/.bin/tailwindcss'), '-i', 'input.css', '-o', 'style.css'], { cwd: work });
    assert.equal(css.exitCode, 0, css.stderr.toString());
    await Bun.build({
      entrypoints: [join(work, 'fixture.tsx')], target: 'browser', outdir: work,
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    await Bun.build({
      entrypoints: [entry], external: ['electron'], format: 'cjs', target: 'node', outdir: work, naming: '[name].cjs',
    });
    const run = Bun.spawnSync([
      '/usr/bin/open', '-n', '-g', '-j', '-W', bundle, '--args', join(work, 'smoke-terminal.cjs'),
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
  const { app, BrowserWindow, dialog } = await import('electron');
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
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.on('show', () => fail('Window became visible'));
  win.on('focus', () => fail('Window took focus'));
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('file:') }));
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
  async function click(selector: string) {
    const [x, y] = await js(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return [Math.floor(r.x+r.width/2), Math.floor(r.y+r.height/2)];
    })()`);
    const send = (type: string, buttons?: number) => wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, x, y, ...(buttons === undefined ? {} : { button: 'left', buttons, clickCount: 1 }),
    });
    await send('mouseMoved');
    await send('mousePressed', 1);
    await send('mouseReleased', 0);
    await settle();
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
  const load = (key: string) => wc.loadFile(join(work, 'index.html'), { search: 'key=' + key });
  async function start(key: string) {
    await load(key);
    await waitFor('window.term && sent.some(f => f.type === "session:init")');
  }
  const receive = (frame: object) => js(`sockets[0].receive(${JSON.stringify(frame)})`);
  const ready = { type: 'session:ready', sessionId: 'one', reconnectToken: 'proof', closeToken: 'first', capabilities: ['session:close'] };
  const frames = (type: string) => js(`sent.filter(f => f.type === "${type}")`);
  const typed = () => js('sent.filter(f => f.type === "terminal:input").map(f => f.data).join("")');
  const close = 'button[aria-label="Close Shell"]';

  stage = 'split editor and shell';
  await start('split');
  await js('window.tabs.current.move("tab-3","right")');
  await waitFor('!!document.querySelector("#Editor")?.offsetWidth');
  await settle();
  await click('#Editor');
  await key('d');

  stage = 'delayed connection must leave an editor alone';
  await receive(ready);
  await settle();
  await key('x');
  assert.equal(await js('document.activeElement.id'), 'Editor');
  assert.equal(await js('document.activeElement.value'), 'dx');
  assert.equal(await typed(), '');
  await click('.xterm');
  await key('a');
  assert.equal(await typed(), 'a');

  stage = 'hide under sleep pressure, keep grid, process and acknowledge output';
  await js('window.original = term; true');
  const grid = await js('[term.cols, term.rows]');
  const sizes = await frames('terminal:resize');
  await click('[role="tab"][aria-label="Notes"]');
  await click('#Notes');
  await key('n');
  assert.equal(await js('document.activeElement.value'), 'n');
  assert.equal(await js('document.querySelector(".xterm")?.offsetWidth'), 0);
  assert.deepEqual(await js('sockets.map(s => s.readyState)'), [1]);
  await receive({ type: 'terminal:data', data: 'hidden', seq: 1 });
  await waitFor('sent.some(f => f.type === "terminal:ack" && f.seq === 1)');
  assert.deepEqual(await js('[term.cols, term.rows]'), grid);
  assert.deepEqual(await frames('terminal:resize'), sizes);

  stage = 'reveal the same terminal and resume typing';
  await click('[role="tab"][aria-label="Shell"]');
  assert.equal(await js('original === term'), true);
  assert.equal(await js('term.buffer.active.getLine(0).translateToString(true)'), 'hidden');
  await key('b');
  assert.equal(await typed(), 'ab');
  assert.equal((await frames('session:init')).length, 1);
  assert.deepEqual(await js('sockets.map(s => s.readyState)'), [1]);

  stage = 'background close must preserve editor focus';
  await click('#Editor');
  await click(close);
  await key('y');
  assert.equal(await js('document.activeElement.id'), 'Editor');
  assert.equal(await js('document.activeElement.value'), 'dxy');
  assert.deepEqual(await frames('session:close'), [{ type: 'session:close' }]);
  assert.deepEqual(await js('sockets.map(s => s.readyState)'), [3]);

  stage = 'reload a live session without spawning a shell';
  await start('reload');
  await receive(ready);
  await settle();
  await load('reload');
  await waitFor('window.term && sent.some(f => f.type === "session:reconnect")');
  const [reconnect] = await frames('session:reconnect');
  assert.equal(reconnect.sessionId, 'one');
  assert.equal(reconnect.reconnectToken, 'proof');
  assert.deepEqual(await frames('session:init'), []);
  await receive({ ...ready, reconnected: true, closeToken: 'second' });
  await settle();

  stage = 'close the focused terminal and return focus to the next tab';
  await click('.xterm');
  await key('z');
  assert.equal(await typed(), 'z');
  await click(close);
  assert.equal(await js('document.activeElement.getAttribute("aria-label")'), 'Notes');
  assert.deepEqual(await frames('session:close'), [{ type: 'session:close' }]);

  stage = 'restoring a closed tab must not start a new process';
  await load('reload');
  await waitFor('!!window.term');
  await settle();
  assert.equal(await js('sockets.length'), 0);

  stage = 'close a hidden terminal after its socket drops without taking it over';
  await start('dropped');
  await receive(ready);
  await settle();
  await click('[role="tab"][aria-label="Notes"]');
  await js('sockets[0].close()');
  await settle();
  await click(close);
  assert.deepEqual(await frames('session:close'), [{ type: 'session:close', sessionId: 'one', closeToken: 'first' }]);
  assert.deepEqual(await frames('session:reconnect'), []);

  stage = 'close a read-only attachment without retiring the session';
  await start('observer');
  const [init] = await frames('session:init');
  assert.equal(init.controlMode, 'observe');
  assert.equal(init.tmuxSession, 'external');
  await receive({ type: 'session:ready', sessionId: 'external' });
  await settle();
  await click('.xterm');
  await key('q');
  assert.equal(await typed(), '');
  await click(close);
  assert.deepEqual(await frames('session:close'), []);
  assert.deepEqual(await js('sockets.map(s => s.readyState)'), [3]);
  assert.deepEqual(logs, []);
  finish('PASS Electron ' + process.versions.electron + ' split input, hide/reveal, reload, close, detach and focus');
}

if (process.versions.electron) void smoke();
else void launch();
