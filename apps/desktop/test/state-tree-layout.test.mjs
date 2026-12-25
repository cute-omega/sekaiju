import assert from "node:assert/strict";
import test from "node:test";

import {
  STATE_TREE_COLUMN_WIDTH,
  STATE_TREE_NODE_HEIGHT,
  STATE_TREE_NODE_WIDTH,
  STATE_TREE_PADDING,
  STATE_TREE_ROW_HEIGHT,
  buildStateTreeLayout,
  clampStateTreeZoom,
  createStateTreeViewport,
  panStateTreeViewport,
  zoomStateTreeViewport,
  stateTreeNodeDetail,
  STATE_TREE_MIN_ZOOM,
  STATE_TREE_DOT_ZOOM,
} from "../src/features/state-tree/layout.ts";

function state(id, parentId, edgeKind, resourceDepth) {
  return {
    id,
    parentId,
    edgeKind,
    resourceDepth,
    captureStatus: "complete",
    createdAt: "2026-12-25T00:00:00.000Z",
    summary: {
      transitionKind: "user",
      context: {
        messageCount: 1,
        compactionCount: 0,
        messageDelta: 1,
        compactionDelta: 0,
      },
      resource: {
        changed: edgeKind === "resources",
        delta: {
          added: [],
          modified: [],
          deleted: [],
          addedCount: 0,
          modifiedCount: 0,
          deletedCount: 0,
          truncated: false,
        },
        unmanaged: {
          ignored: [],
          ignoredCount: 0,
          ignoredTruncated: false,
          submodules: [],
          lfsPointers: [],
          gitMetadata: false,
        },
      },
    },
  };
}

function listed(states) {
  return {
    sessionId: "s1",
    currentStateId: states.at(-1)?.id ?? null,
    states,
    truncated: false,
  };
}

test("root is on top and context-only states stay on the same layer", () => {
  const layout = buildStateTreeLayout(
    listed([
      state("root", null, "root", 0),
      state("c1", "root", "context", 0),
      state("c2", "c1", "context", 0),
      state("r1", "c2", "resources", 1),
      state("c3", "r1", "context", 1),
    ]),
  );
  const root = layout.nodes.find((node) => node.id === "root");
  const c1 = layout.nodes.find((node) => node.id === "c1");
  const c2 = layout.nodes.find((node) => node.id === "c2");
  const r1 = layout.nodes.find((node) => node.id === "r1");
  const c3 = layout.nodes.find((node) => node.id === "c3");
  assert.equal(root.y, STATE_TREE_PADDING);
  assert.equal(root.y, Math.min(...layout.nodes.map((node) => node.y)));
  assert.equal(c1.y, root.y);
  assert.equal(c2.y, root.y);
  assert.equal(r1.y, c2.y + STATE_TREE_ROW_HEIGHT);
  assert.equal(c3.y, r1.y);
  assert.deepEqual(
    layout.edges.map((edge) => [edge.from, edge.to, edge.kind]),
    [
      ["root", "c1", "context"],
      ["c1", "c2", "context"],
      ["c2", "r1", "resources"],
      ["r1", "c3", "context"],
    ],
  );
});

test("siblings in one layer get separate columns and never overlap", () => {
  const layout = buildStateTreeLayout(
    listed([
      state("root", null, "root", 0),
      state("a", "root", "context", 0),
      state("b", "root", "context", 0),
      state("c", "root", "context", 0),
      state("down", "root", "resources", 1),
      state("side", "root", "context", 1),
    ]),
  );
  const layer0 = layout.nodes
    .filter((node) => node.layer === 0)
    .sort((left, right) => left.x - right.x);
  assert.equal(layer0.length, 4);
  for (let index = 1; index < layer0.length; index += 1) {
    const gap = layer0[index].x - layer0[index - 1].x;
    assert.ok(gap >= STATE_TREE_NODE_WIDTH, `layer-0 gap was ${gap}`);
    assert.equal(gap, STATE_TREE_COLUMN_WIDTH);
  }
  for (const node of layout.nodes) {
    for (const other of layout.nodes) {
      if (node.id === other.id || node.layer !== other.layer) continue;
      const separated =
        node.x + STATE_TREE_NODE_WIDTH <= other.x ||
        other.x + STATE_TREE_NODE_WIDTH <= node.x;
      assert.ok(separated, `${node.id} and ${other.id} overlap`);
    }
  }
  assert.equal(layout.maxColumns, 4);
  assert.ok(layout.width >= STATE_TREE_PADDING * 2 + 4 * STATE_TREE_COLUMN_WIDTH - 40);
  assert.ok(
    layout.height >=
      STATE_TREE_PADDING * 2 +
        2 * STATE_TREE_ROW_HEIGHT -
        (STATE_TREE_ROW_HEIGHT - STATE_TREE_NODE_HEIGHT),
  );
});

test("a child with a missing parent is still placed without a dangling edge", () => {
  const layout = buildStateTreeLayout(
    listed([state("orphan", "missing", "context", 2)]),
  );
  assert.equal(layout.nodes.length, 1);
  assert.equal(layout.edges.length, 0);
  assert.equal(layout.nodes[0].layer, 2);
  assert.equal(layout.nodes[0].y, STATE_TREE_PADDING + 2 * STATE_TREE_ROW_HEIGHT);
});

test("an empty session yields an empty layout", () => {
  const layout = buildStateTreeLayout(listed([]));
  assert.equal(layout.nodes.length, 0);
  assert.equal(layout.edges.length, 0);
  assert.equal(layout.maxLayer, 0);
});

test("zoom clamps and preserves the chosen anchor; pan is additive", () => {
  assert.equal(clampStateTreeZoom(0.01), STATE_TREE_MIN_ZOOM);
  assert.equal(STATE_TREE_MIN_ZOOM, 0.12);
  assert.equal(clampStateTreeZoom(99), 1.8);
  assert.equal(clampStateTreeZoom(Number.NaN), 1);

  const viewport = createStateTreeViewport();
  const zoomed = zoomStateTreeViewport(viewport, 2, { x: 100, y: 50 });
  assert.equal(zoomed.zoom, 1.8);
  // The point under the anchor stays under the anchor.
  assert.equal((100 - zoomed.x) / zoomed.zoom, 100);
  assert.equal((50 - zoomed.y) / zoomed.zoom, 50);
  const panned = panStateTreeViewport(zoomed, 12, -7);
  assert.deepEqual(panned, { zoom: 1.8, x: zoomed.x + 12, y: zoomed.y - 7 });
  assert.equal(STATE_TREE_NODE_HEIGHT > 0, true);
});

test("node detail degrades card -> circle -> dot", () => {
  assert.equal(stateTreeNodeDetail(1, false), "card");
  assert.equal(stateTreeNodeDetail(1, true), "circle");
  assert.equal(stateTreeNodeDetail(STATE_TREE_DOT_ZOOM, true), "dot");
  assert.equal(stateTreeNodeDetail(STATE_TREE_DOT_ZOOM - 0.01, false), "dot");
  assert.equal(stateTreeNodeDetail(STATE_TREE_DOT_ZOOM + 0.01, true), "circle");
  assert.equal(stateTreeNodeDetail(STATE_TREE_MIN_ZOOM, false), "dot");
});
