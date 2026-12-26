'use client';

import {
  Component, useCallback, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject,
} from 'react';
import type { HudsonApp } from '../../types/app';
import type { TabLayoutNode, TabLayoutSnapshot } from '../../types/tabs';
import { AppSlotErrorBoundary } from '../shell/AppSlotErrorBoundary';
import { PANEL_LIMITS, fitPanels, panelMaximum, resizePanel, type PanelId, type PanelState } from './panels';
import { hasWorkspaceModal } from './workspaceCommands';

/** Persistent shell content. A supplied panel takes precedence over the app slot. */
export type TabShellPanels = Partial<Record<PanelId, ReactNode>>;

const panelIds = ['sidebar', 'inspector', 'bottom'] as const;
const chromeBorder = 'var(--hud-chrome-border, oklch(var(--border) / 0.8))';

export const panelNames: Record<PanelId, string> = {
  sidebar: 'Sidebar', inspector: 'Inspector', bottom: 'Bottom Panel',
};

export function panelSlot(app: HudsonApp | undefined, panel: PanelId) {
  if (panel === 'sidebar') return app?.slots.LeftPanel;
  if (panel === 'inspector') return app?.slots.Inspector ?? app?.slots.RightPanel;
}

export function availableWorkspacePanels(app: HudsonApp | undefined, contents: TabShellPanels | undefined) {
  return new Set(panelIds.filter(panel => hasPanelContent(contents, panel) || panelSlot(app, panel)));
}

function hasPanelContent(contents: TabShellPanels | undefined, panel: PanelId) {
  const content = contents?.[panel];
  return content != null && typeof content !== 'boolean';
}

interface WorkspaceBounds {
  width: number;
  height: number;
}

interface TabAreaFloor {
  width?: number;
  height?: number;
}

function hasSplit(node: TabLayoutNode, direction: 'row' | 'column'): boolean {
  return node.type === 'split' && (node.direction === direction || node.children.some(child => hasSplit(child, direction)));
}

export function tabAreaPanelFloor(layout: TabLayoutSnapshot, compact: boolean): TabAreaFloor {
  if (compact) return {};
  return {
    width: layout.docks.right?.visible || hasSplit(layout.root, 'row') ? 512 : undefined,
    height: layout.docks.bottom?.visible || hasSplit(layout.root, 'column') ? 240 : undefined,
  };
}

export function useWorkspacePanelBounds() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState<WorkspaceBounds | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const { width, height } = root.getBoundingClientRect();
      setBounds(previous => previous?.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  return { rootRef, bounds };
}

function availablePanelState(preferences: PanelState, available: ReadonlySet<PanelId>): PanelState {
  const { sidebar, inspector, bottom } = preferences;
  return {
    sidebar: available.has('sidebar') ? sidebar : { ...sidebar, open: false },
    inspector: available.has('inspector') ? inspector : { ...inspector, open: false },
    bottom: available.has('bottom') ? bottom : { ...bottom, open: false },
  };
}

export function fitWorkspacePanels(
  preferences: PanelState, available: ReadonlySet<PanelId>, bounds: WorkspaceBounds | null, floor: TabAreaFloor,
) {
  return fitPanels(availablePanelState(preferences, available), bounds?.width ?? Infinity, bounds?.height ?? Infinity,
    floor.width, floor.height);
}

interface WorkspacePanelsProps {
  rootRef: RefObject<HTMLDivElement | null>;
  bounds: WorkspaceBounds | null;
  floor: TabAreaFloor;
  contents?: TabShellPanels;
  apps: readonly HudsonApp[];
  activeAppId: string | null;
  available: ReadonlySet<PanelId>;
  sizes: Record<PanelId, number>;
  preferences: PanelState;
  idPrefix: string;
  blocked: boolean;
  onResize: (panel: PanelId, size: number) => void;
  onReset: (panel: PanelId) => void;
  onPanelFocusLost: (panel: PanelId) => void;
  children: ReactNode;
}

interface PanelDrag {
  panel: PanelId;
  pointer: number;
  target: HTMLDivElement;
  start: number;
  size: number;
  proposed: number;
}

function pointerPosition(panel: PanelId, event: PointerEvent) {
  return panel === 'bottom' ? event.clientY : event.clientX;
}

export function WorkspacePanels({
  rootRef, bounds, floor, contents, apps, activeAppId, available, sizes, preferences,
  idPrefix, blocked, onResize, onReset, onPanelFocusLost, children,
}: WorkspacePanelsProps) {
  // Keep app slots alive once visited. Switching the active app should hide
  // its previous shell content without disposing a live tree or session.
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  if (activeAppId && !visited.has(activeAppId)) setVisited(new Set([...visited, activeAppId]));

  const dragRef = useRef<PanelDrag | null>(null);
  const [draft, setDraft] = useState<{ panel: PanelId; size: number } | null>(null);
  const liveSizes = draft
    ? fitWorkspacePanels(resizePanel(preferences, draft.panel, draft.size), available, bounds, floor)
    : sizes;

  const takeDrag = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (drag.target.hasPointerCapture?.(drag.pointer)) drag.target.releasePointerCapture(drag.pointer);
    return drag;
  }, []);

  const finishDrag = useCallback((commit: boolean) => {
    const drag = takeDrag();
    if (!drag) return;
    setDraft(null);
    if (commit && drag.proposed !== drag.size) onResize(drag.panel, drag.proposed);
  }, [onResize, takeDrag]);

  const dragging = !!draft;
  if (draft && (blocked || liveSizes[draft.panel] === 0)) setDraft(null);

  useLayoutEffect(() => {
    if (!dragging) {
      takeDrag();
      return;
    }
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finishDrag(false);
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [dragging, finishDrag, takeDrag]);

  function maximum(panel: PanelId) {
    return panelMaximum(availablePanelState(preferences, available), panel, bounds?.width ?? Infinity, bounds?.height ?? Infinity,
      floor.width, floor.height);
  }

  function constrain(panel: PanelId, size: number) {
    return Math.max(PANEL_LIMITS[panel].min, Math.min(maximum(panel), size));
  }

  function startDrag(panel: PanelId, event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || blocked || dragRef.current || hasWorkspaceModal()) return;
    event.preventDefault();
    const size = liveSizes[panel];
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    dragRef.current = { panel, pointer: event.pointerId, target, start: pointerPosition(panel, event), size, proposed: size };
    setDraft({ panel, size });
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointer !== event.pointerId || drag.target !== event.currentTarget) return;
    const change = (pointerPosition(drag.panel, event) - drag.start) * (drag.panel === 'sidebar' ? 1 : -1);
    drag.proposed = constrain(drag.panel, drag.size + change);
    setDraft({ panel: drag.panel, size: drag.proposed });
  }

  function resizeWithKey(panel: PanelId, event: KeyboardEvent<HTMLDivElement>) {
    if (blocked || dragRef.current || event.metaKey || event.ctrlKey || event.altKey || hasWorkspaceModal()) return;
    const grow = panel === 'sidebar' ? 'ArrowRight' : panel === 'inspector' ? 'ArrowLeft' : 'ArrowUp';
    const shrink = panel === 'sidebar' ? 'ArrowLeft' : panel === 'inspector' ? 'ArrowRight' : 'ArrowDown';
    const size = liveSizes[panel];
    const step = event.shiftKey ? 32 : 8;
    let desired: number;
    switch (event.key) {
      case grow: desired = size + step; break;
      case shrink: desired = size - step; break;
      case 'Home': desired = PANEL_LIMITS[panel].min; break;
      case 'End': desired = maximum(panel); break;
      case 'Enter':
        event.preventDefault();
        onReset(panel);
        return;
      default: return;
    }
    event.preventDefault();
    const next = constrain(panel, desired);
    if (next !== size) onResize(panel, next);
  }

  function region(panel: PanelId) {
    const override = hasPanelContent(contents, panel);
    const size = liveSizes[panel];
    const id = `${idPrefix}-${panel}`;
    const bottom = panel === 'bottom';
    const sidebar = panel === 'sidebar';
    const label = panelNames[panel];
    const modules = override ? [] : apps.filter(app => visited.has(app.id) && panelSlot(app, panel));
    if (!override && !modules.length) return null;

    return (
      <div
        hidden={!size}
        inert={blocked}
        className="relative min-h-0 min-w-0 shrink-0"
        style={bottom ? { height: size } : { width: size }}
        data-workspace-panel={panel}
      >
        <section id={id} aria-label={label} className="h-full w-full overflow-auto">
          {override ? contents?.[panel] : modules.map(app => {
            const Slot = panelSlot(app, panel)!;
            return (
              <div key={app.id} hidden={app.id !== activeAppId} className="h-full">
                <AppSlotErrorBoundary appName={app.name} slotName={label}>
                  <Slot />
                </AppSlotErrorBoundary>
              </div>
            );
          })}
        </section>
        <div
          role="separator"
          tabIndex={blocked ? -1 : 0}
          aria-controls={id}
          aria-orientation={bottom ? 'horizontal' : 'vertical'}
          aria-label={`Resize ${label}`}
          aria-valuemin={PANEL_LIMITS[panel].min}
          aria-valuemax={size ? Math.round(maximum(panel)) : PANEL_LIMITS[panel].max}
          aria-valuenow={Math.round(size)}
          aria-valuetext={`${Math.round(size)} pixels`}
          onKeyDown={event => resizeWithKey(panel, event)}
          onPointerDown={event => startDrag(panel, event)}
          onPointerMove={moveDrag}
          onPointerUp={event => {
            if (dragRef.current?.pointer === event.pointerId) finishDrag(!blocked && !hasWorkspaceModal());
          }}
          onPointerCancel={event => {
            if (dragRef.current?.pointer === event.pointerId) finishDrag(false);
          }}
          onLostPointerCapture={event => {
            if (dragRef.current?.pointer === event.pointerId) finishDrag(false);
          }}
          onDoubleClick={() => { if (!blocked && !hasWorkspaceModal()) onReset(panel); }}
          className={`group absolute z-10 touch-none outline-none ${bottom
            ? 'inset-x-0 top-0 h-px cursor-row-resize'
            : `inset-y-0 w-px cursor-col-resize ${sidebar ? 'right-0' : 'left-0'}`}`}
          style={{ backgroundColor: chromeBorder }}
        >
          <span aria-hidden="true" className={`absolute transition-colors group-hover:bg-accent/40 group-focus-visible:bg-accent/60 ${
            bottom ? '-inset-y-1 inset-x-0' : 'inset-y-0 -inset-x-1'
          }`} />
        </div>
      </div>
    );
  }

  return (
    <WorkspacePanelFrame rootRef={rootRef} onPanelFocusLost={onPanelFocusLost}>
      {region('sidebar')}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {children}
        {region('bottom')}
      </div>
      {region('inspector')}
    </WorkspacePanelFrame>
  );
}

class WorkspacePanelFrame extends Component<Pick<WorkspacePanelsProps, 'rootRef' | 'onPanelFocusLost' | 'children'>> {
  // A browser may clear focus as soon as React hides a focused descendant.
  // Capture it before the layout update and yield if another control claimed it.
  getSnapshotBeforeUpdate() {
    const root = this.props.rootRef.current;
    const previous = root?.ownerDocument.activeElement;
    const region = previous?.closest<HTMLElement>('[data-workspace-panel]');
    if (!region || region.closest('[data-workspace-panels]') !== root) return null;
    return { previous, panel: region.dataset.workspacePanel as PanelId };
  }

  componentDidUpdate(
    _props: WorkspacePanelFrame['props'], _state: unknown,
    snapshot: ReturnType<WorkspacePanelFrame['getSnapshotBeforeUpdate']>,
  ) {
    if (!snapshot?.previous) return;
    const { previous, panel } = snapshot;
    const { activeElement, body } = previous.ownerDocument;
    if ((activeElement === previous || activeElement === body) && (!previous.isConnected || previous.closest('[hidden]'))) {
      this.props.onPanelFocusLost(panel);
    }
  }

  render() {
    return (
      <div ref={this.props.rootRef} data-workspace-panels="" className="relative flex min-h-0 min-w-0 flex-1">
        {this.props.children}
      </div>
    );
  }
}
