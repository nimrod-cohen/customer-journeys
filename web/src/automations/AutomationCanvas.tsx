// Presentational automation canvas (§9B phase 5): an auto-laid-out DOWNWARD tree of
// node cards over an SVG connector layer. Positions are COMPUTED every render
// (layoutDefinition) — there is NO drag and NO stored coordinate. Connectors are
// rounded ORTHOGONAL paths (orthogonalPath) — never diagonal, never upward. A (+)
// control on each edge opens the insert palette; each card has an ActionMenu with
// Delete. This component is pure UI: state (the CanvasModel) lives in the screen.
import type { JSX } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import { skippedSteps } from '@cdp/shared';
import { ActionMenu } from '../ui/kit.js';
import { useStore } from '../store/store.js';
import { appearanceStore } from '../store/appearance.js';
import { layoutDefinition, conditionMergeAnchors, LAYOUT, type LayoutEdge } from './layout.js';
import { orthogonalPath, verticalAnchor } from './orthogonal-path.js';
import { Minimap } from './Minimap.js';
import { buildDefinition, displayType, type CanvasModel, type CanvasEdge, type CanvasNode } from './model.js';
import { nodeSummary, canDropOnEdge, canPlaceAfterBranch } from './mutate.js';

/** An in-progress placement (Move / Duplicate): pick a destination + to splice at. */
export interface Placement {
  readonly op: 'move' | 'duplicate';
  readonly rootId: string;
}

const ZOOM_MIN = 0.4;
const ZOOM_MAX = 2.0;
const ZOOM_STEP = 0.1;

/** Screen px of breathing room kept between the last visible step and the edge. */
export const PAN_EDGE_MARGIN = 24;

/**
 * How far past the map the canvas may scroll, in screen px, on each side. Panning
 * stops once the step nearest the opposite edge reaches that edge (the top step at
 * the bottom of the screen, the leftmost step at the right), keeping it fully in view.
 * The layout's own margin (padX/padY) already sits between the map edge and its
 * outermost card, so it counts toward that distance.
 */
export function panPadding(view: { w: number; h: number }, pxPerLayout: number): { x: number; y: number } {
  return {
    x: Math.max(0, Math.round(view.w - PAN_EDGE_MARGIN - (LAYOUT.padX + LAYOUT.cardWidth) * pxPerLayout)),
    y: Math.max(0, Math.round(view.h - PAN_EDGE_MARGIN - (LAYOUT.padY + LAYOUT.cardHeight) * pxPerLayout)),
  };
}

// Elements that must keep their own click/drag behavior — a pointerdown on (or
// inside) any of these must NOT start a background pan. The board background is
// "anything that doesn't match this selector".
const INTERACTIVE_SELECTOR =
  '[data-node-id], button, a, input, select, textarea, [role="menu"], [data-testid="placement-banner"], [data-testid="automation-edge-insert"], [data-testid="automation-merge-insert"]';

const NODE_STYLE: Record<string, string> = {
  trigger: 'bg-brand-50 text-brand-700 ring-brand-200',
  wait: 'bg-amber-50 text-amber-700 ring-amber-200',
  wait_until: 'bg-amber-50 text-amber-700 ring-amber-200',
  hour_of_day_window: 'bg-amber-50 text-amber-700 ring-amber-200',
  condition: 'bg-violet-50 text-violet-700 ring-violet-200',
  send: 'bg-sky-50 text-sky-700 ring-sky-200',
  set_attribute: 'bg-teal-50 text-teal-700 ring-teal-200',
  set_journey: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  webhook: 'bg-indigo-50 text-indigo-700 ring-indigo-200',
  action: 'bg-sky-50 text-sky-700 ring-sky-200',
  exit: 'bg-stone-100 text-stone-600 ring-stone-200',
};

const TYPE_LABEL: Record<string, string> = {
  trigger: 'Trigger',
  wait: 'Wait',
  wait_until: 'Wait until',
  hour_of_day_window: 'Hour window',
  condition: 'If / branch',
  send: 'Send communication',
  set_attribute: 'Update profile',
  set_journey: 'Update journey',
  webhook: 'Webhook',
  action: 'Action',
  exit: 'Exit',
};

export function AutomationCanvas({
  model,
  onInsert,
  onInsertAfterBranch,
  onDelete,
  onTogglePause,
  onOpen,
  publishErrors,
  placement,
  onStartPlacement,
  onPickTarget,
  onPickMergeTarget,
  onCancelPlacement,
  selectedNodeId,
  centerTick,
  channels,
  activeByNode,
  onShowStepPeople,
}: {
  model: CanvasModel;
  onInsert: (edge: CanvasEdge) => void;
  /** Insert a step AFTER a condition's branch (the merge (+) below the join). */
  onInsertAfterBranch?: (conditionId: string) => void;
  onDelete: (node: CanvasNode) => void | Promise<void>;
  /** Pause / resume a step. */
  onTogglePause?: (node: CanvasNode, paused: boolean) => void | Promise<void>;
  /** Open a node's config editor (card click / "Edit step"). */
  onOpen: (node: CanvasNode) => void;
  /** Per-node publish-gate reasons (node id → message), surfaced on the card. */
  publishErrors?: Readonly<Record<string, string>>;
  /** When set, the canvas is in placement mode: the (+) controls pick a destination. */
  placement?: Placement | null;
  /** Start a Move / Duplicate placement for a node (from its ActionMenu). */
  onStartPlacement?: (op: 'move' | 'duplicate', node: CanvasNode) => void;
  /** A (+) was clicked while placing — splice the moved/duplicated branch here. */
  onPickTarget?: (edge: CanvasEdge) => void;
  /** The merge (+) BELOW a condition was clicked while DUPLICATE-placing — drop the
   *  copy AFTER that branch (run the branch, then the copy, then its continuation). */
  onPickMergeTarget?: (conditionId: string) => void;
  /** Cancel the in-progress placement (banner button / Escape). */
  onCancelPlacement?: () => void;
  /** The currently SELECTED node — highlighted + auto-centered in the viewport. */
  selectedNodeId?: string | null;
  /** Bump to RE-CENTER the selected node (e.g. on mount / after the drawer closes). */
  centerTick?: number;
  /** Which messaging channels have a connector. A SEND node whose channel is
   *  disabled renders INACTIVE (greyed + a badge) — the runner skips it. */
  channels?: { email: boolean; sms: boolean; whatsapp: boolean } | null;
  /** How many people are on each step right now (node id → count), shown on the card. */
  activeByNode?: Readonly<Record<string, number>> | null;
  /** Clicking a step's count lists the people on it. */
  onShowStepPeople?: (node: CanvasNode) => void;
}): JSX.Element {
  const layout = layoutDefinition(buildDefinition(model));

  // Steps that won't run: paused ones, and everything inside a paused If.
  const skipped = skippedSteps(buildDefinition(model));

  // The merge (+) anchor for EVERY condition whose arms rejoin a single continuation —
  // ONE per owning If, each on its OWN staggered sub-run. When NESTED Ifs share a
  // continuation the inner If's (+) sits HIGHER (between its closure and the outer
  // join) and the outer If's (+) sits LOWER (between the outer join and the exit), so
  // BOTH are reachable instead of stacked at one point.
  const mergeAnchors = conditionMergeAnchors(buildDefinition(model), layout.positions, layout.edges);

  // While placing (Move or Duplicate), a (+) is only a valid destination if
  // canDropOnEdge allows it. In SINGLE mode that's every edge except the moving
  // node's own out-edge (so a parent/arm edge pointing AT the node is offered — e.g.
  // an empty-If arm currently targeting the moving node); in BRANCH mode it excludes
  // every edge inside the moving subtree (self-insert / cycle).
  const isValidTarget = (edge: CanvasEdge): boolean =>
    placement != null && canDropOnEdge(model, placement.rootId, edge, placement.op);

  // Escape cancels an in-progress placement (parity with closing the palette).
  // Registered in the CAPTURE phase on `document` so it fires regardless of which
  // element holds focus (the just-closed ActionMenu, a (+), the body, …).
  // A single, lifetime-stable capture-phase Escape listener that reads the LATEST
  // placing flag + cancel callback from refs. Registering once (empty deps) avoids
  // the dep-churn fragility where a toggled `placing`/recreated `onCancelPlacement`
  // could leave the listener un-re-registered after a prior cancel (the regression
  // that made Escape stop dismissing the placement banner the second time).
  const placing = placement != null;
  const placingRef = useRef(placing);
  placingRef.current = placing;
  const cancelRef = useRef(onCancelPlacement);
  cancelRef.current = onCancelPlacement;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && placingRef.current) cancelRef.current?.();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  // The node whose ActionMenu is currently open — its card is raised above sibling
  // cards (each card is its own z-10 stacking context, so a later sibling would
  // otherwise paint over the open dropdown and intercept its clicks).
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  // View-only zoom (does NOT touch the model — connector `d` coords are unchanged;
  // we scale the whole content container). Clamped ZOOM_MIN..ZOOM_MAX; the toolbar
  // steps in 10% increments, a trackpad pinch (ctrl+wheel) scales continuously.
  const [scale, setScale] = useState(1);
  const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));

  // Panning headroom: the scrollable area is padded so the map can be panned until
  // its LAST step reaches the opposite edge — the top step sitting at the bottom of
  // the screen, the leftmost at the right — and no further (`panPadding`). The
  // viewport size comes from a ResizeObserver; the pad is derived every render, so it
  // follows node additions, zoom and text size.
  const [viewSize, setViewSize] = useState({ w: 0, h: 0 });
  // Layout geometry is computed in px at the 16px design size but RENDERED in rem
  // (`rem()`), so cards, connectors and (+)s scale together with the user's text size.
  // `unit` = rendered px per layout px, for the numeric scroll/spacer math.
  useStore(appearanceStore); // re-render when the text size changes
  const unit = rootRemPx() / 16;
  const pad = panPadding(viewSize, scale * unit);
  const padRef = useRef(pad);
  padRef.current = pad;

  // The scroll viewport (the `automation-canvas` overflow-auto box). We drive its
  // scrollLeft/scrollTop directly for drag-to-pan, and attach a NON-PASSIVE wheel
  // listener to it for pinch-zoom (Preact's onWheel is passive → can't preventDefault).
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const fitHeight = useFitToWindow(viewportRef);

  // Drag-to-pan state. A pan begins ONLY when the pointerdown lands on the board
  // BACKGROUND (not a card / + / menu / banner — see INTERACTIVE_SELECTOR), so node
  // cards, the (+) controls, the ⋮ menu, the zoom toolbar and the banner all keep
  // working as ordinary clicks. We stash the start client coords + the container's
  // scroll offset, then translate cursor delta into a scroll offset on pointermove.
  const panRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
    pointerId: number;
  } | null>(null);
  const [panning, setPanning] = useState(false);

  const onPointerDown = (e: JSX.TargetedPointerEvent<HTMLDivElement>): void => {
    // Only the primary (left) button / a touch contact pans.
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    // Background only — a press inside an interactive element is left alone.
    if (target.closest(INTERACTIVE_SELECTOR)) return;
    const container = viewportRef.current;
    if (!container) return;
    panRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      startScrollLeft: container.scrollLeft,
      startScrollTop: container.scrollTop,
      pointerId: e.pointerId,
    };
    setPanning(true);
    container.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: JSX.TargetedPointerEvent<HTMLDivElement>): void => {
    const pan = panRef.current;
    const container = viewportRef.current;
    if (!pan?.active || !container) return;
    container.scrollLeft = pan.startScrollLeft - (e.clientX - pan.startX);
    container.scrollTop = pan.startScrollTop - (e.clientY - pan.startY);
  };

  const endPan = (e: JSX.TargetedPointerEvent<HTMLDivElement>): void => {
    const pan = panRef.current;
    if (!pan?.active) return;
    panRef.current = null;
    setPanning(false);
    viewportRef.current?.releasePointerCapture?.(e.pointerId);
  };

  // Pinch-to-zoom (trackpad): a pinch arrives as `wheel` with ctrlKey === true.
  // We MUST preventDefault to stop the browser's own page zoom, but Preact/React
  // attach onWheel passively (preventDefault is a no-op there) — so register a
  // native NON-PASSIVE listener on the viewport. A plain (non-ctrl) wheel is left
  // untouched so native two-finger scroll/pan still works. We keep the point under
  // the cursor stable by adjusting scrollLeft/Top around the new scale.
  useEffect(() => {
    const container = viewportRef.current;
    if (!container) return undefined;
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) return; // ordinary scroll/pan — don't intercept
      e.preventDefault();
      setScale((prev) => {
        const next = clampZoom(prev * (1 - e.deltaY * 0.01));
        if (next === prev) return prev;
        // Anchor the cursor point: the content offset under the cursor should map
        // to the same content coordinate after the scale change.
        const rect = container.getBoundingClientRect();
        const cx = e.clientX - rect.left + container.scrollLeft;
        const cy = e.clientY - rect.top + container.scrollTop;
        const ratio = next / prev;
        // Defer scroll fixup to after the re-render applies the new spacer size. The
        // constant padding (p.x/p.y) is NOT scaled — only the content portion is, so
        // anchor around the padded origin.
        // The pad depends on the zoom too, so read the NEW one after the re-render.
        const p0 = padRef.current;
        requestAnimationFrame(() => {
          const p1 = padRef.current;
          container.scrollLeft = p1.x + (cx - p0.x) * ratio - (e.clientX - rect.left);
          container.scrollTop = p1.y + (cy - p0.y) * ratio - (e.clientY - rect.top);
        });
        return next;
      });
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    return () => container.removeEventListener('wheel', onWheel);
  }, []);

  // Zoom with the buttons around the middle of the screen, so the step you are looking
  // at stays put (the pad changes with the zoom, so the scroll is fixed after render).
  const zoomTo = (next: number): void => {
    const el = viewportRef.current;
    if (!el || next === scale) {
      setScale(next);
      return;
    }
    const p0 = padRef.current;
    const ratio = next / scale;
    const cx = el.scrollLeft + el.clientWidth / 2;
    const cy = el.scrollTop + el.clientHeight / 2;
    setScale(next);
    requestAnimationFrame(() => {
      const p1 = padRef.current;
      el.scrollLeft = p1.x + (cx - p0.x) * ratio - el.clientWidth / 2;
      el.scrollTop = p1.y + (cy - p0.y) * ratio - el.clientHeight / 2;
    });
  };

  // Measure the viewport (it drives the pan padding); a ResizeObserver keeps it
  // correct as the window / surrounding layout changes.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const measure = (): void => setViewSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // Re-measured when the fitted height lands, without waiting on the observer.
  }, [fitHeight]);

  // Center the SELECTED node in the viewport (accounting for pad + scale). The node's
  // center in content coords is (pos.x, pos.y + cardHeight/2); the content is offset
  // by `pad` and scaled, so the viewport scroll that centers it is computed below.
  const centerOnNode = (nodeId: string): boolean => {
    const el = viewportRef.current;
    const pos = layout.positions.get(nodeId);
    if (!el || !pos || el.clientWidth === 0) return false;
    const cx = padRef.current.x + pos.x * scale * unit;
    const cy = padRef.current.y + (pos.y + LAYOUT.cardHeight / 2) * scale * unit;
    el.scrollLeft = cx - el.clientWidth / 2;
    el.scrollTop = cy - el.clientHeight / 2;
    return true;
  };

  // Initial scroll: once the padding is known, center the SELECTED node (if any —
  // e.g. restored after a refresh / returning from the editor drawer), else place the
  // content's top-left at the viewport's top-left (the historical default). Done ONCE;
  // later node additions must NOT yank the user's pan position.
  const didInitScroll = useRef(false);
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || didInitScroll.current || viewSize.w === 0) return;
    didInitScroll.current = true;
    if (!(selectedNodeId && centerOnNode(selectedNodeId))) {
      el.scrollLeft = pad.x;
      el.scrollTop = pad.y;
    }
  }, [viewSize.w, viewSize.h]);

  // Re-center whenever the selection changes OR `centerTick` is bumped (the owner bumps
  // it after the drawer closes so we return to the selected node even if the user
  // panned away). Skipped while the user is actively panning. Runs after `pad` is known.
  useEffect(() => {
    if (viewSize.w === 0 || panning) return;
    if (selectedNodeId) centerOnNode(selectedNodeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNodeId, centerTick, viewSize.w]);

  return (
    <div class="relative">
      {/* Placement banner — sticky guidance while picking a destination (+). */}
      {placement ? (
        <div
          data-testid="placement-banner"
          class="sticky top-0 z-30 mb-2 flex items-center justify-between gap-3 rounded-lg border border-brand-200 bg-brand-50 px-3 py-2 text-sm text-brand-800 shadow-sm"
        >
          <span>
            {placement.op === 'move'
              ? 'Select where to move the branch — pick a ＋.'
              : 'Select where to place the copy — pick a ＋.'}
          </span>
          <button
            type="button"
            data-testid="placement-cancel"
            onClick={() => onCancelPlacement?.()}
            class="btn-ghost btn-sm shrink-0"
          >
            Cancel
          </button>
        </div>
      ) : null}

      {/* Zoom toolbar — floats over the top-right, outside the scroll viewport. */}
      <div class="absolute right-2 top-2 z-20 flex items-center gap-0.5 rounded-lg border border-stone-200 bg-surface/90 p-1 text-stone-600 shadow-sm backdrop-blur">
        <button
          type="button"
          data-testid="canvas-zoom-out"
          aria-label="Zoom out"
          disabled={scale <= ZOOM_MIN}
          onClick={() => zoomTo(clampZoom(scale - ZOOM_STEP))}
          class="flex h-7 w-7 items-center justify-center rounded-md text-base font-bold hover:bg-stone-100 disabled:opacity-30"
        >
          −
        </button>
        <button
          type="button"
          data-testid="canvas-zoom-reset"
          aria-label="Reset zoom"
          onClick={() => zoomTo(1)}
          class="min-w-[3rem] rounded-md px-1 text-xs font-semibold tabular-nums hover:bg-stone-100"
        >
          <span data-testid="canvas-zoom-level">{Math.round(scale * 100)}%</span>
        </button>
        <button
          type="button"
          data-testid="canvas-zoom-in"
          aria-label="Zoom in"
          disabled={scale >= ZOOM_MAX}
          onClick={() => zoomTo(clampZoom(scale + ZOOM_STEP))}
          class="flex h-7 w-7 items-center justify-center rounded-md text-base font-bold hover:bg-stone-100 disabled:opacity-30"
        >
          +
        </button>
      </div>

      <div
        ref={viewportRef}
        data-testid="automation-canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onPointerLeave={endPan}
        class={`relative overflow-auto rounded-xl border border-stone-200 bg-stone-50/60 ${
          panning ? 'cursor-grabbing select-none' : 'cursor-grab'
        }`}
        style={{
          // Exactly fill the window below the page header (useFitToWindow), so the
          // whole canvas is visible without scrolling the page.
          height: fitHeight ? `${fitHeight}px` : 'calc(100vh - 220px)',
          minHeight: `${MIN_CANVAS_HEIGHT}px`,
          // Light grid dots blanket the WHOLE canvas (constant density, independent
          // of zoom). `local` attachment tiles across the full scrollable area and
          // scrolls with the content rather than sticking to the viewport box.
          backgroundImage: 'radial-gradient(circle, rgb(168 162 158 / 0.22) 1px, transparent 1.5px)',
          backgroundSize: '22px 22px',
          backgroundAttachment: 'local',
        }}
      >
        {/* Spacer = scaled content + a full viewport of padding on each side, so the
            map can be panned entirely off-screen in any direction. The content is
            absolutely positioned (out of flow) at the padded origin so only the
            spacer's explicit size drives the scroll area. */}
        <div
          style={{
            position: 'relative',
            width: `${layout.width * scale * unit + pad.x * 2}px`,
            height: `${layout.height * scale * unit + pad.y * 2}px`,
          }}
        >
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: rem(layout.width),
              height: rem(layout.height),
              transform: `translate(${pad.x}px, ${pad.y}px) scale(${scale})`,
              transformOrigin: 'top left',
            }}
          >
            {/* Connector layer (behind the cards). */}
        <svg
          data-testid="automation-connectors"
          class="pointer-events-none absolute inset-0"
          width={rem(layout.width)}
          height={rem(layout.height)}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
        >
          {layout.edges.map((e) => (
            <Connector key={`${e.from}-${e.slot}-${e.to}`} edge={e} />
          ))}
        </svg>

        {/* Edge insertion (+) controls, anchored on each connector's vertical run. */}
        {layout.edges.map((e) => {
          const mid = verticalAnchor(e.fromPoint, e.toPoint, e.laneX, e.kneeTop, e.closeKnee, e.crossY);
          const edge = model.edges.find((me) => me.from === e.from && me.slot === e.slot && me.to === e.to);
          if (!edge) return null;
          // While placing, only show a (+) on a VALID destination edge (canDropOnEdge).
          // In single mode that offers parent/arm edges (incl. an empty-If arm pointing
          // AT the moving node) while excluding the node's own out-edge; in branch mode
          // it excludes every edge inside the moving subtree (self-insert / cycle).
          if (placement && !isValidTarget(edge)) return null;
          return (
            <button
              key={`ins-${e.from}-${e.slot}-${e.to}`}
              type="button"
              data-testid={placing ? 'placement-target' : 'automation-edge-insert'}
              aria-label={placing ? 'Place the branch here' : 'Insert a step on this edge'}
              onClick={() => (placing ? onPickTarget?.(edge) : onInsert(edge))}
              // z-10 (same as cards, rendered BEFORE them) so a card's open
              // ActionMenu dropdown — which lives inside the card's z-10 stacking
              // context and can extend DOWN past the card — paints OVER these (+)
              // controls instead of being intercepted by them. The (+) sit in the
              // inter-row gap, so no card ever covers a (+) where it must be clicked.
              class={`absolute z-10 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border text-sm font-bold shadow-sm transition-colors ${
                placing
                  ? 'animate-pulse border-brand-500 bg-brand-500 text-white ring-2 ring-brand-200 hover:bg-brand-600'
                  : 'border-stone-300 bg-surface text-stone-500 hover:border-brand-400 hover:text-brand-600'
              }`}
              style={{ left: rem(mid.x), top: rem(mid.y) }}
            >
              +
            </button>
          );
        })}

        {/* Merge (+) controls — ONE per condition that has a single rejoin (C), anchored
            on ITS OWN sub-run of the merged trunk. For NESTED Ifs sharing a continuation
            the inner If's (+) sits higher and the outer's lower (distinct points, not
            stacked). Clicking inserts a step AFTER that branch (both arms flow through it
            before C). A placement (Move/Duplicate) turns it into a drop target. */}
        {model.nodes
              .filter((cn) => cn.node.type === 'condition')
              .map((cn) => {
                const anchor = mergeAnchors.get(cn.id);
                if (!anchor) return null; // no single continuation → no merge (+)
                // During a MOVE or DUPLICATE placement the merge (+) becomes a drop
                // target — "place the branch/copy AFTER this branch's convergence". Gated
                // by the op-aware canPlaceAfterBranch (move = relocate a single step after
                // the merge; duplicate = drop a copy after the merge). In normal mode it
                // inserts a NEW step after the branch.
                const asPlacement =
                  placing && placement != null && canPlaceAfterBranch(model, placement.rootId, cn.id, placement.op);
                if (placing && !asPlacement) return null;
                return (
                  <button
                    key={`merge-${cn.id}`}
                    type="button"
                    data-testid={asPlacement ? 'placement-merge-target' : 'automation-merge-insert'}
                    aria-label={asPlacement ? 'Place the copy after this branch' : 'Insert a step after the branch'}
                    onClick={() => (asPlacement ? onPickMergeTarget?.(cn.id) : onInsertAfterBranch?.(cn.id))}
                    class={`absolute z-10 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border text-sm font-bold shadow-sm transition-colors ${
                      asPlacement
                        ? 'animate-pulse border-brand-500 bg-brand-500 text-white ring-2 ring-brand-200 hover:bg-brand-600'
                        : 'border-violet-300 bg-surface text-violet-500 hover:border-violet-500 hover:text-violet-700'
                    }`}
                    style={{ left: rem(anchor.x), top: rem(anchor.y) }}
                  >
                    +
                  </button>
                );
              })}

        {/* Node cards. */}
        {model.nodes.map((cn) => {
          const pos = layout.positions.get(cn.id)!;
          const dt = displayType(cn.node);
          const isTrigger = cn.node.type === 'trigger';
          const isExit = cn.node.type === 'exit';
          const publishErr = publishErrors?.[cn.id];
          // A SEND node whose channel has no connector is INACTIVE — the runner
          // skips it (ignored as if it doesn't exist). Show it greyed + a badge.
          const sendMedium = ((cn.node as { medium?: string }).medium ?? 'email') as 'email' | 'sms' | 'whatsapp';
          const inactiveSend = dt === 'send' && channels != null && channels[sendMedium] === false;
          const isPaused = cn.node.paused === true;
          const isSkipped = skipped.has(cn.id);
          const muted = inactiveSend || isSkipped;
          // Raise the card whose menu is open ABOVE sibling cards so its dropdown
          // (which can extend down past the card) paints over — and stays clickable
          // over — the next card, instead of being intercepted by it.
          const raised = openMenuId === cn.id;
          const isSelected = selectedNodeId === cn.id;
          return (
            <div
              key={cn.id}
              data-testid={`node-${dt}`}
              data-node-id={cn.id}
              data-selected={isSelected ? 'true' : undefined}
              data-paused={isPaused ? 'true' : undefined}
              data-skipped={isSkipped ? 'true' : undefined}
              data-inactive={inactiveSend ? 'true' : undefined}
              class={`group absolute rounded-xl border shadow-card ${
                raised || isSelected ? 'z-20' : 'z-10'
              } ${muted ? 'bg-stone-100/70' : 'bg-surface'} ${
                isSelected
                  ? 'ring-2 ring-inset ring-brand-500 border-brand-400'
                  : publishErr
                    ? 'ring-1 ring-inset ring-rose-300 border-stone-200'
                    : muted
                      ? 'border-dashed border-stone-300'
                      : 'ring-1 ring-inset ring-stone-200 border-stone-200'
              }`}
              style={{
                left: rem(pos.x - LAYOUT.cardWidth / 2),
                top: rem(pos.y),
                width: rem(LAYOUT.cardWidth),
              }}
            >
              {inactiveSend ? (
                <>
                  <span
                    data-testid="node-inactive"
                    class="absolute -right-2 -top-2 z-30 grid h-5 w-5 place-items-center rounded-full bg-amber-400 text-white shadow ring-2 ring-white"
                  >
                    <svg viewBox="0 0 24 24" fill="currentColor" class="h-3 w-3" aria-hidden="true">
                      <path d="M14.615 1.595a.75.75 0 0 1 .359.852L12.982 9.75h7.268a.75.75 0 0 1 .548 1.262l-10.5 11.25a.75.75 0 0 1-1.272-.71l1.992-7.302H3.75a.75.75 0 0 1-.548-1.262l10.5-11.25a.75.75 0 0 1 .913-.143Z" />
                    </svg>
                  </span>
                  {/* Designed hover balloon (not the native title tooltip). */}
                  <div
                    data-testid="node-inactive-tip"
                    class="pointer-events-none absolute -top-2.5 left-1/2 z-40 hidden w-60 -translate-x-1/2 -translate-y-full group-hover:block"
                  >
                    <div class="theme-fixed relative rounded-lg bg-ink-900 px-3 py-2 text-[11px] leading-snug text-white shadow-xl ring-1 ring-black/5">
                      <span class="inline-flex items-center gap-1 font-semibold text-amber-300">
                        <svg viewBox="0 0 24 24" fill="currentColor" class="h-3 w-3" aria-hidden="true">
                          <path d="M14.615 1.595a.75.75 0 0 1 .359.852L12.982 9.75h7.268a.75.75 0 0 1 .548 1.262l-10.5 11.25a.75.75 0 0 1-1.272-.71l1.992-7.302H3.75a.75.75 0 0 1-.548-1.262l10.5-11.25a.75.75 0 0 1 .913-.143Z" />
                        </svg>
                        Inactive step
                      </span>
                      <p class="mt-0.5 text-stone-300">
                        No {sendMedium === 'email' ? 'email' : sendMedium === 'sms' ? 'SMS' : 'WhatsApp'} connector is
                        connected, so this step is skipped. Connect one in Company&nbsp;settings&nbsp;→&nbsp;Connectors.
                      </p>
                      <span class="absolute left-1/2 top-full h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-[2px] bg-ink-900" />
                    </div>
                  </div>
                </>
              ) : null}
              <div class={`flex items-start justify-between gap-2 p-3 ${inactiveSend ? 'opacity-55' : ''}`}>
                <button
                  type="button"
                  // Exit has no config; every other node opens its editor on click.
                  data-testid={isExit ? undefined : `node-open-${cn.id}`}
                  onClick={isExit ? undefined : () => onOpen(cn)}
                  disabled={isExit}
                  class="min-w-0 flex-1 text-left disabled:cursor-default"
                >
                  <span
                    class={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${
                      muted ? 'bg-stone-100 text-stone-500 ring-stone-200' : NODE_STYLE[dt] ?? NODE_STYLE.exit
                    }`}
                  >
                    {TYPE_LABEL[dt] ?? dt}
                  </span>
                  {isSkipped ? (
                    <span
                      data-testid={isPaused ? 'node-paused' : 'node-skipped'}
                      class="ml-1.5 inline-flex items-center rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 ring-1 ring-inset ring-amber-200"
                    >
                      {isPaused ? 'Paused' : 'Skipped'}
                    </span>
                  ) : null}
                  {activeByNode?.[cn.id] ? (
                    // A span, not a button: it sits inside the card's open-step button.
                    <span
                      data-testid="node-active-count"
                      role="button"
                      tabIndex={0}
                      title={`${activeByNode[cn.id]} ${activeByNode[cn.id] === 1 ? 'person is' : 'people are'} on this step now — click to see who`}
                      onClick={(ev: Event) => {
                        ev.stopPropagation();
                        onShowStepPeople?.(cn);
                      }}
                      onKeyDown={(ev: KeyboardEvent) => {
                        if (ev.key !== 'Enter' && ev.key !== ' ') return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        onShowStepPeople?.(cn);
                      }}
                      class="ml-1.5 inline-flex cursor-pointer items-center rounded-md bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-800 ring-1 ring-inset ring-sky-200 hover:bg-sky-100"
                    >
                      {activeByNode[cn.id]} {dt === 'wait' || dt === 'wait_until' || dt === 'hour_of_day_window' ? 'waiting' : 'here'}
                    </span>
                  ) : null}
                  <p class={`mt-1.5 truncate text-sm font-medium ${muted ? 'text-stone-400' : 'text-ink-900'}`}>
                    {nodeSummary(cn)}
                  </p>
                </button>
                {isTrigger ? null : (
                  <ActionMenu
                    data-testid={`node-actions-${cn.id}`}
                    label="Step actions"
                    onOpenChange={(o) => setOpenMenuId(o ? cn.id : (prev) => (prev === cn.id ? null : prev))}
                    items={[
                      ...(isExit
                        ? []
                        : [{ label: 'Edit step', 'data-testid': 'node-edit', onSelect: () => onOpen(cn) }]),
                      // Move / Duplicate the node + its branch — non-trigger, non-exit
                      // only (an exit is a leaf; the trigger has no menu at all).
                      ...(isExit
                        ? []
                        : [
                            {
                              label: isPaused ? 'Resume step' : 'Pause step',
                              'data-testid': 'node-toggle-pause',
                              onSelect: () => onTogglePause?.(cn, !isPaused),
                            },
                            {
                              label: 'Move to…',
                              'data-testid': 'node-move',
                              onSelect: () => onStartPlacement?.('move', cn),
                            },
                            {
                              label: 'Duplicate…',
                              'data-testid': 'node-duplicate',
                              onSelect: () => onStartPlacement?.('duplicate', cn),
                            },
                          ]),
                      {
                        label: 'Delete step',
                        danger: true,
                        'data-testid': 'node-delete',
                        onSelect: () => onDelete(cn),
                      },
                    ]}
                  />
                )}
              </div>
              {publishErr ? (
                <p data-testid="node-publish-error" class="border-t border-rose-100 bg-rose-50 px-3 py-1.5 text-[11px] text-rose-700">
                  {publishErr}
                </p>
              ) : null}
            </div>
          );
        })}
          </div>
        </div>
      </div>

      <Minimap
        layout={layout}
        viewportRef={viewportRef}
        pad={pad}
        pxPerLayout={scale * unit}
        selectedNodeId={selectedNodeId}
      />
    </div>
  );
}

const MIN_CANVAS_HEIGHT = 320;

/**
 * The height that makes `ref`'s element end exactly at the bottom of the window:
 * the window height, minus where the element starts on the page, minus whatever
 * the page puts below it (following siblings and the bottom padding of each
 * container up to the app's main area). Re-measured on window resize and whenever
 * the page's content changes size (an error banner appearing above it, the text
 * size changing). Absolutely positioned siblings (the mini-map) take no room.
 */
function useFitToWindow(ref: { readonly current: HTMLElement | null }): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const px = (v: string): number => parseFloat(v) || 0;
    const measure = (): void => {
      let below = px(getComputedStyle(el).marginBottom);
      let node: HTMLElement = el;
      while (node.parentElement && node.dataset.testid !== 'app-body') {
        for (let sib = node.nextElementSibling; sib; sib = sib.nextElementSibling) {
          const cs = getComputedStyle(sib);
          if (cs.position === 'absolute' || cs.position === 'fixed' || cs.display === 'none') continue;
          below += sib.getBoundingClientRect().height + px(cs.marginTop) + px(cs.marginBottom);
        }
        const parent: HTMLElement = node.parentElement;
        if (parent.dataset.testid === 'app-body') break;
        const pcs = getComputedStyle(parent);
        below += px(pcs.paddingBottom) + px(pcs.borderBottomWidth) + px(pcs.marginBottom);
        node = parent;
      }
      const top = el.getBoundingClientRect().top + window.scrollY;
      setHeight(Math.max(MIN_CANVAS_HEIGHT, Math.floor(window.innerHeight - top - below)));
    };
    measure();
    window.addEventListener('resize', measure);
    const ro = new ResizeObserver(measure);
    ro.observe(document.body);
    return () => {
      window.removeEventListener('resize', measure);
      ro.disconnect();
    };
  }, [ref]);
  return height;
}

function Connector({ edge }: { edge: LayoutEdge }): JSX.Element {
  const d = orthogonalPath(edge.fromPoint, edge.toPoint, edge.laneX, undefined, edge.kneeTop, edge.closeKnee, edge.crossY);
  const labelPoint = edge.label ? { x: edge.laneX, y: edge.fromPoint.y + 16 } : null;
  return (
    <g>
      <path d={d} fill="none" class="stroke-slate-300" stroke-width={2} />
      {labelPoint ? (
        <text
          x={labelPoint.x}
          y={labelPoint.y}
          dy="-4"
          text-anchor="middle"
          class="fill-stone-400 text-[10px] font-semibold"
        >
          {edge.label}
        </text>
      ) : null}
    </g>
  );
}

/** A layout length (px at the 16px design size) as rem, so it follows the text size. */
function rem(px: number): string {
  return `${px / 16}rem`;
}

/** The root font size in px (the size of 1rem right now). */
function rootRemPx(): number {
  if (typeof document === 'undefined') return 16;
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}
