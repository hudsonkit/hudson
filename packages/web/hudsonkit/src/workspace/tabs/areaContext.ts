'use client';

// Internal UI state shared by the pieces of one TabArea. Not exported.
import { createContext, useContext, type DragEvent, type PointerEvent } from 'react';
import type { ActivitySnapshot } from '../../types/activity';
import type { TabDock } from '../../types/tabs';
import type { TabsController } from './controller';
import type { LayoutPlacement, SplitEdge } from './layout';

export type DropCue =
  | { kind: 'strip'; target: string; before: string | null }
  | { kind: 'group'; target: string; edge: SplitEdge | 'center' }
  | { kind: 'dock'; target: TabDock };

export interface TabAreaUi {
  controller: TabsController;
  /** Register a group's content box; tab content is positioned over it. */
  registerBody(groupId: string, el: HTMLElement | null): void;
  /** The current drag identity, once its targets can render. */
  dragging: string | null;
  dropCue: DropCue | null;
  showDropCue(cue: DropCue | null): void;
  leaveDropCue(kind: DropCue['kind'], target: string): void;
  startDrag(event: DragEvent<HTMLElement>, instanceId: string, groupId: string, previousFocus?: Element | null): void;
  startWindowDrag(event: PointerEvent<HTMLElement>, instanceId: string, groupId: string): void;
  draggedTab(event: DragEvent): Readonly<{ instanceId: string; mime: string }> | null;
  dropTab(event: DragEvent, placement: LayoutPlacement | null, before?: string | null): void;
  endDrag(event: DragEvent<HTMLElement>): void;
  /** One group at a time (phone width). */
  compact: boolean;
  activities: ReadonlyMap<string, ActivitySnapshot>;
  activityFor(instanceId: string): ActivitySnapshot | null;
  emptyState?: React.ReactNode;
}
export const TabAreaUiContext = createContext<TabAreaUi | null>(null);

export function useTabAreaUi(): TabAreaUi {
  const ui = useContext(TabAreaUiContext);
  if (!ui) throw new Error('TabArea internals used outside a TabArea');
  return ui;
}
