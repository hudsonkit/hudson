'use client';

import { useState, useRef, useCallback, useEffect } from 'react';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RelayStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
export type TerminalBackend = 'pty' | 'tmux' | 'zellij';
export type TerminalControlMode = 'owner' | 'takeover' | 'observe';
export type TerminalAgent = 'claude' | 'pi' | 'shell';

export const HUDSON_TERMINAL_CLIENT_CAPABILITIES = ['terminal:ack'] as const;

export interface TerminalFlowControlOptions {
  /** Max output to buffer before a renderer is attached. Dropped sequenced chunks are ACKed. */
  maxBufferedBytes?: number;
}

export interface TerminalSessionInitMessage {
  type: 'session:init';
  cols: number;
  rows: number;
  clientCapabilities?: string[];
  systemPrompt?: string;
  cwd?: string;
  workspaceFiles?: Record<string, string>;
  orphanTTL?: number;
  backend?: TerminalBackend;
  /** Client intent; older relays may ignore this until observe/takeover support lands server-side. */
  controlMode?: TerminalControlMode;
  tmuxSession?: string;
  zellijSession?: string;
  zellijSocketDir?: string;
  agent?: TerminalAgent;
  provider?: string;
  model?: string;
}

export interface TerminalSessionReconnectMessage {
  type: 'session:reconnect';
  sessionId: string;
  /** Ownership proof issued in session:ready. Relays refuse reconnects without it. */
  reconnectToken?: string;
  cols?: number;
  rows?: number;
  clientCapabilities?: string[];
  controlMode?: TerminalControlMode;
}

/** An attached close needs no id. A detached close needs proof from the last attachment. */
export interface TerminalSessionCloseMessage {
  type: 'session:close';
  sessionId?: string;
  closeToken?: string;
}

export interface TerminalInputMessage {
  type: 'terminal:input';
  data: string;
}

export interface TerminalResizeMessage {
  type: 'terminal:resize';
  cols: number;
  rows: number;
}

export interface TerminalAckMessage {
  type: 'terminal:ack';
  seq: number;
}

export type TerminalRelayClientMessage =
  | TerminalSessionInitMessage
  | TerminalSessionReconnectMessage
  | TerminalSessionCloseMessage
  | TerminalInputMessage
  | TerminalResizeMessage
  | TerminalAckMessage;

export interface TerminalSessionReadyMessage {
  type: 'session:ready';
  sessionId: string;
  /** Ownership proof to present on session:reconnect. */
  reconnectToken?: string;
  /** Rotated on every attachment. Observers never receive it. */
  closeToken?: string;
  reconnected?: boolean;
  capabilities?: string[];
  /** Server-accepted terminal viewport. May be smaller than the requested grid. */
  cols?: number;
  rows?: number;
}

export interface TerminalSessionExpiredMessage {
  type: 'session:expired';
  sessionId?: string;
}

export interface TerminalSessionErrorMessage {
  type: 'session:error';
  error?: string;
}

export interface TerminalDataMessage {
  type: 'terminal:data';
  data: string;
  /** Monotonic sequence for flow-controlled relays. Client ACKs after renderer write. */
  seq?: number;
}

/** The grid the relay accepted, sent when it changes. Observers render at this size. */
export interface TerminalDimensionsMessage {
  type: 'terminal:dimensions';
  cols: number;
  rows: number;
}

export interface TerminalSessionExitMessage {
  type: 'session:exit';
  exitCode?: number;
  reason?: string;
}

export interface TerminalSessionDetachedMessage {
  type: 'session:detached';
}

export type TerminalRelayServerMessage =
  | TerminalSessionReadyMessage
  | TerminalSessionExpiredMessage
  | TerminalSessionErrorMessage
  | TerminalDataMessage
  | TerminalDimensionsMessage
  | TerminalSessionExitMessage
  | TerminalSessionDetachedMessage;

export interface UseTerminalRelayOptions {
  /** WebSocket URL. Defaults to ws://localhost:3600 */
  url?: string;
  /** Optional HTTP health URL used for the pre-flight relay probe. Defaults to `${url}/health` over http(s). */
  healthUrl?: string;
  /** Auth token for relays started with HUDSON_RELAY_TOKEN. Sent as a `token` query param on the WebSocket URL. */
  token?: string;
  /** System prompt to pass to the CLI agent session. Ignored by shell sessions. */
  systemPrompt?: string;
  /** Working directory for the PTY session. Defaults to $HOME on the server. */
  cwd?: string;
  /** Files to bootstrap in the CWD before spawning. Keys are relative paths, values are content. Only created if missing. */
  workspaceFiles?: Record<string, string>;
  /** Auto-connect on mount. Defaults to false. */
  autoConnect?: boolean;
  /** Managed panes explicitly retire their PTY or mux bridge on close and
   * require an explicit start after exit or expiry. Defaults to legacy. */
  lifecycle?: 'legacy' | 'managed';
  /** Stable key for persisting the sessionId across reloads and browser restarts.
   *  If provided, the hook will attempt to reconnect to the previous session on mount. */
  sessionKey?: string;
  /** How long (ms) the server keeps the PTY alive after disconnect. Defaults to 30 min. */
  orphanTTL?: number;
  /** PTY backend: 'pty' (default) spawns a fresh process, 'tmux' attaches to a persistent tmux session. */
  backend?: TerminalBackend;
  /** Client control intent. `observe` also marks the returned handle read-only for TerminalRelay. */
  controlMode?: TerminalControlMode;
  /** For tmux backend: the named tmux session to create/attach to. */
  tmuxSession?: string;
  /** For zellij backend: the named zellij session to create/attach to. */
  zellijSession?: string;
  /** For zellij backend: optional socket directory. */
  zellijSocketDir?: string;
  /** Process to spawn. 'claude' (default), 'pi', or 'shell' for a normal login shell. */
  agent?: TerminalAgent;
  /** For pi agent: provider name (e.g. 'minimax', 'openai-codex'). */
  provider?: string;
  /** For pi agent: model ID (e.g. 'MiniMax-M1'). */
  model?: string;
  /** Flow-control and pre-render buffering knobs. */
  flowControl?: TerminalFlowControlOptions;
}

export type TerminalRelayOutputAck = () => void;
export type TerminalRelayOutputHandler = (data: string, ack: TerminalRelayOutputAck) => void;
export type TerminalRelayDimensionsHandler = (cols: number, rows: number) => void;

interface PendingOutput {
  data: string;
  seq: number | null;
  ack: TerminalRelayOutputAck;
}

export interface TerminalRelayHandle {
  /** Connection status */
  status: RelayStatus;
  /** Session ID assigned by server */
  sessionId: string | null;
  /** Human-readable error when session fails or crashes */
  error: string | null;
  /** Exit code from the last session (null if still running or never started) */
  exitCode: number | null;
  /** Current working directory (editable before connecting) */
  cwd: string;
  /** Client control intent. `observe` should be treated as read-only by renderers. */
  controlMode: TerminalControlMode;
  /** Update the CWD — only takes effect on next connect/session:init */
  setCwd: (cwd: string) => void;
  /**
   * Register the **primary** data sink — typically the `TerminalRelay`
   * component's xterm writer. Pass `null` to clear. Data buffered before
   * registration is flushed to the new sink on registration. For
   * additional, non-claiming listeners (e.g. tail-previews, activity
   * trackers) use `subscribeData` instead.
   */
  onData: (cb: TerminalRelayOutputHandler | null) => void;
  /** Observe the grid accepted by the relay before its corresponding output is rendered. */
  onDimensions?: (cb: TerminalRelayDimensionsHandler | null) => void;
  /**
   * Subscribe to incoming PTY data without claiming the primary sink slot.
   * Returns an unsubscribe function. Multiple subscribers allowed; called
   * after the primary sink on every chunk. Subscribers do NOT receive
   * buffered output from before the subscription — they see live data
   * only.
   */
  subscribeData: (cb: (data: string) => void) => () => void;
  /** Send raw keystrokes (for keyboard events) */
  sendInput: (data: string) => void;
  /** Send a line of text (appends \r) */
  sendLine: (text: string) => void;
  /** Resize the remote terminal — also used to set initial size before connect */
  resize: (cols: number, rows: number) => void;
  /** Open the WebSocket connection and init or reconnect a session */
  connect: () => void;
  /** Close the WebSocket connection (session stays alive on server) */
  disconnect: () => void;
  /** Managed only. Retire an owned PTY or detach the mux bridge. Observers only disconnect. */
  close?: () => void;
  /** Managed only. A past session ended and is awaiting an explicit start. */
  ended?: boolean;
  /** Kill the current session and start a fresh one (new agent/model/settings take effect) */
  restart: () => void;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

interface SessionIdentity {
  id: string;
  reconnectToken: string | null;
  closeToken?: string;
}

type SavedSession = SessionIdentity | { ended: true };

function readSession(storageKey: string | null): SavedSession | null {
  if (!storageKey || typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    if (!raw.startsWith('{')) return { id: raw, reconnectToken: null }; // Legacy bare id.
    const value = JSON.parse(raw);
    if (value.ended === true) return { ended: true };
    if (typeof value.id !== 'string' || !value.id) return { ended: true };
    return {
      id: value.id,
      reconnectToken: typeof value.reconnectToken === 'string' ? value.reconnectToken : null,
      closeToken: typeof value.closeToken === 'string' ? value.closeToken : undefined,
    };
  } catch {
    // A managed restore with unreadable history must not spawn a replacement.
    return { ended: true };
  }
}

/** Best effort when closing a disconnected pane. Never reconnect or take over
 * a live client. A relay that is offline or too old reaps the orphan by TTL. */
function closeOrphan(url: string, session: SessionIdentity) {
  if (!session.closeToken) return;
  const message: TerminalSessionCloseMessage = {
    type: 'session:close', sessionId: session.id, closeToken: session.closeToken,
  };
  try {
    const ws = new WebSocket(url);
    const timeout = setTimeout(() => ws.close(), 2000);
    ws.onopen = () => {
      ws.send(JSON.stringify(message));
      ws.close();
    };
    ws.onclose = () => clearTimeout(timeout);
  } catch { /* The relay's orphan timer still owns cleanup. */ }
}

export function useTerminalRelay(options: UseTerminalRelayOptions = {}): TerminalRelayHandle {
  const {
    url = 'ws://localhost:3600',
    healthUrl,
    token,
    systemPrompt,
    cwd: initialCwd,
    workspaceFiles,
    autoConnect = false,
    lifecycle = 'legacy',
    sessionKey,
    orphanTTL,
    backend,
    controlMode = 'owner',
    tmuxSession,
    zellijSession,
    zellijSocketDir,
    agent,
    provider,
    model,
    flowControl,
  } = options;

  const managed = lifecycle === 'managed';
  const wsUrl = token
    ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
    : url;
  // Persist sessionId in localStorage so it survives reload + browser restart.
  // The relay server keeps the PTY alive for orphanTTL (default 30 min).
  const storageKey = sessionKey ? `hudson.relay.${sessionKey}` : null;
  const [saved] = useState(() => readSession(storageKey));
  const [ended, setEnded] = useState(managed && !!saved && 'ended' in saved);
  const sessionRef = useRef<SessionIdentity | null>(saved && 'id' in saved ? saved : null);
  const persistSession = useCallback((next: SessionIdentity | null) => {
    if (!storageKey) return;
    try {
      if (!next && managed) {
        // A late detach/close from this pane must not erase a newer owner's proof.
        const previous = sessionRef.current;
        const current = readSession(storageKey);
        if (current && 'id' in current &&
          (current.id !== previous?.id || current.closeToken !== previous.closeToken)) return;
        localStorage.setItem(storageKey, JSON.stringify({ ended: true }));
      } else if (next) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
    } catch {}
  }, [storageKey, managed]);

  const rememberSession = useCallback((next: SessionIdentity | null) => {
    persistSession(next);
    sessionRef.current = next;
    setEnded(managed && !next);
  }, [persistSession, managed]);

  const [status, setStatus] = useState<RelayStatus>('disconnected');
  // A restored tab can be hidden before the first health check succeeds.
  // Keep its close handler alive while the saved session is reconnectable.
  const [sessionId, setSessionId] = useState<string | null>(
    managed && saved && 'id' in saved ? saved.id : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [cwd, setCwd] = useState(initialCwd || '~');

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dimsRef = useRef({ cols: 80, rows: 24 });
  const initSentRef = useRef(false);
  const readyRef = useRef(false);
  const pendingOutputRef = useRef<PendingOutput[]>([]);
  const pendingOutputCharsRef = useRef(0);
  // Guard async connect races so stale StrictMode/dev remount attempts
  // cannot steal wsRef or leave a later socket uninitialized.
  const connectAttemptRef = useRef(0);
  // Seq-space generation. Bumped whenever the server-side seq counter may
  // reset (new socket, new session). Ack closures capture the generation at
  // chunk arrival and drop themselves if it has moved on, so an ack for an
  // old session can never land on a new socket and collide with its seqs.
  const outputEpochRef = useRef(0);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  // Primary data callback (typically the TerminalRelay xterm writer).
  const dataCallbackRef = useRef<TerminalRelayOutputHandler | null>(null);
  // Additional, non-claiming subscribers (tail previews, activity trackers).
  // We fan out to them on every chunk, after the primary sink.
  const subscribersRef = useRef<Set<(data: string) => void>>(new Set());
  // The grid the relay last accepted, and who wants to hear about it.
  const dimensionsCallbackRef = useRef<TerminalRelayDimensionsHandler | null>(null);
  const remoteDimensionsRef = useRef<{ cols: number; rows: number } | null>(null);
  const maxPendingOutput = flowControl?.maxBufferedBytes ?? 512 * 1024;

  const send = useCallback((data: TerminalRelayClientMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }, []);

  const ackOutput = useCallback((seq: number | null, epoch: number) => {
    if (typeof seq !== 'number') return;
    // Stale generation: chunk arrived before a reconnect/session swap and its
    // seq belongs to the old seq-space — acking it now would corrupt the new
    // session's flow control.
    if (epoch !== outputEpochRef.current) return;
    send({ type: 'terminal:ack', seq });
  }, [send]);

  // Drop buffered output (and its char accounting) and invalidate any
  // outstanding ack closures. Called on session teardown and restart.
  const clearPendingOutput = useCallback(() => {
    outputEpochRef.current += 1;
    pendingOutputRef.current = [];
    pendingOutputCharsRef.current = 0;
  }, []);

  const pushOutput = useCallback((data: string, seq: number | null = null) => {
    const epoch = outputEpochRef.current;
    if (!data) {
      ackOutput(seq, epoch);
      return;
    }
    let acked = false;
    const ack = () => {
      if (acked) return;
      acked = true;
      ackOutput(seq, epoch);
    };
    if (dataCallbackRef.current) {
      try {
        dataCallbackRef.current(data, ack);
      } catch {
        ack();
      }
    } else {
      pendingOutputRef.current.push({ data, seq, ack });
      pendingOutputCharsRef.current += data.length;
      while (pendingOutputCharsRef.current > maxPendingOutput && pendingOutputRef.current.length > 0) {
        const dropped = pendingOutputRef.current.shift();
        if (!dropped) break;
        pendingOutputCharsRef.current -= dropped.data.length;
        dropped.ack();
      }
    }
    // Fan out to passive subscribers regardless of whether the primary
    // sink is bound. They never get buffered output — only live chunks.
    if (subscribersRef.current.size > 0) {
      for (const cb of subscribersRef.current) {
        try { cb(data); } catch { /* one bad subscriber shouldn't break the others */ }
      }
    }
  }, [ackOutput, maxPendingOutput]);

  const publishDimensions = useCallback((cols: unknown, rows: unknown) => {
    if (typeof cols !== 'number' || typeof rows !== 'number' || cols <= 0 || rows <= 0) return;
    remoteDimensionsRef.current = { cols, rows };
    dimensionsCallbackRef.current?.(cols, rows);
  }, []);

  const closeCurrentSocket = useCallback(() => {
    readyRef.current = false;
    initSentRef.current = false;
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    const ws = wsRef.current;
    if (ws) {
      ws.close();
      wsRef.current = null;
    }
  }, []);

  const disconnect = useCallback(() => {
    connectAttemptRef.current += 1;
    closeCurrentSocket();
    setStatus('disconnected');
    // Keep sessionId so we can reconnect — don't clear it
  }, [closeCurrentSocket]);

  const endSession = useCallback(() => {
    disconnect();
    rememberSession(null);
    setSessionId(null);
    remoteDimensionsRef.current = null;
    clearPendingOutput();
  }, [disconnect, rememberSession, clearPendingOutput]);

  const close = useCallback(() => {
    if (managed && controlMode !== 'observe') {
      if (initSentRef.current && wsRef.current?.readyState === WebSocket.OPEN) {
        // Ordered after init/reconnect even if ready has not arrived yet.
        send({ type: 'session:close' });
      } else if (sessionRef.current) {
        closeOrphan(wsUrl, sessionRef.current);
      }
    }
    endSession();
  }, [managed, controlMode, send, wsUrl, endSession]);

  const buildInitMessage = useCallback(() => {
    const activeCwd = cwdRef.current;
    return {
      type: 'session:init' as const,
      cols: dimsRef.current.cols,
      rows: dimsRef.current.rows,
      clientCapabilities: [...HUDSON_TERMINAL_CLIENT_CAPABILITIES],
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(activeCwd ? { cwd: activeCwd } : {}),
      ...(workspaceFiles ? { workspaceFiles } : {}),
      ...(orphanTTL ? { orphanTTL } : {}),
      ...(backend ? { backend } : {}),
      ...(controlMode !== 'owner' ? { controlMode } : {}),
      ...(tmuxSession ? { tmuxSession } : {}),
      ...(zellijSession ? { zellijSession } : {}),
      ...(zellijSocketDir ? { zellijSocketDir } : {}),
      ...(agent ? { agent } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    };
  }, [
    agent,
    backend,
    controlMode,
    model,
    orphanTTL,
    provider,
    systemPrompt,
    tmuxSession,
    workspaceFiles,
    zellijSession,
    zellijSocketDir,
  ]);

  const sendInitOrReconnect = useCallback(() => {
    if (initSentRef.current) return;
    initSentRef.current = true;

    const session = sessionRef.current;
    if (session) {
      // Try to reconnect to existing session
      send({
        type: 'session:reconnect',
        sessionId: session.id,
        ...(session.reconnectToken ? { reconnectToken: session.reconnectToken } : {}),
        cols: dimsRef.current.cols,
        rows: dimsRef.current.rows,
        clientCapabilities: [...HUDSON_TERMINAL_CLIENT_CAPABILITIES],
        ...(controlMode !== 'owner' ? { controlMode } : {}),
      });
    } else {
      // A reload can race the server's first ready. Until we have a session id
      // to restore, require user intent before starting a second process.
      if (managed) persistSession(null);
      send(buildInitMessage());
    }
  }, [send, buildInitMessage, controlMode, managed, persistSession]);

  const connect = useCallback(async () => {
    // Repeated activation while a managed handshake is in flight must not
    // orphan a PTY whose session:ready is already on its way.
    if (managed && initSentRef.current && !readyRef.current && wsRef.current?.readyState === WebSocket.OPEN) return;
    const attempt = connectAttemptRef.current + 1;
    connectAttemptRef.current = attempt;

    closeCurrentSocket();
    // New socket → new seq-space. Acks still in flight from xterm write
    // callbacks against the old socket must not land on this one.
    outputEpochRef.current += 1;

    initSentRef.current = false;
    setStatus('connecting');
    setError(null);
    setExitCode(null);

    // Pre-flight: check if the relay server is reachable before opening WebSocket
    const resolvedHealthUrl = healthUrl || `${url.replace(/^ws(s?):\/\//, 'http$1://')}/health`;
    try {
      const health = await fetch(resolvedHealthUrl, { signal: AbortSignal.timeout(2000) });
      if (!health.ok) throw new Error(`Relay health check failed: ${health.status}`);
    } catch {
      if (connectAttemptRef.current !== attempt) return;
      setStatus('error');
      setError('Relay service is not running');
      return;
    }

    if (connectAttemptRef.current !== attempt) {
      return;
    }

    closeCurrentSocket();

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;
    const isCurrentAttempt = () => connectAttemptRef.current === attempt && wsRef.current === ws;

    ws.onopen = () => {
      if (!isCurrentAttempt()) {
        ws.close();
        return;
      }
      // Don't set 'connected' yet — wait for session:ready.
      // This prevents showing an empty terminal while session is being created.
      sendInitOrReconnect();
    };

    ws.onmessage = (event) => {
      if (!isCurrentAttempt()) {
        return;
      }
      try {
        const msg = JSON.parse(event.data as string);
        switch (msg.type) {
          case 'session:ready':
            publishDimensions(msg.cols, msg.rows);
            readyRef.current = true;
            rememberSession({
              id: msg.sessionId,
              reconnectToken: typeof msg.reconnectToken === 'string' ? msg.reconnectToken : null,
              closeToken: managed && controlMode !== 'observe' && typeof msg.closeToken === 'string'
                ? msg.closeToken : undefined,
            });
            setSessionId(msg.sessionId);
            setStatus('connected');
            setError(null);
            setExitCode(null);
            break;

          case 'terminal:dimensions':
            publishDimensions(msg.cols, msg.rows);
            break;

          case 'session:expired': {
            if (managed) {
              endSession();
              break;
            }
            // Legacy clients automatically replace a reaped session.
            rememberSession(null);
            initSentRef.current = false;
            // Drop buffered output from the dead session and invalidate its acks
            clearPendingOutput();
            // Clear the terminal so stale content doesn't show
            pushOutput('\x1b[2J\x1b[H', null); // clear screen + cursor home
            send(buildInitMessage());
            initSentRef.current = true;
            break;
          }

          case 'session:error':
            // Pre-flight failure — session was never created
            if (!readyRef.current) initSentRef.current = false;
            setStatus('error');
            setError(msg.error || 'Session failed to start');
            break;

          case 'terminal:data':
            // Forward raw terminal data to the registered callback
            pushOutput(msg.data || '', typeof msg.seq === 'number' ? msg.seq : null);
            break;

          case 'session:exit':
            endSession();
            setExitCode(msg.exitCode ?? null);
            if (msg.exitCode !== 0) {
              setStatus('error');
              setError(msg.reason || `Process exited with code ${msg.exitCode}`);
            } else {
              setStatus('disconnected');
            }
            break;

          case 'session:detached':
            // Another client took over our session
            endSession();
            break;
        }
      } catch {}
    };

    ws.onclose = () => {
      if (!isCurrentAttempt()) {
        return;
      }
      wsRef.current = null;
      initSentRef.current = false;
      readyRef.current = false;
      // Don't overwrite an error status on close
      setStatus((prev) => prev === 'error' ? prev : 'disconnected');
    };

    ws.onerror = () => {
      if (!isCurrentAttempt()) {
        return;
      }
      setStatus('error');
      setError('Could not connect to relay');
    };
  }, [url, healthUrl, wsUrl, managed, controlMode, sendInitOrReconnect, closeCurrentSocket, send, pushOutput, buildInitMessage, rememberSession, endSession, clearPendingOutput, publishDimensions]);

  const sendInput = useCallback((data: string) => {
    if (controlMode === 'observe' || (managed && !readyRef.current)) return;
    send({ type: 'terminal:input', data });
  }, [controlMode, managed, send]);

  const sendLine = useCallback((text: string) => {
    sendInput(text + '\r');
  }, [sendInput]);

  const resize = useCallback((cols: number, rows: number) => {
    dimsRef.current = { cols, rows };
    if (initSentRef.current) {
      send({ type: 'terminal:resize', cols, rows });
    }
  }, [send]);

  const onData = useCallback((cb: TerminalRelayOutputHandler | null) => {
    dataCallbackRef.current = cb;
    if (!cb || pendingOutputRef.current.length === 0) return;
    const pending = pendingOutputRef.current;
    pendingOutputRef.current = [];
    pendingOutputCharsRef.current = 0;
    for (const output of pending) {
      // Same contract as pushOutput: a throwing sink must not swallow the
      // ack, or the remaining chunks' flow control stalls server-side.
      try {
        cb(output.data, output.ack);
      } catch {
        output.ack();
      }
    }
  }, []);

  const onDimensions = useCallback((cb: TerminalRelayDimensionsHandler | null) => {
    dimensionsCallbackRef.current = cb;
    const dimensions = remoteDimensionsRef.current;
    if (cb && dimensions) cb(dimensions.cols, dimensions.rows);
  }, []);

  const subscribeData = useCallback((cb: (data: string) => void) => {
    subscribersRef.current.add(cb);
    return () => {
      subscribersRef.current.delete(cb);
    };
  }, []);

  useEffect(() => {
    // Only auto-connect if explicitly requested — don't auto-reconnect
    // just because a stale session ID exists in localStorage
    if (autoConnect && !ended) {
      connect();
    }
    return () => {
      disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restart: disconnect, clear session, reconnect fresh
  const restart = useCallback(() => {
    close();
    setError(null);
    setExitCode(null);
    // Small delay to let the WebSocket close before reconnecting. Tracked in
    // reconnectTimer so unmount/disconnect cancels it instead of leaking an
    // ownerless socket.
    reconnectTimer.current = setTimeout(() => {
      reconnectTimer.current = null;
      connect();
    }, 200);
  }, [close, connect]);

  return {
    status,
    sessionId,
    error,
    exitCode,
    cwd,
    controlMode,
    setCwd,
    onData,
    onDimensions,
    subscribeData,
    sendInput,
    sendLine,
    resize,
    connect,
    disconnect,
    restart,
    ...(managed ? { close, ended } : {}),
  };
}
