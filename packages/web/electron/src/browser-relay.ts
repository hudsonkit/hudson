// ---------------------------------------------------------------------------
// The browser relay: how a host process (an agent runtime, an MCP server)
// drives browser guests without Electron's remote-debugging port.
//
// Electron is a UI, never a host (HUD-015 §13): the relay only carries CDP
// between a guest's debugger lease (browser.ts) and the process that asked
// for it. It listens on a Unix socket that only this user can open and writes
// the socket's path and a random token to `infoPath` (mode 0600). A client
// must say hello with the token before anything else. When a client goes
// away, every lease it held ends.
//
// Wire format: one JSON object per line, both ways (T3's DesktopBrowserChannel).
//
//   → { id, op: 'hello', token, name }            ← { id, ok, result: { version, app } }
//   → { id, op: 'targets' }                       ← [{ targetId, url, title?, instanceId, visible, driver }]
//   → { id, op: 'open', url }                     ← { targetId, url }
//   → { id, op: 'attach', targetId }              ← { targetId }
//   → { id, op: 'send', targetId, method, params?, sessionId? }  ← CDP result
//   → { id, op: 'detach', targetId }              ← null
//   → { id, op: 'capture', targetId, rect? }      ← { dataUrl, width, height, bytes }
//   ← { event: 'cdp', targetId, method, params, sessionId? }
//   ← { event: 'detached', targetId, reason }
//
// A target is a browser guest; its id is the guest's webContents id.
// ---------------------------------------------------------------------------
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { HudsonBrowserRect } from 'hudsonkit/bridge-protocol';
import type { HudsonBrowser, HudsonDebuggerLease } from './browser';
import { findGuest } from './guests';

export const HUDSON_BROWSER_RELAY_VERSION = 1;
/** A line longer than this closes the connection. */
const MAX_LINE = 16 * 1024 * 1024;

export interface HudsonBrowserRelayOptions {
  browser: HudsonBrowser;
  /** The Unix socket to listen on. Its folder is created with mode 0700. */
  socketPath: string;
  /** Where to write `{ version, socketPath, token, pid, app }` for clients, with mode 0600. */
  infoPath: string;
  /** The app's name, reported in `hello`. */
  app?: string;
}

export interface HudsonBrowserRelay {
  readonly socketPath: string;
  close(): Promise<void>;
}

export interface HudsonBrowserRelayInfo {
  version: number;
  socketPath: string;
  token: string;
  pid: number;
  app: string;
}

export function serveBrowserRelay(options: HudsonBrowserRelayOptions): Promise<HudsonBrowserRelay> {
  const { browser, socketPath, infoPath } = options;
  const app = options.app ?? 'hudson';
  const token = randomBytes(32).toString('hex');
  const sockets = new Set<Socket>();
  // sockaddr_un.sun_path: 104 bytes on macOS, 108 on Linux, with its NUL.
  if (Buffer.byteLength(socketPath) > 103) {
    return Promise.reject(new Error(`serveBrowserRelay: socket path is longer than 103 bytes: ${socketPath}`));
  }

  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  rmSync(socketPath, { force: true });

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    new RelayConnection(socket, browser, token, app).start();
    socket.once('close', () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      chmodSync(socketPath, 0o600);
      const info: HudsonBrowserRelayInfo = { version: HUDSON_BROWSER_RELAY_VERSION, socketPath, token, pid: process.pid, app };
      mkdirSync(dirname(infoPath), { recursive: true, mode: 0o700 });
      writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
      resolve({
        socketPath,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            rmSync(infoPath, { force: true });
            server.close(() => {
              rmSync(socketPath, { force: true });
              done();
            });
          }),
      });
    });
  });
}

function tokensMatch(given: unknown, token: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

class RelayConnection {
  private buffer = '';
  private name: string | null = null;
  private readonly leases = new Map<number, { lease: HudsonDebuggerLease; stop: Array<() => void> }>();

  constructor(
    private readonly socket: Socket,
    private readonly browser: HudsonBrowser,
    private readonly token: string,
    private readonly app: string,
  ) {}

  start(): void {
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > MAX_LINE) {
        this.socket.destroy();
        return;
      }
      let newline = this.buffer.indexOf('\n');
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) void this.handle(line);
        newline = this.buffer.indexOf('\n');
      }
    });
    this.socket.on('close', () => {
      for (const { lease } of this.leases.values()) lease.release();
      this.leases.clear();
    });
    this.socket.on('error', () => {});
  }

  private write(message: unknown): void {
    if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  private async handle(line: string): Promise<void> {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.socket.destroy();
      return;
    }
    const id = message.id;
    try {
      const result = await this.run(message);
      this.write({ id, ok: true, result: result ?? null });
    } catch (error) {
      this.write({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
      if (!this.name) this.socket.end();
    }
  }

  private target(value: unknown): number {
    if (typeof value !== 'number') throw new Error('targetId is required');
    if (!this.browser.guests().some((g) => g.guestId === value)) throw new Error(`No browser target ${value}`);
    return value;
  }

  private async run(m: Record<string, unknown>): Promise<unknown> {
    if (m.op === 'hello') {
      if (!tokensMatch(m.token, this.token)) throw new Error('Bad relay token');
      this.name = typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 80) : 'agent';
      return { version: HUDSON_BROWSER_RELAY_VERSION, app: this.app };
    }
    if (!this.name) throw new Error('Say hello with the relay token first');

    switch (m.op) {
      case 'targets': {
        const drivers = new Map(this.browser.drivers().map((d) => [d.guestId, d.driver]));
        return this.browser.guests().map((g) => ({
          targetId: g.guestId,
          url: g.url,
          title: findGuest(g.guestId)?.contents.getTitle() ?? '',
          instanceId: g.instanceId,
          visible: g.visible,
          driver: drivers.get(g.guestId) ?? null,
        }));
      }
      case 'open': {
        if (typeof m.url !== 'string') throw new Error('open needs url');
        const guest = await this.browser.open(m.url);
        return { targetId: guest.guestId, url: guest.url };
      }
      case 'attach': {
        const targetId = this.target(m.targetId);
        if (this.leases.has(targetId)) {
          if (typeof m.note === 'string') this.browser.setPipNote(targetId, m.note);
          return { targetId };
        }
        const lease = this.browser.attachDebugger(targetId, this.name, {
          pip: m.pip === false ? false : true,
          note: typeof m.note === 'string' ? m.note : undefined,
        });
        const stop = [
          lease.onEvent((method, params, sessionId) => this.write({ event: 'cdp', targetId, method, params, ...(sessionId ? { sessionId } : {}) })),
          lease.onEnd((reason) => {
            this.leases.delete(targetId);
            this.write({ event: 'detached', targetId, reason });
          }),
        ];
        this.leases.set(targetId, { lease, stop });
        return { targetId };
      }
      case 'note': {
        const targetId = this.target(m.targetId);
        this.browser.setPipNote(targetId, typeof m.text === 'string' ? m.text : null);
        return null;
      }
      case 'pip': {
        const targetId = this.target(m.targetId);
        if (m.open === false) return this.browser.closePip(targetId);
        return this.browser.openPip(targetId, {
          source: 'agent',
          note: typeof m.note === 'string' ? m.note : undefined,
        });
      }
      case 'send': {
        const targetId = this.target(m.targetId);
        const held = this.leases.get(targetId);
        if (!held) throw new Error(`Attach to target ${targetId} first`);
        if (typeof m.method !== 'string') throw new Error('send needs method');
        const params = m.params && typeof m.params === 'object' ? (m.params as Record<string, unknown>) : undefined;
        return held.lease.send(m.method, params, typeof m.sessionId === 'string' ? m.sessionId : undefined);
      }
      case 'detach': {
        const targetId = this.target(m.targetId);
        this.leases.get(targetId)?.lease.release();
        return null;
      }
      case 'capture':
        return this.browser.capture(this.target(m.targetId), m.rect as HudsonBrowserRect | undefined);
      default:
        throw new Error(`Unknown relay op ${String(m.op)}`);
    }
  }
}
