'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { usePlatform } from '../../platform/PlatformContext';
import type { PlatformHostChannel } from '../../platform/types';
import {
  WORKSPACE_TAB_WINDOWS_CHANNEL,
  type TabWindowEvent,
  type TabWindowIdentity,
  type TabWindowMoveResult,
  type TabWindowPoint,
  type TabWindowRequest,
  type TabWindowTarget,
  type TabWindowTransfer,
} from '../../types/tabWindows';
import type { LayoutPlacement } from './layout';

export interface TabWindowPlacement {
  placement: LayoutPlacement;
  before?: string | null;
}

type WindowHover = (point: TabWindowPoint | null) => void;
export type TabWindowHitTest = (point: TabWindowPoint) => TabWindowPlacement | null;

export interface TabWindowActions {
  identity: TabWindowIdentity;
  canMove(instanceId: string): boolean;
  move(instanceId: string, target: TabWindowTarget): Promise<boolean>;
  hover: WindowHover;
  setHitTest(resolve: TabWindowHitTest, preview: WindowHover): () => void;
}

export function useTabWindowConnection(enabled: boolean, workspaceId: string, homeStoreId?: string) {
  const { channels } = usePlatform();
  const channel = useMemo(() => enabled ? channels?.channel(WORKSPACE_TAB_WINDOWS_CHANNEL) : undefined, [channels, enabled]);
  const [registered, setRegistered] = useState<{ channel: PlatformHostChannel; workspaceId: string; homeStoreId?: string; identity: TabWindowIdentity | null }>();

  useEffect(() => {
    if (!channel) return;
    let live = true;
    const register = async () => {
      let identity: TabWindowIdentity | null = null;
      try {
        const value = await request<TabWindowIdentity>(channel, { op: 'register', workspaceId, homeStoreId });
        if (typeof value?.windowId === 'string' && typeof value.homeWindowId === 'string' && typeof value.detached === 'boolean') {
          identity = value;
        }
      } catch {
        // The host hasn't opted this window into tab transfer.
      }
      if (live) setRegistered({ channel, workspaceId, homeStoreId, identity });
    };
    void register();
    return () => { live = false; };
  }, [channel, workspaceId, homeStoreId]);

  const current = channel && registered?.channel === channel && registered.workspaceId === workspaceId && registered.homeStoreId === homeStoreId ? registered : null;

  return {
    channel,
    waiting: !!channel && !current,
    identity: current?.identity ?? null,
  };
}

type Prepare = Extract<TabWindowEvent, { event: 'prepare' }>;
interface StagedWindowDrop {
  commit(): Promise<boolean>;
  settle(committed: boolean, disconnected?: boolean): void;
}
export type PrepareTabWindowDrop = (event: Prepare, identity: TabWindowIdentity, hitTest: TabWindowHitTest | null) =>
  (() => StagedWindowDrop | null) | null;

interface WindowOperations {
  ready: boolean;
  restoreWindowIds?: string[];
  retainRetiredWindowIds?: string[];
  scope: object;
  outgoing: RefObject<Map<object, Set<string>>>;
  setOutgoing(scope: object, ids: Set<string> | null): void;
  canMove(id: string): boolean;
  snapshot(ids: string[] | undefined, identity: TabWindowIdentity): TabWindowTransfer[] | null;
  captureRelease(identity: TabWindowIdentity): (tabs: TabWindowTransfer[]) => Promise<boolean>;
  prepare: PrepareTabWindowDrop;
}

export function useTabWindowActions(
  { channel, identity }: ReturnType<typeof useTabWindowConnection>, ops: WindowOperations,
): TabWindowActions | null {
  const latest = useRef(ops);
  const hitTest = useRef<TabWindowHitTest | null>(null);
  const preview = useRef<WindowHover | null>(null);
  const pending = useRef<{
    transferId: string;
    stage: NonNullable<ReturnType<PrepareTabWindowDrop>>;
    staged?: StagedWindowDrop;
    positiveAckSent?: boolean;
  } | null>(null);
  const sending = useRef(false);
  const live = useRef(false);
  useLayoutEffect(() => { latest.current = ops; });

  const connection = useMemo(() => {
    if (!channel || !identity) return null;
    const move = async (ids: string[] | undefined, target: TabWindowTarget) => {
      if (!live.current || !latest.current.ready || sending.current || pending.current) return false;
      const { scope, outgoing, setOutgoing, snapshot, captureRelease } = latest.current;
      const tabs = snapshot(ids, identity);
      if (tabs === null) return false;
      const release = captureRelease(identity);
      sending.current = true;
      const idsInFlight = new Set(tabs.map(tab => tab.instance.instanceId));
      outgoing.current.set(scope, idsInFlight);
      setOutgoing(scope, idsInFlight);
      try {
        if (tabs.length === 0 && target.kind === 'home') {
          await request(channel, { op: 'close' });
          return true;
        }
        const result = await request<TabWindowMoveResult>(channel, { op: 'move', tabs, target });
        if (result?.status !== 'moved') return false;
        const empty = await release(tabs);
        if (empty && identity.detached && live.current && latest.current.scope === scope) await request(channel, { op: 'close' });
        return true;
      } catch {
        return false;
      } finally {
        sending.current = false;
        outgoing.current.delete(scope);
        setOutgoing(scope, null);
      }
    };
    return {
      identity,
      move,
      canMove: (id: string) => latest.current.ready && !sending.current && !pending.current && latest.current.canMove(id),
      hover(point: TabWindowPoint | null) {
        void request(channel, { op: 'hover', point }).catch(() => {});
      },
      setHitTest(resolve: TabWindowHitTest, show: WindowHover) {
        hitTest.current = resolve;
        preview.current = show;
        return () => {
          if (hitTest.current === resolve) {
            hitTest.current = null;
            preview.current = null;
          }
        };
      },
    };
  }, [channel, identity]);

  useEffect(() => {
    if (!channel || !connection) return;
    live.current = true;
    let retired: typeof pending.current = null;
    let retireTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = channel.subscribe(body => {
      const event = body as TabWindowEvent | null;
      if (retired) {
        if (event && 'transferId' in event && event.transferId === retired.transferId &&
            (event.event === 'settled' || (event.event === 'finish' && !event.committed))) {
          clearTimeout(retireTimer);
          retired.staged?.settle(event.event === 'settled', true);
          retired = null;
          unsubscribe();
        }
        return;
      }
      if (!event || !live.current) return;
      switch (event.event) {
        case 'hover':
          preview.current?.(latest.current.ready && !pending.current && !sending.current ? event.point : null);
          break;
        case 'prepare': {
          preview.current?.(null);
          const stage = latest.current.ready && !sending.current && !pending.current
            ? latest.current.prepare(event, connection.identity, hitTest.current) : null;
          if (stage) pending.current = { transferId: event.transferId, stage };
          void request(channel, { op: 'ack', phase: 'prepare', transferId: event.transferId, accepted: !!stage }).catch(() => {});
          break;
        }
        case 'apply': {
          const transaction = pending.current;
          const staged = transaction?.transferId === event.transferId ? transaction.staged ?? transaction.stage() : null;
          if (transaction && staged) transaction.staged = staged;
          void request(channel, { op: 'ack', phase: 'apply', transferId: event.transferId, accepted: !!staged }).catch(() => {});
          break;
        }
        case 'finish': {
          if (pending.current?.transferId !== event.transferId) break;
          const transaction = pending.current;
          if (!event.committed) {
            pending.current = null;
            transaction.staged?.settle(false);
          } else {
            const commit = async () => {
              const accepted = !!await transaction.staged?.commit();
              if (pending.current !== transaction) return;
              transaction.positiveAckSent = accepted;
              await request(channel, { op: 'ack', phase: 'commit', transferId: event.transferId, accepted });
            };
            void commit().catch(() => {});
          }
          break;
        }
        case 'settled': {
          if (pending.current?.transferId !== event.transferId) break;
          const transaction = pending.current;
          pending.current = null;
          transaction.staged?.settle(true);
          break;
        }
        case 'return':
          if (connection.identity.detached) {
            void connection.move(undefined, { kind: 'home' }).then(moved => {
              if (!moved) return request(channel, { op: 'cancelReturn' });
            }).catch(() => {});
          }
          break;
      }
    });
    return () => {
      live.current = false;
      const transaction = pending.current;
      pending.current = null;
      if (transaction?.staged && transaction.positiveAckSent) {
        // The source may already have released its copy. Only an explicit
        // rejection from the broker can roll back a durable acknowledged tab.
        retired = transaction;
        retireTimer = setTimeout(() => {
          retired?.staged?.settle(true, true);
          retired = null;
          unsubscribe();
        }, 10_000);
        return;
      }
      unsubscribe();
      if (transaction?.staged) {
        queueMicrotask(() => transaction.staged?.settle(false, true));
      }
    };
  }, [channel, connection]);

  useEffect(() => {
    if (channel && connection && ops.ready) void request(channel, {
      op: 'ready', restoreWindowIds: ops.restoreWindowIds,
      ...(ops.retainRetiredWindowIds?.length ? { retainRetiredWindowIds: ops.retainRetiredWindowIds } : {}),
    }).catch(() => {});
  }, [channel, connection, ops.ready, ops.scope, ops.restoreWindowIds, ops.retainRetiredWindowIds]);

  return useMemo(() => connection && {
    ...connection,
    move: (id: string, target: TabWindowTarget) => connection.move([id], target),
  }, [connection]);
}

async function request<T>(channel: PlatformHostChannel, body: TabWindowRequest): Promise<T> {
  return await channel.request(body) as T;
}
