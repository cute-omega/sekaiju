import type { SessionStateList, SessionStateNode } from "@pi-desktop/shared";

/** One state-tree layer column in CSS pixels. */
export const STATE_TREE_COLUMN_WIDTH = 232;
/** One resource-depth layer row in CSS pixels. */
export const STATE_TREE_ROW_HEIGHT = 112;
/** Outer padding around the canvas. */
export const STATE_TREE_PADDING = 32;
/** Node chip width inside one column. */
export const STATE_TREE_NODE_WIDTH = STATE_TREE_COLUMN_WIDTH - 40;
export const STATE_TREE_NODE_HEIGHT = 56;

export type StateTreeLayoutNode = {
  id: string;
  state: SessionStateNode;
  /** Layer index (y = resourceDepth). */
  layer: number;
  /** Position inside its layer (x = column). */
  column: number;
  x: number;
  y: number;
};

export type StateTreeLayoutEdge = {
  from: string;
  to: string;
  /** `context` is a parallel edge inside one layer; `resources` moves down. */
  kind: "context" | "resources";
};

export type StateTreeLayout = {
  nodes: StateTreeLayoutNode[];
  edges: StateTreeLayoutEdge[];
  width: number;
  height: number;
  maxLayer: number;
  maxColumns: number;
};

/**
 * Lay out the immutable state tree: y is the resource depth (root at the top),
 * context-only children stay in their parent's layer and are placed side by side
 * in creation order, and every node in a layer gets its own column so siblings
 * and parallel branches never overlap.
 */
export function buildStateTreeLayout(list: SessionStateList): StateTreeLayout {
  const layers = new Map<number, SessionStateNode[]>();
  for (const state of list.states) {
    const layer =
      state.edgeKind === "root" ? 0 : Math.max(0, Math.round(state.resourceDepth));
    const bucket = layers.get(layer);
    if (bucket) bucket.push(state);
    else layers.set(layer, [state]);
  }

  const nodes: StateTreeLayoutNode[] = [];
  const byId = new Map<string, StateTreeLayoutNode>();
  const sortedLayers = [...layers.keys()].sort((left, right) => left - right);
  let maxColumns = 0;
  let maxLayer = 0;
  for (const layer of sortedLayers) {
    const states = layers.get(layer) ?? [];
    maxLayer = Math.max(maxLayer, layer);
    maxColumns = Math.max(maxColumns, states.length);
    states.forEach((state, column) => {
      const node: StateTreeLayoutNode = {
        id: state.id,
        state,
        layer,
        column,
        x: STATE_TREE_PADDING + column * STATE_TREE_COLUMN_WIDTH,
        y: STATE_TREE_PADDING + layer * STATE_TREE_ROW_HEIGHT,
      };
      nodes.push(node);
      byId.set(node.id, node);
    });
  }

  const edges: StateTreeLayoutEdge[] = [];
  for (const state of list.states) {
    if (!state.parentId) continue;
    const parent = byId.get(state.parentId);
    const child = byId.get(state.id);
    if (!parent || !child) continue;
    edges.push({
      from: parent.id,
      to: child.id,
      kind: state.edgeKind === "resources" ? "resources" : "context",
    });
  }

  return {
    nodes,
    edges,
    width:
      STATE_TREE_PADDING * 2 +
      Math.max(1, maxColumns) * STATE_TREE_COLUMN_WIDTH -
      (STATE_TREE_COLUMN_WIDTH - STATE_TREE_NODE_WIDTH),
    height:
      STATE_TREE_PADDING * 2 +
      (sortedLayers.length === 0 ? 0 : (maxLayer + 1) * STATE_TREE_ROW_HEIGHT) -
      (STATE_TREE_ROW_HEIGHT - STATE_TREE_NODE_HEIGHT),
    maxLayer,
    maxColumns,
  };
}

export type StateTreeViewport = {
  zoom: number;
  x: number;
  y: number;
};

export const STATE_TREE_MIN_ZOOM = 0.12;
export const STATE_TREE_MAX_ZOOM = 1.8;

/** At or below this zoom every node collapses to a dot (macro view). */
export const STATE_TREE_DOT_ZOOM = 0.4;

/** How one node renders: full card, simplified circle, or macro dot. */
export type StateTreeNodeDetail = "card" | "circle" | "dot";

/**
 * Zoomed far out wins over the manual toggle so the tree always degrades to
 * dots in macro view; otherwise the toggle decides circle vs card.
 */
export function stateTreeNodeDetail(zoom: number, simplified: boolean): StateTreeNodeDetail {
  if (zoom <= STATE_TREE_DOT_ZOOM) return "dot";
  return simplified ? "circle" : "card";
}

export function clampStateTreeZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(STATE_TREE_MAX_ZOOM, Math.max(STATE_TREE_MIN_ZOOM, zoom));
}

export function createStateTreeViewport(): StateTreeViewport {
  return { zoom: 1, x: 0, y: 0 };
}

/** Zoom around a viewport-space anchor; omitted anchor keeps top-left fixed. */
export function zoomStateTreeViewport(
  viewport: StateTreeViewport,
  nextZoom: number,
  anchor?: { x: number; y: number },
): StateTreeViewport {
  const zoom = clampStateTreeZoom(nextZoom);
  if (!anchor) return { ...viewport, zoom };
  const ratio = zoom / viewport.zoom;
  return {
    zoom,
    x: anchor.x - (anchor.x - viewport.x) * ratio,
    y: anchor.y - (anchor.y - viewport.y) * ratio,
  };
}

export function panStateTreeViewport(
  viewport: StateTreeViewport,
  dx: number,
  dy: number,
): StateTreeViewport {
  return {
    ...viewport,
    x: viewport.x + dx,
    y: viewport.y + dy,
  };
}
