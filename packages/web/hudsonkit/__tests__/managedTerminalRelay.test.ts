import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useTerminalRelay,
  type TerminalRelayClientMessage,
  type TerminalRelayServerMessage,
  type UseTerminalRelayOptions,
} from '../src/hooks/useTerminalRelay';

const sockets: TestSocket[] = [];
const storageKey = 'hudson.relay.test';
const ready = { type: 'session:ready', sessionId: 'shell', reconnectToken: 'resume', closeToken: 'retire' } as const;

class TestSocket {
  static OPEN = 1;
  readyState = 0;
  sent: TerminalRelayClientMessage[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) { sockets.push(this); }
  open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
  close() { this.readyState = 3; this.onclose?.(); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(message: TerminalRelayServerMessage) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

async function mount(options: UseTerminalRelayOptions = {}) {
  const view = renderHook(() => useTerminalRelay({
    lifecycle: 'managed', sessionKey: 'test', autoConnect: true, agent: 'shell', ...options,
  }));
  await act(async () => {}); // Complete the health check.
  return view;
}

describe('managed terminal sessions', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    vi.stubGlobal('WebSocket', TestSocket);
  });

  afterEach(() => {
    cleanup();
    sockets.length = 0;
    localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('preserves the live socket across renders and detaches without killing on unmount', async () => {
    const pane = await mount();
    const ws = sockets[0]!;
    act(() => {
      ws.open();
      pane.result.current.sendLine('too early');
      ws.receive(ready);
    });
    pane.rerender();
    pane.result.current.sendLine('now');
    expect(ws.sent).toEqual([
      expect.objectContaining({ type: 'session:init' }),
      { type: 'terminal:input', data: 'now\r' },
    ]);
    pane.unmount();
    expect(ws.readyState).toBe(3);
    expect(ws.sent).toHaveLength(2);
    const restored = await mount();
    const next = sockets[1]!;
    act(() => {
      next.open();
      next.receive({ ...ready, reconnected: true, closeToken: 'new' });
      restored.result.current.close?.();
      restored.result.current.close?.();
    });
    expect(next.sent).toEqual([
      expect.objectContaining({ type: 'session:reconnect', sessionId: 'shell', reconnectToken: 'resume' }),
      { type: 'session:close' },
    ]);
    expect(next.readyState).toBe(3);
    expect(restored.result.current).toMatchObject({ ended: true, status: 'disconnected', sessionId: null });
    expect(sockets).toHaveLength(2);
  });

  it.each([0, 7])('waits for an explicit start after exit %i, even after reload', async exitCode => {
    const pane = await mount();
    const ws = sockets[0]!;
    act(() => {
      ws.open();
      ws.receive(ready);
      ws.receive({ type: 'session:exit', exitCode });
      ws.receive(ready); // A delayed callback must not restore ownership.
    });
    expect(pane.result.current).toMatchObject({
      ended: true, exitCode, sessionId: null, status: exitCode === 0 ? 'disconnected' : 'error',
    });
    pane.unmount();
    const restored = await mount();
    expect(restored.result.current.ended).toBe(true);
    expect(sockets).toHaveLength(1);
    await act(async () => restored.result.current.connect());
    const next = sockets[1]!;
    act(() => { next.open(); next.receive({ ...ready, sessionId: 'new' }); });
    expect(next.sent[0]?.type).toBe('session:init');
    expect(restored.result.current.ended).toBe(false);
  });

  it('does not silently replace a lost PTY when reconnect is refused', async () => {
    localStorage.setItem(storageKey, 'legacy-id');
    const { result } = await mount();
    const ws = sockets[0]!;
    act(() => { ws.open(); ws.receive({ type: 'session:expired' }); });
    expect(ws.sent.map(message => message.type)).toEqual(['session:reconnect']);
    expect(result.current.ended).toBe(true);
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({ ended: true });
  });

  it('does not spawn twice when activation or reload races the first ready', async () => {
    const pane = await mount();
    const ws = sockets[0]!;
    act(() => ws.open());
    await act(async () => pane.result.current.connect());
    expect(sockets).toHaveLength(1);
    pane.unmount();
    const restored = await mount();
    expect(restored.result.current.ended).toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it('requires an explicit start if the saved session is unreadable', async () => {
    localStorage.setItem(storageKey, '{"id":');
    const { result } = await mount();
    expect(result.current.ended).toBe(true);
    expect(sockets).toHaveLength(0);
  });

  it('never lets a late detach or close wipe a newer attachment or send it input', async () => {
    const { result } = await mount();
    const ws = sockets[0]!;
    const newer = JSON.stringify({ id: 'shell', reconnectToken: 'resume', closeToken: 'next' });
    act(() => {
      ws.open();
      ws.receive(ready);
      localStorage.setItem(storageKey, newer);
      ws.receive({ type: 'session:detached' });
      result.current.sendInput('ignored');
      result.current.close?.();
    });
    expect(result.current).toMatchObject({ status: 'disconnected', ended: true, sessionId: null });
    expect(ws.sent.map(message => message.type)).toEqual(['session:init']);
    expect(sockets).toHaveLength(1);
    expect(localStorage.getItem(storageKey)).toBe(newer);
  });

  it('keeps a restored session closable when the first health check fails', async () => {
    localStorage.setItem(storageKey, JSON.stringify({ id: 'shell', reconnectToken: 'resume', closeToken: 'retire' }));
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    const { result } = await mount();
    expect(result.current).toMatchObject({ sessionId: 'shell', status: 'error', ended: false });
    expect(sockets).toHaveLength(0);
    act(() => result.current.close?.());
    const oneShot = sockets[0]!;
    oneShot.open();
    expect(oneShot.sent).toEqual([{ type: 'session:close', sessionId: 'shell', closeToken: 'retire' }]);
    expect(result.current).toMatchObject({ sessionId: null, ended: true });
  });

  it('targets an orphan with its last close proof without reattaching', async () => {
    const { result } = await mount({ token: 'auth key' });
    const ws = sockets[0]!;
    act(() => { ws.open(); ws.receive(ready); ws.close(); result.current.close?.(); });
    const oneShot = sockets[1]!;
    oneShot.open();
    expect(oneShot.url).toContain('token=auth%20key');
    expect(oneShot.sent).toEqual([{ type: 'session:close', sessionId: 'shell', closeToken: 'retire' }]);
    expect(oneShot.readyState).toBe(3);
  });

  it('never sends write or close requests as an observer', async () => {
    const { result } = await mount({ controlMode: 'observe', backend: 'tmux', tmuxSession: 'example' });
    const ws = sockets[0]!;
    act(() => {
      ws.open();
      ws.receive(ready);
      result.current.sendInput('ignored');
      result.current.close?.();
    });
    expect(ws.sent.map(message => message.type)).toEqual(['session:init']);
    expect(ws.readyState).toBe(3);
    expect(sockets).toHaveLength(1);
  });

  it('closes in-flight init and cancels a scheduled restart without accepting a late ready', async () => {
    vi.useFakeTimers();
    const { result } = await mount();
    const ws = sockets[0]!;
    act(() => {
      ws.open();
      result.current.restart();
      ws.receive(ready);
      result.current.close?.();
      vi.advanceTimersByTime(250);
    });
    expect(ws.sent.map(message => message.type)).toEqual(['session:init', 'session:close']);
    expect(result.current.ended).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy auto-replacement and omits managed actions by default', async () => {
    localStorage.setItem(storageKey, 'legacy-id');
    const { result } = await mount({ lifecycle: undefined });
    const ws = sockets[0]!;
    act(() => { ws.open(); ws.receive({ type: 'session:expired' }); });
    expect(ws.sent.map(message => message.type)).toEqual(['session:reconnect', 'session:init']);
    expect(result.current.close).toBeUndefined();
    expect(result.current.ended).toBeUndefined();
  });
});
