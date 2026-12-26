'use client';

import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ForwardedRef,
} from 'react';
import type { TerminalRelayHandle } from '../hooks/useTerminalRelay';
import { useTab } from '../workspace/tabs/controller';
import { TerminalVisibility } from './TerminalPanel';
import { terminalFocusAction } from './terminalFocus';
import { usePlatform } from '../platform/PlatformContext';
import { useOptionalTheme } from '../theme/ThemeProvider';
import { terminalThemeById, xtermThemeFor } from './terminalThemes';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface TerminalRelayConfigItem {
  label: string;
  value: string;
}

export type TerminalColorScheme = 'dark' | 'light' | 'auto';
export type TerminalRendererPreference = 'auto' | 'dom' | 'webgl';
export type TerminalRendererState = 'dom' | 'webgl';

export interface TerminalRelayTerminalInstance {
  readonly cols: number;
  readonly rows: number;
  write: (data: string, callback?: () => void) => void;
  focus: () => void;
  clear: () => void;
  dispose: () => void;
}

export interface TerminalRelayRef {
  focus: () => void;
  fit: () => { cols: number; rows: number } | null;
  clear: () => void;
  getDimensions: () => { cols: number; rows: number } | null;
  getTerminal: () => TerminalRelayTerminalInstance | null;
}

export interface TerminalRelayProps {
  relay: TerminalRelayHandle;
  fontSize?: number;
  fontFamily?: string;
  /** Weight for normal (non-bold) cells. Absent keeps xterm's `normal`; ANSI bold keeps its own bold weight. */
  fontWeight?: 'normal' | 'bold' | '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900' | number;
  scrollback?: number;
  renderer?: TerminalRendererPreference;
  readOnly?: boolean;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  /** Follow the Hudson theme by default, using terminal-specific ANSI palettes. */
  colorScheme?: TerminalColorScheme;
  /**
   * A Hudson terminal theme id (see `HUD_TERMINAL_THEMES`). A known id sets the
   * colors and overrides `colorScheme`; no id or an unknown one leaves the
   * colors to `colorScheme`.
   */
  themeId?: string | null;
  /** Key/value pairs shown in the disconnected state so users can see current config at a glance */
  configItems?: TerminalRelayConfigItem[];
  /** Called when the user clicks "Settings" in the disconnected overlay */
  onOpenSettings?: () => void;
  /** Called when the relay service is not running and the user clicks "Start Service". If provided, shows the button. */
  onStartService?: () => Promise<boolean>;
  /** Suppress disconnected/connecting overlays — just show the terminal canvas immediately. Error overlays are still shown. */
  quiet?: boolean;
  /**
   * Ancestor selector this terminal must live inside for the global voice
   * transcript/submit events to apply. Defaults to plain DOM visibility (no
   * ancestor requirement), or — when rendered inside Hudson's
   * `TerminalDrawer` — to the drawer's content selector so voice only
   * targets the drawer terminal. Pass a selector to scope explicitly, or
   * `false` to disable the ancestor requirement even inside a drawer.
   */
  voiceVisibilityScope?: string | false;
  /**
   * Endpoint for image paste/drop uploads. Defaults to Hudson's
   * `${apiBaseUrl}/api/relay/upload`. Pass a URL to use a host-provided
   * endpoint, or `null` to disable image uploads entirely (image pastes fall
   * through untouched and drag/drop stays inert).
   */
  imageUploadUrl?: string | null;
  onReady?: (terminal: TerminalRelayTerminalInstance) => void;
  onDispose?: () => void;
  onResize?: (cols: number, rows: number) => void;
  onRendererChange?: (renderer: TerminalRendererState) => void;
}

export const HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT = 'hudson:terminal:voice-transcript';
export const HUDSON_TERMINAL_VOICE_SUBMIT_EVENT = 'hudson:terminal:voice-submit';

/** Selector for the content region of Hudson's `TerminalDrawer`. */
export const HUDSON_TERMINAL_DRAWER_CONTENT_SELECTOR = '[data-hudson-terminal-drawer-content="true"]';

/**
 * Provides a default `voiceVisibilityScope` to descendant `TerminalRelay`
 * instances. `TerminalDrawer` supplies its content selector through this so
 * drawer-hosted terminals keep their voice gating without every consumer
 * having to thread the prop.
 */
export const TerminalVoiceScopeContext = createContext<string | undefined>(undefined);

export interface HudsonTerminalVoiceTranscriptDetail {
  transcript: string;
  submit?: boolean;
}

// ---------------------------------------------------------------------------
// Workspace screenshot capture (shared utility)
// ---------------------------------------------------------------------------

export async function captureWorkspace(): Promise<Blob | null> {
  try {
    const target = document.getElementById('__next') ?? document.body;
    const mod = await import('html2canvas-pro');
    const html2canvas = mod.default ?? mod;
    const canvas = await (html2canvas as (el: HTMLElement, opts: Record<string, unknown>) => Promise<HTMLCanvasElement>)(target, {
      backgroundColor: '#0a0a0a',
      scale: 0.5,
      useCORS: true,
      logging: false,
      allowTaint: true,
      windowWidth: window.innerWidth,
      windowHeight: window.innerHeight,
    });
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob || blob.size < 200) return null;
    return blob;
  } catch (e) {
    console.error('[TerminalRelay] screenshot failed:', e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Terminal-specific xterm palettes. These intentionally do not mirror the
// workspace card theme: CLI ANSI output needs a stable contrast context.
// ---------------------------------------------------------------------------

const XTERM_CONSOLE_DARK_THEME = {
  background: '#091112',
  foreground: '#d7e5e2',
  cursor: '#35d7d0',
  cursorAccent: '#091112',
  selectionBackground: '#173739',
  selectionForeground: '#f3fbf9',
  black: '#091112',
  red: '#ff6b6b',
  green: '#35d07f',
  yellow: '#f5c451',
  blue: '#62b4ff',
  magenta: '#ff7ab6',
  cyan: '#32d5ca',
  white: '#d7e5e2',
  brightBlack: '#667777',
  brightRed: '#ff8f8f',
  brightGreen: '#5ee79f',
  brightYellow: '#ffd36e',
  brightBlue: '#8dccff',
  brightMagenta: '#ff9fca',
  brightCyan: '#67eee3',
  brightWhite: '#ffffff',
};

const XTERM_CONSOLE_LIGHT_THEME = {
  background: '#f7faf9',
  foreground: '#111a19',
  cursor: '#006f6a',
  cursorAccent: '#f7faf9',
  selectionBackground: '#c0e7e2',
  selectionForeground: '#0d1716',
  black: '#111a19',
  red: '#9f1f18',
  green: '#006c46',
  yellow: '#704600',
  blue: '#075985',
  magenta: '#9d174d',
  cyan: '#006f6a',
  white: '#dbe5e2',
  brightBlack: '#52635f',
  brightRed: '#c2271f',
  brightGreen: '#007f55',
  brightYellow: '#865b00',
  brightBlue: '#0369a1',
  brightMagenta: '#be185d',
  brightCyan: '#007f89',
  brightWhite: '#ffffff',
};

// ---------------------------------------------------------------------------
// xterm.css inlined to avoid static/dynamic CSS import issues with Turbopack.
// Source: @xterm/xterm v6 (MIT license)
// ---------------------------------------------------------------------------

const XTERM_CSS = `
.xterm { cursor: text; position: relative; user-select: none; -ms-user-select: none; -webkit-user-select: none; }
.xterm.focus, .xterm:focus { outline: none; }
.xterm .xterm-helpers { position: absolute; top: 0; z-index: 5; }
.xterm .xterm-helper-textarea { padding: 0; border: 0; margin: 0; position: absolute; opacity: 0; left: -9999em; top: 0; width: 0; height: 0; z-index: -5; white-space: nowrap; overflow: hidden; resize: none; }
.xterm .composition-view { background: var(--hud-terminal-bg, #091112); color: var(--hud-terminal-fg, #d7e5e2); display: none; position: absolute; white-space: nowrap; z-index: 1; }
.xterm .composition-view.active { display: block; }
.xterm .xterm-viewport { background-color: var(--hud-terminal-bg, transparent); overflow-y: scroll; cursor: default; position: absolute; right: 0; left: 0; top: 0; bottom: 0; }
.xterm .xterm-screen { position: relative; }
.xterm .xterm-screen canvas { position: absolute; left: 0; top: 0; }
.xterm-char-measure-element { display: inline-block; visibility: hidden; position: absolute; top: 0; left: -9999em; line-height: normal; }
.xterm.enable-mouse-events { cursor: default; }
.xterm.xterm-cursor-pointer, .xterm .xterm-cursor-pointer { cursor: pointer; }
.xterm.column-select.focus { cursor: crosshair; }
.xterm .xterm-accessibility:not(.debug), .xterm .xterm-message { position: absolute; left: 0; top: 0; bottom: 0; right: 0; z-index: 10; color: transparent; pointer-events: none; }
.xterm .xterm-accessibility-tree:not(.debug) *::selection { color: transparent; }
.xterm .xterm-accessibility-tree { font-family: monospace; user-select: text; white-space: pre; }
.xterm .xterm-accessibility-tree > div { transform-origin: left; width: fit-content; }
.xterm .live-region { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
.xterm-dim { opacity: 1 !important; }
.xterm-underline-1 { text-decoration: underline; }
.xterm-underline-2 { text-decoration: double underline; }
.xterm-underline-3 { text-decoration: wavy underline; }
.xterm-underline-4 { text-decoration: dotted underline; }
.xterm-underline-5 { text-decoration: dashed underline; }
.xterm-overline { text-decoration: overline; }
.xterm-overline.xterm-underline-1 { text-decoration: overline underline; }
.xterm-overline.xterm-underline-2 { text-decoration: overline double underline; }
.xterm-overline.xterm-underline-3 { text-decoration: overline wavy underline; }
.xterm-overline.xterm-underline-4 { text-decoration: overline dotted underline; }
.xterm-overline.xterm-underline-5 { text-decoration: overline dashed underline; }
.xterm-strikethrough { text-decoration: line-through; }
.xterm-screen .xterm-decoration-container .xterm-decoration { z-index: 6; position: absolute; }
.xterm-screen .xterm-decoration-container .xterm-decoration.xterm-decoration-top-layer { z-index: 7; }
.xterm-decoration-overview-ruler { z-index: 8; position: absolute; top: 0; right: 0; pointer-events: none; }
.xterm-decoration-top { z-index: 2; position: relative; }
.xterm .xterm-scrollable-element > .scrollbar { cursor: default; }
.xterm .xterm-scrollable-element > .scrollbar > .scra { cursor: pointer; font-size: 11px !important; }
.xterm .xterm-scrollable-element > .visible { opacity: 1; background: rgba(0,0,0,0); transition: opacity 100ms linear; z-index: 11; }
.xterm .xterm-scrollable-element > .invisible { opacity: 0; pointer-events: none; }
.xterm .xterm-scrollable-element > .invisible.fade { transition: opacity 800ms linear; }
.xterm .xterm-scrollable-element > .shadow { position: absolute; display: none; }
.xterm .xterm-scrollable-element > .shadow.top { display: block; top: 0; left: 3px; height: 3px; width: 100%; }
.xterm .xterm-scrollable-element > .shadow.left { display: block; top: 3px; left: 0; height: 100%; width: 3px; }
`;

function injectXtermCss() {
  if (typeof document === 'undefined') return;
  if (document.querySelector('[data-xterm-css]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-xterm-css', '');
  style.textContent = XTERM_CSS;
  document.head.appendChild(style);
}

function readModuleExport<T>(mod: unknown, name: string): T | undefined {
  if (typeof mod !== 'object' || mod === null) return undefined;
  const record = mod as Record<string, unknown>;
  const direct = record[name];
  if (direct) return direct as T;
  const defaultExport = record.default;
  if (typeof defaultExport !== 'object' || defaultExport === null) return undefined;
  return (defaultExport as Record<string, unknown>)[name] as T | undefined;
}

function isElementVisible(el: HTMLElement | null, requiredAncestorSelector?: string): boolean {
  if (!el?.isConnected || el.closest('[hidden], [inert]')) return false;
  if (requiredAncestorSelector && !el.closest(requiredAncestorSelector)) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// CSI-u modified Enter: key code 13 with Shift modifier 2.
const SHIFT_ENTER_INPUT = '\x1b[13;2u';
const ENTER_INPUT = '\x0d';

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Strip the data:...;base64, prefix
      resolve(result.split(',')[1]);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

function TerminalRelayInner({
  relay,
  fontSize = 12,
  fontFamily = "'JetBrains Mono', 'Hack Nerd Font', monospace",
  fontWeight,
  scrollback = 5000,
  renderer = 'auto',
  readOnly = false,
  ariaLabel = 'Terminal',
  className,
  style,
  colorScheme = 'auto',
  themeId,
  configItems,
  onOpenSettings,
  onStartService,
  quiet = false,
  voiceVisibilityScope,
  imageUploadUrl,
  onReady,
  onDispose,
  onResize,
  onRendererChange,
}: TerminalRelayProps, ref: ForwardedRef<TerminalRelayRef>) {
  const {
    status,
    error,
    exitCode,
    cwd,
    setCwd,
    sendInput,
    resize,
    onData,
    onDimensions,
    connect,
    disconnect,
    controlMode = 'owner',
    ended = false,
    close,
  } = relay;
  const { instanceId, visible: tabVisible, active, holdAwake, onClose } = useTab();
  const visible = useContext(TerminalVisibility) && tabVisible;
  const effectiveReadOnly = readOnly || controlMode === 'observe';

  // A hidden live tab still owns its renderer and receives flow-controlled output.
  // React cleanup (including StrictMode and reload) is never a request to kill it.
  const live = status === 'connecting' || status === 'connected' || (!!relay.sessionId && !ended);
  useLayoutEffect(() => {
    if (live) return holdAwake('Live terminal');
  }, [holdAwake, live]);
  useLayoutEffect(() => {
    if (close) return onClose(close);
  }, [onClose, close]);
  const contextVoiceScope = useContext(TerminalVoiceScopeContext);
  const voiceScope = voiceVisibilityScope === false
    ? undefined
    : voiceVisibilityScope ?? contextVoiceScope;
  const [starting, setStarting] = useState(false);
  const { apiBaseUrl } = usePlatform();
  const themeContext = useOptionalTheme();
  const namedTheme = terminalThemeById(themeId);
  const resolvedColorScheme = namedTheme
    ? namedTheme.colorScheme
    : colorScheme === 'auto'
      ? (themeContext?.resolvedTheme === 'light' ? 'light' : 'dark')
      : colorScheme;
  const xtermTheme = useMemo(
    () => namedTheme
      ? xtermThemeFor(namedTheme)
      : resolvedColorScheme === 'light'
        ? XTERM_CONSOLE_LIGHT_THEME
        : XTERM_CONSOLE_DARK_THEME,
    [namedTheme, resolvedColorScheme],
  );
  const minimumContrastRatio = resolvedColorScheme === 'light' ? 4.5 : 3;
  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<import('@xterm/xterm').Terminal | null>(null);
  const fitRef = useRef<import('@xterm/addon-fit').FitAddon | null>(null);
  const pendingVoiceInputRef = useRef<HudsonTerminalVoiceTranscriptDetail | null>(null);
  const pendingVoiceSubmitRef = useRef(false);
  const [ready, setReady] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragCounter = useRef(0);
  const visibleRef = useRef(visible);
  const wasVisible = useRef(visible);
  const inputBlocked = effectiveReadOnly || !active || !visible || ended;
  const inputBlockedRef = useRef(inputBlocked);
  const lastSentDimsRef = useRef<{ cols: number; rows: number } | null>(null);
  // An observer renders at the grid the relay accepted, not at its own size.
  const acceptedObserverDimsRef = useRef<{ cols: number; rows: number } | null>(null);
  const resizeFrameRef = useRef<number | null>(null);
  const startConnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onReadyRef = useRef(onReady);
  const onDisposeRef = useRef(onDispose);
  const onResizeRef = useRef(onResize);
  const onRendererChangeRef = useRef(onRendererChange);

  useLayoutEffect(() => {
    visibleRef.current = visible;
    inputBlockedRef.current = inputBlocked;
    if (inputBlocked) {
      pendingVoiceInputRef.current = null;
      pendingVoiceSubmitRef.current = false;
      dragCounter.current = 0;
      setDragging(false);
    }
  }, [inputBlocked, visible]);
  useEffect(() => { onReadyRef.current = onReady; }, [onReady]);
  useEffect(() => { onDisposeRef.current = onDispose; }, [onDispose]);
  useEffect(() => { onResizeRef.current = onResize; }, [onResize]);
  useEffect(() => { onRendererChangeRef.current = onRendererChange; }, [onRendererChange]);

  // ---- Prevent unmodified Space from propagating to Frame's space+pan handler ----
  // This is more robust than Frame trying to detect .xterm — the terminal
  // guards its own events so the space key always works reliably.
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const stopSpace = (e: KeyboardEvent) => {
      if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.stopPropagation();
      }
    };
    el.addEventListener('keydown', stopSpace);
    return () => el.removeEventListener('keydown', stopSpace);
  }, []);

  // ---- Upload helper ----
  // undefined → Hudson default endpoint; null → uploads disabled.
  const uploadUrl = imageUploadUrl === undefined ? `${apiBaseUrl}/api/relay/upload` : imageUploadUrl;

  const sendTerminalInput = useCallback((data: string) => {
    if (inputBlockedRef.current || !wrapperRef.current?.isConnected) return;
    sendInput(data);
  }, [sendInput]);

  const emitResize = useCallback((cols: number, rows: number) => {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
    const previous = lastSentDimsRef.current;
    if (previous && previous.cols === cols && previous.rows === rows) return;
    lastSentDimsRef.current = { cols, rows };
    resize(cols, rows);
    onResizeRef.current?.(cols, rows);
  }, [resize]);

  const fitTerminal = useCallback((): { cols: number; rows: number } | null => {
    const fit = fitRef.current;
    const term = termRef.current;
    if (!fit || !term || !visibleRef.current || !isElementVisible(wrapperRef.current)) return null;
    try {
      const proposed = fit.proposeDimensions();
      if (!proposed) return null;
      // An observer with an accepted grid keeps it; everyone else fits the container.
      if (controlMode !== 'observe' || !acceptedObserverDimsRef.current) fit.fit();
      emitResize(proposed.cols, proposed.rows);
      return acceptedObserverDimsRef.current ?? { cols: term.cols, rows: term.rows };
    } catch {
      return null;
    }
  }, [controlMode, emitResize]);

  const scheduleFit = useCallback(() => {
    if (resizeFrameRef.current !== null) return;
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null;
      fitTerminal();
    });
  }, [fitTerminal]);

  useImperativeHandle(ref, () => ({
    focus: () => {
      if (visibleRef.current && isElementVisible(wrapperRef.current)) termRef.current?.focus();
    },
    fit: fitTerminal,
    clear: () => {
      termRef.current?.clear();
    },
    getDimensions: () => {
      const term = termRef.current;
      return term ? { cols: term.cols, rows: term.rows } : null;
    },
    getTerminal: () => termRef.current as TerminalRelayTerminalInstance | null,
  }), [fitTerminal]);

  const sendVoiceTranscript = useCallback((detail: HudsonTerminalVoiceTranscriptDetail) => {
    const transcript = detail.transcript.replace(/\s+/g, ' ').trim();
    if (!transcript) return;
    sendTerminalInput(detail.submit ? `${transcript}${ENTER_INPUT}` : transcript);
  }, [sendTerminalInput]);

  const sendVoiceSubmit = useCallback(() => {
    sendTerminalInput(ENTER_INPUT);
  }, [sendTerminalInput]);

  // A global voice event has one recipient, even with several visible splits.
  // Recheck on delivery in case the user moved while the socket connected.
  const acceptsVoice = useCallback(() => {
    const el = wrapperRef.current;
    if (!el || inputBlockedRef.current || !isElementVisible(el, voiceScope)) return false;
    const doc = el.ownerDocument;
    const owner = doc.activeElement?.closest('[data-hudson-terminal]');
    if (owner) return owner === el;
    const candidates = doc.querySelectorAll<HTMLElement>('[data-hudson-terminal="active"]');
    return Array.from(candidates).every(other => other === el || !isElementVisible(other, voiceScope));
  }, [voiceScope]);

  useEffect(() => {
    const handleVoiceTranscript = (event: Event) => {
      if (!acceptsVoice()) return;

      const detail = (event as CustomEvent<HudsonTerminalVoiceTranscriptDetail>).detail;
      if (!detail || typeof detail.transcript !== 'string') return;

      if (status === 'connected') {
        sendVoiceTranscript(detail);
        return;
      }

      pendingVoiceInputRef.current = detail;
      if (status !== 'connecting') {
        connect();
      }
    };

    window.addEventListener(HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT, handleVoiceTranscript);
    return () => window.removeEventListener(HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT, handleVoiceTranscript);
  }, [acceptsVoice, connect, sendVoiceTranscript, status]);

  useEffect(() => {
    if (status !== 'connected' || !pendingVoiceInputRef.current) return;
    const detail = pendingVoiceInputRef.current;
    pendingVoiceInputRef.current = null;
    if (acceptsVoice()) sendVoiceTranscript(detail);
  }, [acceptsVoice, sendVoiceTranscript, status]);

  useEffect(() => {
    const handleVoiceSubmit = () => {
      if (!acceptsVoice()) return;

      if (status === 'connected') {
        sendVoiceSubmit();
        return;
      }

      pendingVoiceSubmitRef.current = true;
      if (status !== 'connecting') {
        connect();
      }
    };

    window.addEventListener(HUDSON_TERMINAL_VOICE_SUBMIT_EVENT, handleVoiceSubmit);
    return () => window.removeEventListener(HUDSON_TERMINAL_VOICE_SUBMIT_EVENT, handleVoiceSubmit);
  }, [acceptsVoice, connect, sendVoiceSubmit, status]);

  useEffect(() => {
    if (status !== 'connected' || !pendingVoiceSubmitRef.current) return;
    pendingVoiceSubmitRef.current = false;
    if (acceptsVoice()) sendVoiceSubmit();
  }, [acceptsVoice, sendVoiceSubmit, status]);

  const uploadFile = useCallback(async (file: File): Promise<string | null> => {
    if (!uploadUrl) return null;
    try {
      const base64 = await fileToBase64(file);
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: file.name, data: base64 }),
      });
      const { path } = (await res.json()) as { path: string };
      return path || null;
    } catch (err) {
      console.error('File upload failed:', err);
      return null;
    }
  }, [uploadUrl]);

  // ---- Clipboard paste handler (images) ----
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;

    const handlePaste = async (e: ClipboardEvent) => {
      if (!e.clipboardData) return;
      if (!uploadUrl) return; // uploads disabled — leave the paste untouched

      const imageItems = Array.from(e.clipboardData.items).filter(
        (item) => item.type.startsWith('image/'),
      );
      if (imageItems.length === 0) return; // text paste — let xterm handle it

      e.preventDefault();
      e.stopPropagation();

      if (inputBlockedRef.current) return;

      for (const item of imageItems) {
        const file = item.getAsFile();
        if (!file) continue;
        const path = await uploadFile(file);
        if (path) sendTerminalInput(path);
      }
    };

    el.addEventListener('paste', handlePaste);
    return () => el.removeEventListener('paste', handlePaste);
  }, [sendTerminalInput, uploadFile, uploadUrl]);

  // ---- Image drop handlers ----
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (inputBlockedRef.current || !uploadUrl) {
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    e.dataTransfer.dropEffect = 'copy';
  }, [uploadUrl]);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (inputBlockedRef.current || !uploadUrl) {
      dragCounter.current = 0;
      setDragging(false);
      return;
    }
    dragCounter.current++;
    if (e.dataTransfer.types.includes('Files')) {
      setDragging(true);
    }
  }, [uploadUrl]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (inputBlockedRef.current) {
      dragCounter.current = 0;
      setDragging(false);
      return;
    }
    dragCounter.current--;
    if (dragCounter.current === 0) {
      setDragging(false);
    }
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current = 0;
    setDragging(false);

    if (inputBlockedRef.current || !uploadUrl) return;

    const files = Array.from(e.dataTransfer.files).filter((f) =>
      f.type.startsWith('image/'),
    );
    if (files.length === 0) return;

    for (const file of files) {
      const path = await uploadFile(file);
      if (path) sendTerminalInput(path);
    }
  }, [sendTerminalInput, uploadFile, uploadUrl]);

  // ---- Load xterm.js dynamically (SSR-safe) and create terminal ----
  useEffect(() => {
    let disposed = false;
    let terminal: import('@xterm/xterm').Terminal | null = null;
    setReady(false);

    async function init() {
      const [xtermMod, fitMod, webglMod] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-webgl').catch(() => null),
      ]);

      // Some bundlers (notably Next 15+/Turbopack) wrap CJS-shaped packages
      // into { default: { Terminal: … } } when consumed via dynamic ESM
      // import, even though Node and Vite expose them as named exports.
      // Read from either shape so we work across runtimes.
      const Terminal = readModuleExport<typeof import('@xterm/xterm').Terminal>(xtermMod, 'Terminal');
      const FitAddon = readModuleExport<typeof import('@xterm/addon-fit').FitAddon>(fitMod, 'FitAddon');
      const WebglAddon = webglMod
        ? readModuleExport<typeof import('@xterm/addon-webgl').WebglAddon>(webglMod, 'WebglAddon')
        : undefined;

      if (!Terminal || !FitAddon) {
        console.error('[TerminalRelay] @xterm/xterm or @xterm/addon-fit missing constructors', { xtermMod, fitMod });
        return;
      }

      injectXtermCss();

      if (disposed || !containerRef.current) return;

      terminal = new Terminal({
        fontSize,
        fontFamily,
        ...(fontWeight !== undefined ? { fontWeight } : {}),
        theme: xtermTheme,
        minimumContrastRatio,
        cursorBlink: true,
        cursorStyle: 'bar',
        allowTransparency: true,
        scrollback,
        convertEol: false,
        allowProposedApi: true,
      });

      const fitAddon = new FitAddon();
      terminal.loadAddon(fitAddon);
      terminal.open(containerRef.current);
      termRef.current = terminal;
      fitRef.current = fitAddon;

      let rendererState: TerminalRendererState = 'dom';
      // GPU-accelerated rendering (graceful fallback to DOM renderer)
      if (renderer !== 'dom' && WebglAddon) {
        try {
          const webglAddon = new WebglAddon();
          webglAddon.onContextLoss(() => {
            webglAddon.dispose();
            onRendererChangeRef.current?.('dom');
          });
          terminal.loadAddon(webglAddon);
          rendererState = 'webgl';
        } catch {}
      }
      onRendererChangeRef.current?.(rendererState);

      // Initial fit + dimension publish. `emitResize` dedupes repeated sizes
      // so this is safe before ResizeObserver starts firing.
      fitTerminal();

      terminal.attachCustomKeyEventHandler((event) => {
        if (
          event.type === 'keydown' &&
          event.key === 'Enter' &&
          event.shiftKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey
        ) {
          event.preventDefault();
          event.stopPropagation();
          sendTerminalInput(SHIFT_ENTER_INPUT);
          return false;
        }
        return true;
      });

      // Forward keystrokes from xterm → relay
      terminal.onData((data) => {
        sendTerminalInput(data);
      });

      setReady(true);
      onReadyRef.current?.(terminal as TerminalRelayTerminalInstance);
    }

    init();

    return () => {
      disposed = true;
      setReady(false);
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = null;
      }
      if (terminal) {
        terminal.dispose();
        termRef.current = null;
        fitRef.current = null;
      }
      onDisposeRef.current?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitTerminal, renderer, scrollback, sendTerminalInput]);

  // ---- Update font options without recreating terminal ----
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    term.options.fontFamily = fontFamily;
    term.options.fontWeight = fontWeight ?? 'normal';
    fitTerminal();
  }, [fitTerminal, fontSize, fontFamily, fontWeight]);

  // ---- Keep xterm colors aligned with the terminal color scheme ----
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = xtermTheme;
    term.options.minimumContrastRatio = minimumContrastRatio;
  }, [minimumContrastRatio, xtermTheme]);

  // ---- Follow the grid the relay accepted ----
  useEffect(() => {
    if (!ready || !onDimensions) return;
    onDimensions((cols, rows) => {
      acceptedObserverDimsRef.current = { cols, rows };
      const term = termRef.current;
      if (term && (term.cols !== cols || term.rows !== rows)) term.resize(cols, rows);
    });
    return () => onDimensions(null);
  }, [ready, onDimensions]);

  // ---- Wire relay.onData → terminal.write ----
  useEffect(() => {
    if (!ready) return;

    onData((data: string, ack) => {
      let acked = false;
      const ackOnce = () => {
        if (acked) return;
        acked = true;
        ack();
      };
      const term = termRef.current;
      if (!term) {
        ackOnce();
        return;
      }
      try {
        term.write(data, ackOnce);
      } catch {
        ackOnce();
      }
    });

    return () => {
      onData(null);
    };
  }, [ready, onData]);

  // ---- ResizeObserver → fit → send resize to relay ----
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !ready) return;

    const observer = new ResizeObserver(() => {
      scheduleFit();
    });

    observer.observe(el);
    return () => {
      observer.disconnect();
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = null;
      }
    };
  }, [ready, scheduleFit]);

  useLayoutEffect(() => {
    if (ready && visible) scheduleFit();
  }, [ready, visible, scheduleFit]);

  // Only a selection or an unclaimed keyboard can promote a connection to focus.
  // In particular, a slow session:ready must leave the user's editor alone.
  useLayoutEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const doc = el.ownerDocument;
    const owner = doc.activeElement;
    const drawer = el.closest('[data-hudson-terminal-drawer]');
    const reveal = !wasVisible.current && visible;
    wasVisible.current = visible;
    const selectedDrawer = drawer && (reveal || (
      owner?.hasAttribute('data-hudson-terminal-trigger') && drawer.contains(owner)
    ));
    const selectedTab = instanceId && owner?.getAttribute('data-tab-id') === instanceId
      && owner.closest('[data-tab-area]') === el.closest('[data-tab-area]');
    const canFocus = ready && status === 'connected' && !inputBlocked;
    // Re-selecting an already visible tab from the palette does not trigger
    // a visibility transition. Expose its live textarea as the input target.
    termRef.current?.textarea?.toggleAttribute('data-hudson-command-focus', canFocus);
    const action = terminalFocusAction({
      visible,
      active,
      ownsFocus: el.contains(owner),
      requestFocus: canFocus
        && (!owner || owner === doc.body || !!selectedTab || !!selectedDrawer),
    });
    if (action === 'release' && owner instanceof HTMLElement) owner.blur();
    if (action === 'focus' && isElementVisible(el)) termRef.current?.focus();
  }, [active, inputBlocked, instanceId, ready, status, visible]);

  const handleWrapperClick = useCallback(() => {
    if (visible && status === 'connected') termRef.current?.focus();
  }, [visible, status]);

  // ---- Overlay for non-active states ----
  const isServiceDown = status === 'error' && error === 'Relay service is not running';

  const handleStartAndConnect = useCallback(async () => {
    if (!onStartService) return;
    setStarting(true);
    try {
      const ok = await onStartService();
      if (ok) {
        // Give service a moment to be ready, then connect. Tracked so
        // unmount doesn't open a socket nothing owns.
        if (startConnectTimerRef.current) clearTimeout(startConnectTimerRef.current);
        startConnectTimerRef.current = setTimeout(() => {
          startConnectTimerRef.current = null;
          connect();
        }, 500);
      }
    } finally {
      setStarting(false);
    }
  }, [onStartService, connect]);

  useEffect(() => () => {
    if (startConnectTimerRef.current) {
      clearTimeout(startConnectTimerRef.current);
      startConnectTimerRef.current = null;
    }
  }, []);

  let overlay: React.ReactNode = null;
  if (ended && status !== 'connecting' && !isServiceDown) {
    overlay = (
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="text-[12px]">{error || 'Terminal session ended'}</div>
        {!effectiveReadOnly && (
          <button type="button" className="rounded border px-3 py-1.5" onClick={() => connect()}>
            Start new shell
          </button>
        )}
      </div>
    );
  } else if (isServiceDown) {
    // Service not running — show helpful CTA
    overlay = (
      <div className="flex flex-col items-center gap-4 max-w-xs text-center px-4">
        <div className="w-8 h-8 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center">
          <span className="text-amber-400 text-[14px]">!</span>
        </div>
        <div>
          <div className="text-[12px] text-foreground font-medium mb-1">Relay service not running</div>
          <div className="text-[11px] text-muted-foreground/80 leading-relaxed">
            {onStartService
              ? 'Start the relay service to open a terminal session.'
              : 'Start the relay service from the Workspace Manager.'}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {onStartService && (
            <button
              type="button"
              onClick={handleStartAndConnect}
              disabled={starting}
              className="text-[11px] px-4 py-1.5 rounded-full border border-accent/30 text-accent hover:bg-accent/10 transition-colors font-medium disabled:opacity-50"
            >
              {starting ? 'Starting' : 'Start Service'}
            </button>
          )}
          <button
            type="button"
            onClick={() => connect()}
            className="text-[11px] px-3 py-1.5 rounded-full border border-border text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          >
            Retry
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-[11px] px-3 py-1.5 rounded-full border border-border text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            >
              Settings
            </button>
          )}
        </div>
      </div>
    );
  } else if (status === 'error' && error) {
    overlay = (
      <div className="flex flex-col items-center gap-3 max-w-md text-center px-4">
        <div className="w-8 h-8 rounded-full bg-red-500/10 flex items-center justify-center">
          <span className="text-red-400 text-sm">!</span>
        </div>
        <span className="text-red-400 text-[12px] font-medium">Session failed</span>
        <code className="text-[11px] text-muted-foreground bg-muted/80 px-3 py-2 rounded-md whitespace-pre-wrap leading-relaxed max-h-32 overflow-y-auto w-full text-left">
          {error}
        </code>
        {exitCode !== null && exitCode !== 0 && (
          <span className="text-[10px] text-muted-foreground/60">Exit code {exitCode}</span>
        )}
        <button
          type="button"
          onClick={() => connect()}
          className="text-[11px] px-3 py-1 rounded-full border border-cyan-500/30 text-cyan-400 hover:bg-cyan-500/10 transition-colors"
        >
          Retry
        </button>
      </div>
    );
  } else if (status === 'disconnected' && !quiet) {
    overlay = (
      <div className="flex flex-col items-center gap-4 max-w-xs text-center px-4">
        <div className="w-8 h-8 rounded-full bg-muted border border-border flex items-center justify-center">
          <span className="text-muted-foreground/80 text-[14px]">&#9655;</span>
        </div>
        <div>
          <div className="text-[12px] text-foreground font-medium mb-1">Terminal relay disconnected</div>
          <div className="text-[11px] text-muted-foreground/80 leading-relaxed">Set working directory and connect.</div>
        </div>
        {/* Editable CWD */}
        <form className="w-full" onSubmit={(e) => { e.preventDefault(); connect(); }}>
          <label className="text-[10px] font-mono text-muted-foreground/80 uppercase tracking-wider mb-1 block text-left">
            Working Directory
          </label>
          <input
            type="text"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder="~/dev/my-project"
            className="w-full bg-muted/80 border border-border/50 rounded px-3 py-1.5 text-[11px] font-mono text-foreground placeholder:text-muted-foreground/60 outline-none focus:border-accent/40 transition-colors"
            spellCheck={false}
            autoComplete="off"
          />
        </form>
        {configItems && configItems.length > 0 && (
          <div className="w-full grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[10px] font-mono bg-muted/60 border border-border/40 rounded-md px-3 py-2">
            {configItems.map(item => (
              <div key={item.label} className="contents">
                <span className="text-muted-foreground/80">{item.label}</span>
                <span className="text-muted-foreground truncate text-left">{item.value}</span>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => connect()}
            className="text-[11px] px-4 py-1.5 rounded-full border border-cyan-500/30 text-cyan-400 hover:bg-cyan-500/10 transition-colors font-medium"
          >
            Connect
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-[11px] px-3 py-1.5 rounded-full border border-border text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            >
              Settings
            </button>
          )}
        </div>
      </div>
    );
  } else if (status === 'connecting' && !quiet) {
    overlay = (
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="w-6 h-6 border-2 border-muted-foreground/30 border-t-cyan-500 rounded-full animate-spin" />
        <span className="text-[12px] text-muted-foreground">Connecting to relay</span>
        <button
          type="button"
          onClick={() => { disconnect(); }}
          className="text-[10px] px-3 py-1 rounded-full border border-border text-muted-foreground/80 hover:text-foreground hover:bg-muted transition-colors"
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div
      ref={wrapperRef}
      data-hudson-terminal={inputBlocked ? 'inactive' : 'active'}
      className={className ? `relative flex flex-col h-full overflow-hidden ${className}` : 'relative flex flex-col h-full overflow-hidden'}
      style={style}
      role="application"
      aria-label={effectiveReadOnly ? `${ariaLabel} (read only)` : ariaLabel}
      data-readonly={effectiveReadOnly ? 'true' : undefined}
      onClick={handleWrapperClick}
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {overlay && (
        <div className="flex items-center justify-center h-full font-mono text-[12px] absolute inset-0 z-10 bg-background/95">
          {overlay}
        </div>
      )}
      {dragging && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-cyan-500/10 border-2 border-dashed border-cyan-500/50 rounded pointer-events-none">
          <span className="text-cyan-400 font-mono text-sm">Drop image to get path</span>
        </div>
      )}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 min-w-0 overflow-hidden"
        style={{
          visibility: overlay ? 'hidden' : 'visible',
          backgroundColor: xtermTheme.background,
          '--hud-terminal-bg': xtermTheme.background,
          '--hud-terminal-fg': xtermTheme.foreground,
        } as CSSProperties}
      />
    </div>
  );
}

export const TerminalRelay = forwardRef<TerminalRelayRef, TerminalRelayProps>(TerminalRelayInner);
TerminalRelay.displayName = 'TerminalRelay';
