import type { AppInstance } from './appInstance';
import type { TabDock } from './tabs';

export const WORKSPACE_TAB_WINDOWS_CHANNEL = 'hudson.workspaceTabWindows';

export interface TabWindowIdentity {
  windowId: string;
  homeWindowId: string;
  detached: boolean;
  /** The home renderer reconciles persisted copies before children open. */
  recovery?: { windowIds: string[]; owners: Record<string, string>; retiredWindowIds?: string[] };
  /** Other live owners to check when this renderer alone restarts. */
  liveOwners?: Record<string, string>;
}

export interface TabWindowPoint { x: number; y: number }

export type TabWindowTarget = { kind: 'new' | 'home' } | ({ kind: 'point' } & TabWindowPoint);

export interface TabWindowTransfer {
  instance: AppInstance;
  holds: string[];
  awakeHolds: string[];
  dockBack?: { windowId: string; groupId: string; before: string | null; index?: number; dock?: TabDock };
}

export type TabWindowRequest =
  | { op: 'register'; workspaceId: string; homeStoreId?: string }
  | { op: 'ready'; restoreWindowIds?: string[]; retainRetiredWindowIds?: string[] }
  | { op: 'close' | 'cancelReturn' }
  | { op: 'hover'; point: TabWindowPoint | null }
  | { op: 'move'; tabs: TabWindowTransfer[]; target: TabWindowTarget }
  | { op: 'ack'; transferId: string; phase: 'prepare' | 'apply' | 'commit'; accepted: boolean };

export type TabWindowEvent =
  | { event: 'prepare'; transferId: string; tabs: TabWindowTransfer[]; fromWindowId: string; home: boolean; point?: TabWindowPoint }
  | { event: 'apply'; transferId: string }
  | { event: 'finish'; transferId: string; committed: boolean }
  | { event: 'settled'; transferId: string }
  | { event: 'hover'; point: TabWindowPoint | null }
  | { event: 'return' };

export type TabWindowMoveResult = { status: 'moved' | 'local' | 'rejected' };
