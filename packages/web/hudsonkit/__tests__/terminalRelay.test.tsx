import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { terminalThemeById, xtermThemeFor } from '../src/components/terminalThemes';
import { useTerminalRelay, type TerminalRelayHandle, type UseTerminalRelayOptions } from '../src/hooks/useTerminalRelay';
import {
  HUDSON_TERMINAL_VOICE_SUBMIT_EVENT,
  HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT,
  TerminalRelay,
  type TerminalRelayRef,
} from '../src/components/TerminalRelay';
import TerminalDrawer from '../src/components/overlays/TerminalDrawer';
import { TerminalPanel } from '../src/components/TerminalPanel';

interface MockTerminalInstance {
  cols: number;
  rows: number;
  options: Record<string, unknown>;
  writes: Array<{ data: string; callback?: () => void }>;
  dataHandler: ((data: string) => void) | null;
  disposed: boolean;
  focused: boolean;
  cleared: boolean;
}

interface MockAttachableAddon {
  _attachTerminal?: (terminal: MockTerminalInstance) => void;
}

const terminalMock = vi.hoisted((): {
  instances: MockTerminalInstance[];
  nextFitSize: { cols: number; rows: number };
  fitCalls: number;
} => ({
  instances: [],
  nextFitSize: { cols: 80, rows: 24 },
  fitCalls: 0,
}));

const resizeObserverMock = vi.hoisted((): { instances: MockResizeObserver[] } => ({
  instances: [],
}));

vi.mock('@xterm/xterm', () => {
  class Terminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    writes: Array<{ data: string; callback?: () => void }> = [];
    dataHandler: ((data: string) => void) | null = null;
    disposed = false;
    focused = false;
    cleared = false;

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      terminalMock.instances.push(this);
    }

    loadAddon(addon: MockAttachableAddon | null | undefined) {
      addon?._attachTerminal?.(this);
    }

    private textarea = document.createElement('textarea');
    open(container: HTMLElement) {
      this.textarea.className = 'xterm-helper-textarea';
      container.append(this.textarea);
    }

    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }

    attachCustomKeyEventHandler() {}

    onData(cb: (data: string) => void) {
      this.dataHandler = cb;
      return { dispose: () => { this.dataHandler = null; } };
    }

    write(data: string, callback?: () => void) {
      this.writes.push({ data, callback });
    }

    focus() {
      this.textarea.focus();
      this.focused = true;
    }

    clear() {
      this.cleared = true;
    }

    dispose() {
      this.textarea.remove();
      this.disposed = true;
    }
  }

  return { Terminal };
});

vi.mock('@xterm/addon-fit', () => {
  class FitAddon {
    terminal: MockTerminalInstance | null = null;

    _attachTerminal(terminal: MockTerminalInstance) {
      this.terminal = terminal;
    }

    proposeDimensions() {
      return { ...terminalMock.nextFitSize };
    }

    fit() {
      terminalMock.fitCalls += 1;
      if (this.terminal) {
        this.terminal.cols = terminalMock.nextFitSize.cols;
        this.terminal.rows = terminalMock.nextFitSize.rows;
      }
    }
  }

  return { FitAddon };
});

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class WebglAddon {
    onContextLoss() {}
    dispose() {}
  },
}));

class MockResizeObserver {
  callback: ResizeObserverCallback;
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    resizeObserverMock.instances.push(this);
  }

  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function createRelay(overrides: Partial<TerminalRelayHandle> = {}) {
  let outputHandler: Parameters<TerminalRelayHandle['onData']>[0] = null;
  const relay: TerminalRelayHandle = {
    status: 'connected',
    sessionId: 'session-1',
    error: null,
    exitCode: null,
    cwd: '~',
    controlMode: 'owner',
    setCwd: vi.fn(),
    onData: vi.fn((cb) => {
      outputHandler = cb;
    }),
    subscribeData: vi.fn(() => () => {}),
    sendInput: vi.fn(),
    sendLine: vi.fn(),
    resize: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    restart: vi.fn(),
    ...overrides,
  };

  return {
    relay,
    getOutputHandler: () => outputHandler,
  };
}

let rafQueue: FrameRequestCallback[] = [];

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: unknown[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    this.sent.push(JSON.parse(String(data)));
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new CloseEvent('close'));
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  message(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

function flushRaf() {
  const queue = rafQueue;
  rafQueue = [];
  act(() => {
    for (const cb of queue) cb(performance.now());
  });
}

function ackMessages(ws: MockWebSocket) {
  return ws.sent.filter((msg) => (
    typeof msg === 'object' &&
    msg !== null &&
    (msg as { type?: string }).type === 'terminal:ack'
  ));
}

/** Renders useTerminalRelay bare (no TerminalRelay component / xterm sink). */
function renderRelayHook(options: UseTerminalRelayOptions = {}) {
  const handleRef: { current: TerminalRelayHandle | null } = { current: null };
  function Harness() {
    // eslint-disable-next-line react-hooks/immutability -- test harness intentionally captures the hook's return value into an outer object so assertions can drive it; this is a test-only escape hatch, not app render logic
    handleRef.current = useTerminalRelay({
      url: 'ws://relay.test',
      healthUrl: 'http://relay.test/health',
      ...options,
    });
    return null;
  }
  const view = render(<Harness />);
  return { handleRef, ...view };
}

async function openSession(ws: MockWebSocket, sessionId: string) {
  act(() => {
    ws.open();
  });
  await waitFor(() => expect(ws.sent.length).toBeGreaterThan(0));
  act(() => {
    ws.message({ type: 'session:ready', sessionId });
  });
}

beforeEach(() => {
  terminalMock.instances.length = 0;
  terminalMock.nextFitSize = { cols: 80, rows: 24 };
  terminalMock.fitCalls = 0;
  resizeObserverMock.instances.length = 0;
  MockWebSocket.instances.length = 0;
  rafQueue = [];

  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.stubGlobal('WebSocket', MockWebSocket);
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = ((id: number) => {
    rafQueue[id - 1] = () => {};
  }) as typeof window.cancelAnimationFrame;

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    width: 320,
    height: 200,
    top: 0,
    left: 0,
    right: 320,
    bottom: 200,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function dictate(transcript: string) {
  act(() => {
    window.dispatchEvent(new CustomEvent(HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT, { detail: { transcript } }));
    window.dispatchEvent(new CustomEvent(HUDSON_TERMINAL_VOICE_SUBMIT_EVENT));
  });
}

describe('Terminal visibility and focus', () => {
  it('mounts once on first reveal and only drains output while hidden', async () => {
    const { relay, getOutputHandler } = createRelay();
    const ref = createRef<TerminalRelayRef>();
    const panel = (active: boolean) => (
      <TerminalPanel active={active}>
        <TerminalRelay ref={ref} relay={relay} renderer="dom" />
      </TerminalPanel>
    );
    const view = render(panel(false));
    expect(view.queryByRole('application', { hidden: true })).toBeNull();
    view.rerender(panel(true));
    const wrapper = view.getByRole('application');
    await waitFor(() => expect(getOutputHandler()).toBeTruthy());
    flushRaf();
    const terminal = terminalMock.instances[0];
    const observer = resizeObserverMock.instances.at(-1)!;
    vi.mocked(relay.resize).mockClear();
    terminalMock.nextFitSize = { cols: 2, rows: 1 };
    observer.trigger(); // A fit already queued when the tab goes away.
    view.rerender(panel(false));
    expect(wrapper).not.toBeVisible();
    expect(wrapper.closest('[inert]')).not.toBeNull();
    flushRaf();
    act(() => {
      ref.current?.fit();
      terminal.dataHandler?.('late input');
    });
    dictate('hidden');
    expect(relay.sendInput).not.toHaveBeenCalled();
    expect(relay.resize).not.toHaveBeenCalled();
    expect([terminal.cols, terminal.rows]).toEqual([80, 24]);
    expect(relay.disconnect).not.toHaveBeenCalled();
    const ack = vi.fn();
    act(() => getOutputHandler()?.('background output', ack));
    expect(terminal.writes[0]?.data).toBe('background output');
    terminal.writes[0].callback?.();
    expect(ack).toHaveBeenCalledOnce();

    terminalMock.nextFitSize = { cols: 112, rows: 36 };
    view.rerender(panel(true));
    flushRaf();
    expect(view.getByRole('application')).toBe(wrapper);
    expect(wrapper.closest('[inert]')).toBeNull();
    expect(terminalMock.instances).toHaveLength(1);
    expect(terminal.disposed).toBe(false);
    expect(relay.resize).toHaveBeenLastCalledWith(112, 36);
  });

  it('hands a live drawer the keyboard on reveal and returns it on close', async () => {
    const { relay } = createRelay();
    const fixture = (open: boolean) => (
      <>
        <input aria-label="Editor" />
        <TerminalDrawer isOpen={open} onClose={() => {}}>
          <TerminalPanel active><TerminalRelay relay={relay} renderer="dom" /></TerminalPanel>
        </TerminalDrawer>
      </>
    );
    const view = render(fixture(true));
    await waitFor(() => expect(view.getByRole('textbox', { name: '' })).toHaveFocus());
    const terminal = document.activeElement;
    view.rerender(fixture(false));
    const editor = view.getByLabelText('Editor');
    editor.focus();
    view.rerender(fixture(true));
    expect(terminal).toHaveFocus();
    view.rerender(fixture(false));
    expect(editor).toHaveFocus();
    expect(terminalMock.instances).toHaveLength(1);
  });

  it.each(['drawer', 'body', 'elsewhere'])('restores drawer focus only when appropriate (focus on %s)', (target) => {
    const fixture = (open: boolean) => (
      <>
        <input aria-label="Editor" />
        <input aria-label="Search" />
        <TerminalDrawer isOpen={open} onClose={() => {}}>
          <input aria-label="Shell" />
        </TerminalDrawer>
      </>
    );
    const view = render(fixture(false));
    const editor = view.getByLabelText('Editor');
    const search = view.getByLabelText('Search');
    editor.focus();
    view.rerender(fixture(true));
    const shell = view.getByLabelText('Shell');
    expect(shell.closest('[inert]')).toBeNull();
    shell.focus();
    if (target === 'body') shell.blur();
    if (target === 'elsewhere') search.focus();
    view.rerender(fixture(false));
    expect(shell.closest('[inert]')).not.toBeNull();
    expect(target === 'elsewhere' ? search : editor).toHaveFocus();
  });

  it('routes global dictation and submit to the focused terminal only', async () => {
    const left = createRelay().relay;
    const right = createRelay().relay;
    const split = (both: boolean) => (
      <>
        <TerminalRelay relay={left} renderer="dom" ariaLabel="Left" />
        {both && <TerminalRelay relay={right} renderer="dom" ariaLabel="Right" />}
      </>
    );
    const view = render(split(false));
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));
    view.rerender(split(true));
    await waitFor(() => expect(terminalMock.instances).toHaveLength(2));
    fireEvent.click(view.getByRole('application', { name: 'Right' }));
    dictate('right');
    fireEvent.click(view.getByRole('application', { name: 'Left' }));
    dictate('left');
    expect(vi.mocked(left.sendInput).mock.calls).toEqual([['left'], ['\r']]);
    expect(vi.mocked(right.sendInput).mock.calls).toEqual([['right'], ['\r']]);
  });

  it('discards queued dictation and submit when hidden before connection', async () => {
    const { relay } = createRelay({ status: 'disconnected', sessionId: null });
    const panel = (active: boolean, status: TerminalRelayHandle['status']) => (
      <TerminalPanel active={active}>
        <TerminalRelay relay={{ ...relay, status }} renderer="dom" quiet />
      </TerminalPanel>
    );
    const view = render(panel(true, 'disconnected'));
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));
    dictate('late');
    expect(relay.connect).toHaveBeenCalled();
    view.rerender(panel(false, 'connecting'));
    view.rerender(panel(true, 'connecting'));
    view.rerender(panel(true, 'connected'));
    flushRaf();
    expect(relay.sendInput).not.toHaveBeenCalled();
  });

  it('requires explicit start after restoring an ended shell even in quiet mode', async () => {
    const { relay } = createRelay({ status: 'disconnected', sessionId: null, ended: true });
    const view = render(<TerminalRelay relay={relay} renderer="dom" quiet />);
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));
    dictate('must not start');
    expect(relay.connect).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Start new shell' }));
    expect(relay.connect).toHaveBeenCalledOnce();
    view.rerender(<TerminalRelay relay={{ ...relay, ended: false, status: 'connected' }} renderer="dom" quiet />);
    expect(relay.sendInput).not.toHaveBeenCalled();
  });
});

describe('TerminalRelay', () => {
  it('sends terminal:ack only after xterm write when driven by useTerminalRelay', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));

    function Harness() {
      const relay = useTerminalRelay({
        url: 'ws://relay.test',
        healthUrl: 'http://relay.test/health',
        autoConnect: true,
      });
      return <TerminalRelay relay={relay} renderer="dom" />;
    }

    render(<Harness />);

    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];

    act(() => {
      ws.open();
    });

    await waitFor(() => expect(ws.sent).toContainEqual(expect.objectContaining({
      type: 'session:init',
      cols: 80,
      rows: 24,
      cwd: '~',
      clientCapabilities: ['terminal:ack'],
    })));

    act(() => {
      ws.message({ type: 'session:ready', sessionId: 'session-ack' });
    });

    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));
    act(() => {
      ws.message({ type: 'terminal:data', data: 'sequenced', seq: 7 });
    });

    const terminal = terminalMock.instances[0];
    await waitFor(() => expect(terminal.writes).toHaveLength(1));
    expect(ws.sent).not.toContainEqual({ type: 'terminal:ack', seq: 7 });

    act(() => {
      terminal.writes[0].callback?.();
      terminal.writes[0].callback?.();
    });

    expect(ws.sent.filter((msg) => (
      typeof msg === 'object' &&
      msg !== null &&
      (msg as { type?: string }).type === 'terminal:ack'
    ))).toEqual([{ type: 'terminal:ack', seq: 7 }]);
  });

  it('ACKs output only after xterm write callback and only once', async () => {
    const { relay, getOutputHandler } = createRelay();

    render(<TerminalRelay relay={relay} renderer="dom" />);

    await waitFor(() => expect(getOutputHandler()).toBeTruthy());
    const ack = vi.fn();

    act(() => {
      getOutputHandler()?.('hello', ack);
    });

    const terminal = terminalMock.instances[0];
    expect(terminal.writes).toHaveLength(1);
    expect(terminal.writes[0].data).toBe('hello');
    expect(ack).not.toHaveBeenCalled();

    act(() => {
      terminal.writes[0].callback?.();
      terminal.writes[0].callback?.();
    });

    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('sends voice transcripts without a drawer ancestor by default', async () => {
    const { relay } = createRelay();
    render(<TerminalRelay relay={relay} renderer="dom" />);
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));

    act(() => {
      window.dispatchEvent(new CustomEvent(HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT, {
        detail: { transcript: 'echo hello', submit: true },
      }));
    });

    expect(relay.sendInput).toHaveBeenCalledWith('echo hello\r');
  });

  it('requires the configured voiceVisibilityScope ancestor when provided', async () => {
    const { relay } = createRelay();
    render(
      <TerminalRelay relay={relay} renderer="dom" voiceVisibilityScope='[data-voice-scope="here"]' />,
    );
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));

    act(() => {
      window.dispatchEvent(new CustomEvent(HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT, {
        detail: { transcript: 'echo blocked', submit: true },
      }));
    });

    expect(relay.sendInput).not.toHaveBeenCalled();
    expect(relay.connect).not.toHaveBeenCalled();
  });

  it('keeps voice working for terminals hosted inside TerminalDrawer', async () => {
    const { relay } = createRelay();
    render(
      <TerminalDrawer isOpen onClose={() => {}}>
        <TerminalRelay relay={relay} renderer="dom" />
      </TerminalDrawer>,
    );
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));

    act(() => {
      window.dispatchEvent(new CustomEvent(HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT, {
        detail: { transcript: 'ls', submit: true },
      }));
    });

    expect(relay.sendInput).toHaveBeenCalledWith('ls\r');
  });

  it('blocks voice, image paste upload, and drop upload in read-only / observe mode', async () => {
    // The default voice scope requires no ancestor, so the transcript event
    // reaches the handler and this exercises the readOnly gate itself.
    const file = new File(['img'], 'image.png', { type: 'image/png' });
    const fetchSpy = vi.fn().mockResolvedValue({ json: async () => ({ path: '/tmp/image.png' }) });
    vi.stubGlobal('fetch', fetchSpy);
    const { relay } = createRelay({ status: 'disconnected', controlMode: 'observe' });

    const { getByRole } = render(<TerminalRelay relay={relay} renderer="dom" />);
    const wrapper = getByRole('application');

    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));
    expect(wrapper).toHaveAttribute('data-readonly', 'true');

    act(() => {
      window.dispatchEvent(new CustomEvent(HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT, {
        detail: { transcript: 'echo nope', submit: true },
      }));
    });

    expect(relay.connect).not.toHaveBeenCalled();
    expect(relay.sendInput).not.toHaveBeenCalled();

    fireEvent.paste(wrapper, {
      clipboardData: {
        items: [{ type: 'image/png', getAsFile: () => file }],
      },
    });

    fireEvent.dragEnter(wrapper, { dataTransfer: { types: ['Files'] } });
    fireEvent.drop(wrapper, { dataTransfer: { files: [file] } });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(relay.sendInput).not.toHaveBeenCalled();
  });

  it('disables image paste/drop uploads entirely when imageUploadUrl is null', async () => {
    const file = new File(['img'], 'image.png', { type: 'image/png' });
    const fetchSpy = vi.fn().mockResolvedValue({ json: async () => ({ path: '/tmp/image.png' }) });
    vi.stubGlobal('fetch', fetchSpy);
    const { relay } = createRelay();

    const { getByRole } = render(
      <TerminalRelay relay={relay} renderer="dom" imageUploadUrl={null} />,
    );
    const wrapper = getByRole('application');

    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));

    fireEvent.paste(wrapper, {
      clipboardData: {
        items: [{ type: 'image/png', getAsFile: () => file }],
      },
    });

    fireEvent.dragEnter(wrapper, { dataTransfer: { types: ['Files'] } });
    fireEvent.drop(wrapper, { dataTransfer: { files: [file] } });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(relay.sendInput).not.toHaveBeenCalled();
  });

  it('dedupes/coalesces resize observer fits and exposes imperative fit()', async () => {
    const ref = createRef<TerminalRelayRef>();
    const { relay } = createRelay();

    render(<TerminalRelay ref={ref} relay={relay} renderer="dom" />);

    await waitFor(() => expect(relay.resize).toHaveBeenCalledTimes(1));
    expect(relay.resize).toHaveBeenLastCalledWith(80, 24);
    await waitFor(() => expect(resizeObserverMock.instances).toHaveLength(1));

    const observer = resizeObserverMock.instances[0] as MockResizeObserver;

    act(() => {
      observer.trigger();
      observer.trigger();
    });
    flushRaf();
    expect(relay.resize).toHaveBeenCalledTimes(1);

    terminalMock.nextFitSize = { cols: 100, rows: 30 };
    act(() => {
      observer.trigger();
      observer.trigger();
    });
    flushRaf();
    expect(relay.resize).toHaveBeenCalledTimes(2);
    expect(relay.resize).toHaveBeenLastCalledWith(100, 30);

    let sameDims: { cols: number; rows: number } | null = null;
    act(() => {
      sameDims = ref.current?.fit() ?? null;
    });
    expect(sameDims).toEqual({ cols: 100, rows: 30 });
    expect(relay.resize).toHaveBeenCalledTimes(2);

    terminalMock.nextFitSize = { cols: 120, rows: 40 };
    let nextDims: { cols: number; rows: number } | null = null;
    act(() => {
      nextDims = ref.current?.fit() ?? null;
    });
    expect(nextDims).toEqual({ cols: 120, rows: 40 });
    expect(relay.resize).toHaveBeenCalledTimes(3);
    expect(relay.resize).toHaveBeenLastCalledWith(120, 40);
  });

  it('does not recreate xterm when readOnly changes', async () => {
    const { relay } = createRelay();
    const { rerender } = render(<TerminalRelay relay={relay} renderer="dom" readOnly={false} />);

    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));
    const terminal = terminalMock.instances[0];

    rerender(<TerminalRelay relay={relay} renderer="dom" readOnly />);

    expect(terminalMock.instances).toHaveLength(1);
    expect(terminal.disposed).toBe(false);

    act(() => {
      terminal.dataHandler?.('blocked');
    });

    expect(relay.sendInput).not.toHaveBeenCalled();
  });

  it('connects after the start-service delay when still mounted', async () => {
    const { relay } = createRelay({ status: 'error', error: 'Relay service is not running' });
    const onStartService = vi.fn().mockResolvedValue(true);
    const { getByText } = render(
      <TerminalRelay relay={relay} renderer="dom" onStartService={onStartService} />,
    );
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));

    await act(async () => {
      fireEvent.click(getByText('Start Service'));
    });
    expect(onStartService).toHaveBeenCalledTimes(1);
    expect(relay.connect).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(relay.connect).toHaveBeenCalledTimes(1);
  });

  it('does not connect when unmounted during the start-service delay', async () => {
    const { relay } = createRelay({ status: 'error', error: 'Relay service is not running' });
    const onStartService = vi.fn().mockResolvedValue(true);
    const { getByText, unmount } = render(
      <TerminalRelay relay={relay} renderer="dom" onStartService={onStartService} />,
    );
    await waitFor(() => expect(terminalMock.instances).toHaveLength(1));

    // Resolve onStartService fully so the reconnect timer is armed, then
    // unmount inside the 500ms window.
    await act(async () => {
      fireEvent.click(getByText('Start Service'));
    });
    expect(onStartService).toHaveBeenCalledTimes(1);

    unmount();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(relay.connect).not.toHaveBeenCalled();
  });
});

describe('useTerminalRelay flow control', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });

  it('drops acks from a previous socket/session generation after reconnect', async () => {
    const { handleRef } = renderRelayHook({ autoConnect: true });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws1 = MockWebSocket.instances[0];
    await openSession(ws1, 'session-a');

    // Sink that holds acks, simulating xterm writes still in flight.
    const heldAcks: Array<() => void> = [];
    act(() => {
      handleRef.current?.onData((_data, ack) => { heldAcks.push(ack); });
    });
    act(() => {
      ws1.message({ type: 'terminal:data', data: 'old chunk', seq: 5 });
    });
    expect(heldAcks).toHaveLength(1);

    // Reconnect before the old chunk's write completes.
    await act(async () => {
      handleRef.current?.connect();
    });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    const ws2 = MockWebSocket.instances[1];
    await openSession(ws2, 'session-b');

    // The stale write callback resolves now — its ack must not reach ws2,
    // where seq 5 would collide with the new session's seq-space.
    act(() => { heldAcks[0](); });
    expect(ackMessages(ws2)).toEqual([]);

    // Chunks from the new generation still ack normally.
    act(() => {
      ws2.message({ type: 'terminal:data', data: 'new chunk', seq: 1 });
    });
    expect(heldAcks).toHaveLength(2);
    act(() => { heldAcks[1](); });
    expect(ackMessages(ws2)).toEqual([{ type: 'terminal:ack', seq: 1 }]);
  });

  it('clears buffered output on session:exit', async () => {
    const { handleRef } = renderRelayHook({ autoConnect: true });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];
    await openSession(ws, 'session-exit');

    act(() => {
      ws.message({ type: 'terminal:data', data: 'stale output', seq: 3 });
      ws.message({ type: 'session:exit', exitCode: 0 });
    });

    const sink = vi.fn();
    act(() => { handleRef.current?.onData(sink); });
    expect(sink).not.toHaveBeenCalled();
  });

  it('clears buffered output on restart and still reconnects', async () => {
    const { handleRef } = renderRelayHook({ autoConnect: true });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];
    await openSession(ws, 'session-restart');

    act(() => {
      ws.message({ type: 'terminal:data', data: 'stale output', seq: 9 });
    });
    act(() => {
      handleRef.current?.restart();
    });

    const sink = vi.fn();
    act(() => { handleRef.current?.onData(sink); });
    expect(sink).not.toHaveBeenCalled();

    // The restart timer (200ms) still opens a fresh socket while mounted.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('does not open a socket when unmounted during the restart delay', async () => {
    const { handleRef, unmount } = renderRelayHook({ autoConnect: true });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];
    await openSession(ws, 'session-orphan');

    act(() => {
      handleRef.current?.restart();
    });
    unmount();

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('acks every buffered chunk even when the sink throws mid-flush', async () => {
    const { handleRef } = renderRelayHook({ autoConnect: true });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];
    await openSession(ws, 'session-throw');

    act(() => {
      ws.message({ type: 'terminal:data', data: 'one', seq: 1 });
      ws.message({ type: 'terminal:data', data: 'two', seq: 2 });
    });

    const sink = vi.fn(() => { throw new Error('sink exploded'); });
    act(() => { handleRef.current?.onData(sink); });

    expect(sink).toHaveBeenCalledTimes(2);
    expect(ackMessages(ws)).toEqual([
      { type: 'terminal:ack', seq: 1 },
      { type: 'terminal:ack', seq: 2 },
    ]);
  });

  it('treats a non-OK health response as relay down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    const { handleRef } = renderRelayHook();

    await act(async () => {
      handleRef.current?.connect();
    });

    expect(MockWebSocket.instances).toHaveLength(0);
    expect(handleRef.current?.status).toBe('error');
    expect(handleRef.current?.error).toBe('Relay service is not running');
  });
});

describe('TerminalRelay sizing and weight', () => {
  it('keeps an observer at the grid the relay accepted', async () => {
    let dimensionsHandler: ((cols: number, rows: number) => void) | null = null;
    const onDimensions = vi.fn((cb: ((cols: number, rows: number) => void) | null) => {
      dimensionsHandler = cb;
    });
    const ref = createRef<TerminalRelayRef>();
    const { relay } = createRelay({ controlMode: 'observe', onDimensions });

    render(<TerminalRelay ref={ref} relay={relay} renderer="dom" />);
    await waitFor(() => expect(dimensionsHandler).not.toBeNull());

    act(() => dimensionsHandler!(60, 20));
    const term = terminalMock.instances.at(-1)!;
    expect([term.cols, term.rows]).toEqual([60, 20]);

    // The container grows, but the observer stays on the accepted grid.
    terminalMock.nextFitSize = { cols: 140, rows: 50 };
    let dims: { cols: number; rows: number } | null = null;
    act(() => {
      dims = ref.current?.fit() ?? null;
    });
    expect(dims).toEqual({ cols: 60, rows: 20 });
    expect([term.cols, term.rows]).toEqual([60, 20]);
  });

  it('passes fontWeight to xterm and updates it in place', async () => {
    const { relay } = createRelay();
    const { rerender } = render(<TerminalRelay relay={relay} renderer="dom" fontWeight={300} />);
    await waitFor(() => expect(terminalMock.instances.length).toBeGreaterThan(0));
    const term = terminalMock.instances.at(-1)!;
    expect(term.options.fontWeight).toBe(300);

    rerender(<TerminalRelay relay={relay} renderer="dom" />);
    await waitFor(() => expect(term.options.fontWeight).toBe('normal'));
  });

  it('draws with a named Hudson theme and falls back to colorScheme', async () => {
    const { relay } = createRelay();
    const { rerender } = render(<TerminalRelay relay={relay} renderer="dom" themeId="jade-night" />);
    await waitFor(() => expect(terminalMock.instances.length).toBeGreaterThan(0));
    const term = terminalMock.instances.at(-1)!;
    const jade = terminalThemeById('jade-night')!;
    expect(term.options.theme).toEqual(xtermThemeFor(jade));
    expect((term.options.theme as Record<string, string>).brightWhite).toBe(jade.ansi[15]);

    rerender(<TerminalRelay relay={relay} renderer="dom" themeId="blueprint" />);
    await waitFor(() => expect((term.options.theme as Record<string, string>).background).toBe('#f3f8ff'));
    expect(term.options.minimumContrastRatio).toBe(4.5);

    rerender(<TerminalRelay relay={relay} renderer="dom" themeId="no-such-theme" colorScheme="dark" />);
    await waitFor(() => expect((term.options.theme as Record<string, string>).background).toBe('#091112'));
  });
});
