// @hudsonkit/electron example: <webview> guests under the guest policy (HUD-016 §6).
//
//   bun run --cwd packages/web/electron build
//   bun run --cwd packages/web/electron example:guests
//
// The host page opens four guests: one that the policy allows, one on a
// partition outside `hudson-*`, one with a file: URL, and one that asks for its
// own preload. HUDSON_EXAMPLE_CHECK=/path/out.json checks the result, writes
// it and a screenshot, and quits.
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { app, webContents } from 'electron';
import { createHudsonBridge, createHudsonWindow, guestRegistry, quitWhenWindowsClose } from '../dist/main.js';

const check = process.env.HUDSON_EXAMPLE_CHECK;
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const pagePreload = new URL('./guests/page-preload.cjs', import.meta.url).href;

const guestHtml = `<!doctype html><title>Guest</title>
<body style="font:14px system-ui;background:#0f1a1f;color:#9fe3e8;padding:16px">A guest page</body>`;

const hostHtml = (origin) => `<!doctype html><title>Guests</title>
<style>body{margin:0;font:12px system-ui;background:#0a0b0d;color:#cfd8dc;display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:36px 8px 8px}
figure{margin:0}webview{width:100%;height:180px;border:1px solid #1f3a40}</style>
<figure><figcaption>allowed</figcaption><webview id="ok" partition="persist:hudson-example" src="${origin}/guest"></webview></figure>
<figure><figcaption>unknown partition</figcaption><webview id="badPartition" partition="persist:other" src="${origin}/guest"></webview></figure>
<figure><figcaption>file: URL</figcaption><webview id="badUrl" partition="hudson-example" src="${here('./guests.mjs').replace(/^/, 'file://')}"></webview></figure>
<figure><figcaption>asks for a preload</figcaption><webview id="preload" partition="hudson-example" preload="${pagePreload}" src="${origin}/guest"></webview></figure>
<script>
  window.__events = [];
  window.__hudsonHost.subscribe((e) => window.__events.push(e));
</script>`;

const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(req.url === '/guest' ? guestHtml : hostHtml(`http://127.0.0.1:${server.address().port}`));
});

app.setName('Hudson Guests');
const bridge = createHudsonBridge();
quitWhenWindowsClose();

app.whenReady().then(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const win = createHudsonWindow({ url, bridge, guests: { preload: here('./guests/guest-preload.cjs') } });
  win.on('closed', () => server.close());
  if (check) runCheck(win, url).catch((error) => {
    console.error('[example] check failed', error);
    app.exit(1);
  });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runCheck(win, url) {
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  await sleep(2000); // let the guests attach and load
  const page = (js) => win.webContents.executeJavaScript(js);
  const guestOf = async (id) => {
    const guestId = await page(`(() => { try { return document.getElementById(${JSON.stringify(id)}).getWebContentsId(); } catch { return null; } })()`);
    return guestId == null ? null : webContents.fromId(guestId) ?? null;
  };
  const inGuest = async (id, js) => {
    const guest = await guestOf(id);
    return guest ? guest.executeJavaScript(js) : null;
  };
  const probe = `({ url: location.href, mainPreload: window.__hudsonGuest?.preload ?? null, pagePreload: typeof window.__pagePreload !== 'undefined', node: typeof require !== 'undefined' || typeof process !== 'undefined' })`;

  const okId = await page(`document.getElementById('ok').getWebContentsId()`);
  const result = {
    url,
    webviewTag: await page(`typeof document.createElement('webview').getWebContentsId === 'function'`),
    ok: await inGuest('ok', probe),
    preload: await inGuest('preload', probe),
    badPartitionAttached: (await guestOf('badPartition')) !== null,
    badUrlAttached: (await guestOf('badUrl')) !== null,
    bind: await page(`window.__hudsonHost.request({ op: 'channel.request', channel: 'hudson.guests', body: { op: 'bind', guestId: ${okId}, instanceId: 'tab-1', appId: 'example' } })`),
    list: await page(`window.__hudsonHost.request({ op: 'channel.request', channel: 'hudson.guests', body: { op: 'list' } })`),
    registry: guestRegistry(win)?.list().map((g) => ({ guestId: g.guestId, instanceId: g.instanceId, partition: g.partition })),
    events: await page(`window.__events`),
  };
  const rejected = JSON.stringify(result.events).match(/"rejected"/g)?.length ?? 0;
  const reasons = [...JSON.stringify(result.events).matchAll(/"reason":"(\w+)"/g)].map((m) => m[1]).sort();
  result.rejectedReasons = reasons;
  result.pass =
    result.webviewTag === true &&
    result.ok?.mainPreload === 'main' && result.ok.node === false &&
    result.preload?.mainPreload === 'main' && result.preload.pagePreload === false &&
    result.badPartitionAttached === false &&
    result.badUrlAttached === false &&
    rejected === 2 && reasons.join() === 'partition,url' &&
    Array.isArray(result.list) && result.list.length === 2 &&
    result.list.some((g) => g.guestId === okId && g.instanceId === 'tab-1' && g.appId === 'example');

  const image = await win.webContents.capturePage();
  writeFileSync(check.replace(/\.json$/, '') + '.png', image.toPNG());
  writeFileSync(check, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  app.quit();
}
