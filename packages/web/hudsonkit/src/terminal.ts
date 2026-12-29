'use client';

export { TerminalPanel } from './components/TerminalPanel';
export { terminalFocusAction } from './components/terminalFocus';
export { HUDSON_TERMINAL_CLIENT_CAPABILITIES, useTerminalRelay } from './hooks/useTerminalRelay';
export type {
  RelayStatus,
  TerminalAckMessage,
  TerminalAgent,
  TerminalBackend,
  TerminalControlMode,
  TerminalDataMessage,
  TerminalDimensionsMessage,
  TerminalFlowControlOptions,
  TerminalInputMessage,
  TerminalRelayClientMessage,
  TerminalRelayHandle,
  TerminalRelayOutputAck,
  TerminalRelayDimensionsHandler,
  TerminalRelayOutputHandler,
  TerminalRelayServerMessage,
  TerminalResizeMessage,
  TerminalSessionCloseMessage,
  TerminalSessionDetachedMessage,
  TerminalSessionErrorMessage,
  TerminalSessionExitMessage,
  TerminalSessionExpiredMessage,
  TerminalSessionInitMessage,
  TerminalSessionReadyMessage,
  TerminalSessionReconnectMessage,
  UseTerminalRelayOptions,
} from './hooks/useTerminalRelay';
export {
  TerminalRelay,
  TerminalVoiceScopeContext,
  captureWorkspace,
  HUDSON_TERMINAL_DRAWER_CONTENT_SELECTOR,
  HUDSON_TERMINAL_VOICE_SUBMIT_EVENT,
  HUDSON_TERMINAL_VOICE_TRANSCRIPT_EVENT,
} from './components/TerminalRelay';
export type {
  HudsonTerminalVoiceTranscriptDetail,
  TerminalColorScheme,
  TerminalRelayConfigItem,
  TerminalRelayProps,
  TerminalRelayRef,
  TerminalRelayTerminalInstance,
  TerminalRendererPreference,
  TerminalRendererState,
} from './components/TerminalRelay';
export { HUD_TERMINAL_THEMES, terminalThemeById, xtermThemeFor } from './components/terminalThemes';
export type { HudTerminalTheme, HudTerminalThemeId } from './components/terminalThemes';
