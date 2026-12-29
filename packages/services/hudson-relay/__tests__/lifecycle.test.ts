// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { WebSocket, type RawData } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destroy, sessions } from '../src/relay/session';
import type { ClientMessage, SessionInitMessage } from '../src/relay/types';
import { startServer } from '../src/server';

interface Ready {
  sessionId: string;
  reconnectToken: string;
  closeToken?: string;
  capabilities: string[];
}

describe.skipIf(!existsSync('/bin/sh'))('relay session lifecycle over loopback', () => {
  let server: ReturnType<typeof startServer>;
  let url: string;
  let home: string;
  const clients = new Set<WebSocket>();

  beforeEach(async () => {
    // No user login scripts, mux socket, or configured relay. Use a short path
    // for macOS's Unix domain socket limit.
    home = mkdtempSync('/tmp/hudson-relay-');
    const token = randomUUID();
    vi.stubEnv('HOME', home);
    vi.stubEnv('SHELL', '/bin/sh');
    vi.stubEnv('ENV', undefined);
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('TMUX_TMPDIR', home);
    vi.stubEnv('HUDSON_RELAY_TOKEN', token);
    vi.stubEnv('HUDSON_RELAY_MUX_TTL_MS', undefined);
    server = startServer(0, '127.0.0.1');
    await once(server, 'listening');
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}?token=${token}`;
  });

  afterEach(async () => {
    for (const ws of clients) ws.terminate();
    clients.clear();
    for (const id of sessions.keys()) destroy(id);
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function connect() {
    const ws = new WebSocket(url);
    clients.add(ws);
    await once(ws, 'open');
    return ws;
  }

  function send(ws: WebSocket, message: ClientMessage) {
    ws.send(JSON.stringify(message));
  }

  function ready(ws: WebSocket, message: ClientMessage): Promise<Ready> {
    return new Promise((resolve, reject) => {
      // A reconnect can replay terminal:data in the very same TCP read as ready.
      function receive(data: RawData) {
        const response = JSON.parse(data.toString());
        if (response.type === 'session:ready') resolve(response);
        else if (response.type === 'session:error' || response.type === 'session:expired') {
          reject(new Error(response.error ?? response.type));
        } else return;
        ws.off('message', receive);
      }
      ws.on('message', receive);
      send(ws, message);
    });
  }

  function start(ws: WebSocket, options: Partial<SessionInitMessage> = {}) {
    return ready(ws, { type: 'session:init', agent: 'shell', cwd: home, cols: 80, rows: 24, ...options });
  }

  // WebSocket control frames are ordered after our close request. Waiting for
  // pong tests a rejection without arbitrary timeouts.
  async function close(ws: WebSocket, orphan?: Pick<Ready, 'sessionId' | 'closeToken'>) {
    send(ws, { type: 'session:close', ...orphan });
    ws.ping();
    await once(ws, 'pong');
  }

  it('shuts down the local process on explicit close while connected', async () => {
    const ws = await connect();
    const { sessionId } = await start(ws);
    const pid = sessions.get(sessionId)!.pty.pid;
    await close(ws);
    expect(sessions.has(sessionId)).toBe(false);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  });

  it('requires current ownership, then kills the actual local shell on orphan close', async () => {
    const first = await connect();
    const { sessionId, reconnectToken, closeToken, capabilities } = await start(first);
    expect(capabilities).toContain('session:close');
    const session = sessions.get(sessionId)!;
    const pid = session.pty.pid;
    expect(process.kill(pid, 0)).toBe(true);

    const second = await connect();
    await expect(ready(second, {
      type: 'session:reconnect', sessionId, reconnectToken, controlMode: 'observe',
    })).rejects.toThrow('session:expired');
    await close(second);
    expect(sessions.get(sessionId)).toBe(session);
    const takeover = await ready(second, { type: 'session:reconnect', sessionId, reconnectToken });
    expect(takeover.closeToken).toBeTruthy();
    expect(takeover.closeToken).not.toBe(closeToken);
    const cleanup = await connect();
    await close(first); // Superseded socket.
    await close(cleanup, { sessionId, closeToken: takeover.closeToken }); // Still attached.
    expect(sessions.get(sessionId)).toBe(session);
    second.close();
    await vi.waitFor(() => expect(session.ws).toBeNull());
    await close(cleanup, { sessionId }); // Guessing an id.
    await close(cleanup, { sessionId, closeToken }); // Previous owner.
    expect(sessions.get(sessionId)).toBe(session);
    await close(cleanup, { sessionId, closeToken: takeover.closeToken });
    expect(sessions.has(sessionId)).toBe(false);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  });

  it('rejects close by observers', async () => {
    const ws = await connect();
    const { sessionId, closeToken } = await start(ws, { controlMode: 'observe' });
    expect(closeToken).toBeUndefined();
    await close(ws);
    expect(sessions.has(sessionId)).toBe(true);
  });

  it.skipIf(spawnSync('tmux', ['-V']).status !== 0)('only destroys the bridge to an external tmux session', async () => {
    const name = `test-${randomUUID()}`;
    const tmux = (...args: string[]) =>
      execFileSync('tmux', ['-f', '/dev/null', ...args], { env: process.env, encoding: 'utf8' }).trim();
    tmux('new-session', '-d', '-s', name, '/bin/sh');
    try {
      const attached = () => tmux('display-message', '-p', '-t', name, '#{session_attached}');
      const ws = await connect();
      const { sessionId } = await start(ws, { backend: 'tmux', tmuxSession: name });
      await vi.waitFor(() => expect(attached()).toBe('1'));
      await close(ws);
      expect(sessions.has(sessionId)).toBe(false);
      await vi.waitFor(() => expect(attached()).toBe('0'));
      tmux('has-session', '-t', name);
    } finally {
      tmux('kill-session', '-t', name);
    }
  });
});
