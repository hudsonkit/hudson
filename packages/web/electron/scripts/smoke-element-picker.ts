// macOS, from packages/web/electron with hudsonkit's JS built:
//   bun scripts/smoke-element-picker.ts /path/to/Electron.app
// Uses the supplied Electron bundle, a disposable profile and an offscreen
// webview. No network fixture, downloads, or visible application windows.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

async function launch() {
  const bundle = resolve(process.argv[2] || '.');
  assert(process.platform === 'darwin' && existsSync(join(bundle, 'Contents/MacOS/Electron')), 'Pass the path to Electron.app');
  const work = mkdtempSync(join(tmpdir(), 'hudson-picker-'));
  try {
    const entry = resolve(process.argv[1]);
    await Bun.build({
      entrypoints: [entry, resolve(dirname(entry), '../src/preload-entry.ts')],
      external: ['electron'], format: 'cjs', target: 'node', outdir: work, naming: '[name].cjs',
    });
    const run = Bun.spawnSync([
      '/usr/bin/open', '-n', '-g', '-j', '-W', bundle, '--args', join(work, 'smoke-element-picker.cjs'),
      '--user-data-dir=' + join(work, 'profile'), '--disable-background-networking', '--no-first-run',
    ], { timeout: 45_000 });
    assert.equal(run.exitCode, 0, run.stderr.toString());
    // Launch Services doesn't forward the application's exit status.
    const report = readFileSync(join(work, 'result'), 'utf8');
    assert(report.startsWith('PASS '), report);
    console.log(report);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function smoke() {
  const { app, BrowserWindow, dialog, session, webContents } = require('electron') as typeof import('electron');
  const { createHudsonBridge } = require('../src/bridge') as typeof import('../src/bridge');
  const { installGuests } = require('../src/guests') as typeof import('../src/guests');
  const { installBrowser } = require('../src/browser') as typeof import('../src/browser');
  const { GRAB_WORLD_ID } = require('../src/grab-script') as typeof import('../src/grab-script');

  const work = app.getAppPath();
  let stage = 'startup';
  function finish(message: string) {
    writeFileSync(join(work, 'result'), message);
    app.exit(message.startsWith('PASS ') ? 0 : 1);
  }
  const fail = (error: unknown) => finish(String(error instanceof Error ? error.stack : error));
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  dialog.showErrorBox = (title, text) => fail(title + ' ' + text);
  setTimeout(() => fail('Picker smoke timed out during ' + stage), 25_000).unref();
  app.setActivationPolicy('prohibited');
  app.on('activate', () => fail('Unexpected activation'));
  app.setAppLogsPath(app.getPath('userData'));
  await app.whenReady();

  const win = new BrowserWindow({
    show: false, focusable: false, skipTaskbar: true, width: 900, height: 600,
    webPreferences: {
      offscreen: true, backgroundThrottling: false, webviewTag: true, sandbox: true,
      contextIsolation: true, nodeIntegration: false, preload: join(work, 'preload-entry.cjs'),
    },
  });
  win.on('show', () => fail('Window became visible'));
  win.on('focus', () => fail('Window took focus'));
  const host = win.webContents;
  host.session.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('data:') }));
  const partition = 'persist:hudson-browser';
  const page = session.fromPartition(partition);
  const url = 'https://fixture.test/page?token=private#hash';
  const html = '<!doctype html><meta charset="utf-8"><style>*{margin:0}button{position:absolute;left:40px;top:60px;width:160px;height:48px}</style><button id="save" onclick="window.clicked=true">Save</button><input type="password" value="private">';
  page.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('https://fixture.test/') }));
  page.protocol.handle('https', () => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));

  const bridge = createHudsonBridge();
  bridge.attach(host);
  installGuests(win, bridge);
  const browser = installBrowser({ bridge });
  const shell = '<webview partition="' + partition + '" src="' + url + '" style="width:800px;height:500px"></webview>';
  stage = 'shell load';
  await host.loadURL('data:text/html,' + encodeURIComponent(shell));
  async function waitFor(label: string, condition: () => unknown) {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw Error('Timed out waiting for ' + label);
  }
  await waitFor('guest', () => browser.guests().length);
  const { guestId } = browser.guests()[0];
  const guest = webContents.fromId(guestId)!;
  await waitFor('fixture', () => !guest.isLoading() && guest.getURL() === url);
  guest.setBackgroundThrottling(false);
  guest.debugger.attach('1.3');
  const js = (code: string) => guest.executeJavaScript(code);
  async function active() {
    await waitFor('picker', () => guest.executeJavaScriptInIsolatedWorld(GRAB_WORLD_ID, [{ code: '!!window.__hudsonGrab' }]));
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  }
  const request = (op = 'element.pick') => host.executeJavaScript('window.__hudsonHost.request(' +
    JSON.stringify({ op: 'channel.request', channel: 'hudson.browser', body: { op, guestId } }) + ')');
  async function click(x: number, y: number) {
    const send = (type: string, buttons?: number) => guest.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, x, y, ...(buttons === undefined ? {} : { button: 'left', buttons, clickCount: 1 }),
    });
    await send('mouseMoved');
    await send('mousePressed', 1);
    await send('mouseReleased', 0);
  }
  async function press(key: 'Enter' | 'Escape') {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await guest.debugger.sendCommand('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 27,
      });
    }
  }
  async function pick(label: string, interact: () => Promise<unknown>) {
    stage = label;
    const pending = request();
    await active();
    await interact();
    return pending;
  }

  await js('document.querySelector("button").focus()');
  const picked = await pick('button', async () => {
    assert.equal(await js('!!(window.__hudsonHost || window.__hudsonGrab)'), false);
    await press('Enter');
    await click(100, 82);
  });
  assert.deepEqual(picked, {
    page: { url: 'https://fixture.test/page' },
    target: { tagName: 'button', selector: '#save', role: 'button', accessibleName: 'Save',
      rect: { x: 40, y: 60, width: 160, height: 48 } },
  });
  assert.equal(await js('!!window.clicked'), false);
  const field = await pick('password field', () => click(15, 8));
  assert.equal(field.target.tagName, 'input');
  assert(!JSON.stringify(field).includes('private'));

  stage = 'replacement';
  const old = request();
  await active();
  const next = request();
  assert.equal(await old, null);
  await active();
  await press('Escape');
  assert.equal(await next, null);
  assert.equal(await pick('explicit cancellation', () => request('grab.cancel')), null);

  // A focused subframe must not swallow Escape. A native modal is above the
  // regular page regardless of z-index and must not receive the click.
  await js('const frame = document.createElement("iframe"); document.body.append(frame); frame.contentWindow.focus()');
  assert.equal(await js('document.activeElement === frame'), true);
  assert.equal(await pick('focused frame', () => press('Escape')), null);
  const [x, y] = await js([
    'frame.remove()',
    'const dialog = document.createElement("dialog")',
    'dialog.style.cssText = "margin:auto;width:250px;height:200px"',
    'document.body.append(dialog)',
    'dialog.append(document.querySelector("button"))',
    'dialog.showModal()',
    'const r = document.querySelector("button").getBoundingClientRect()',
    '[r.x + 12, r.y + 12]',
  ].join(';'));
  const modal = await pick('modal', () => click(x, y));
  assert.equal(modal.target.selector, '#save');
  assert.equal(await js('!!window.clicked'), false);

  assert.equal(await pick('hash change', () => js('location.hash = "new"')), null);
  assert.equal(await pick('navigation', () => guest.loadURL('https://fixture.test/new')), null);
  guest.debugger.detach();
  assert.equal(await pick('guest close', () => host.executeJavaScript('document.querySelector("webview").remove()')), null);
  assert(!win.isVisible() && !win.isFocused());
  browser.dispose();
  bridge.dispose();
  win.destroy();
  finish('PASS Electron ' + process.versions.electron + ' ' + JSON.stringify(picked));
}

if (process.versions.electron) void smoke();
else void launch();
