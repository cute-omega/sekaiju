import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSessionTreeLayout,
  TREE_COLUMN_WIDTH,
  TREE_ROW_HEIGHT,
} from "../src/features/session-tree/layout.ts";

const translate = (key, options = {}) =>
  Object.keys(options).length === 0 ? key : `${key}:${JSON.stringify(options)}`;
const layoutOf = (tree, t = translate) => buildSessionTreeLayout(tree, t);

function node(id, role, text) {
  return { id, role, createdAt: "2026-10-19T10:00:00Z", text };
}

function tree(overrides = {}) {
  return {
    sessionId: "s1",
    leafId: "a1",
    running: false,
    messages: [],
    compactions: [],
    branches: [],
    truncated: false,
    ...overrides,
  };
}

test("a plain transcript is one downward chain", () => {
  const layout = layoutOf(
    tree({
      messages: [node("u1", "user", "Build a REST API"), node("a1", "assistant", "Creating routes")],
    }),
  );
  assert.equal(layout.nodes.length, 2);
  assert.deepEqual(
    layout.nodes.map((entry) => [entry.id, entry.x, entry.y]),
    [
      ["u1", 0, 0],
      ["a1", 0, 1],
    ],
  );
  assert.deepEqual(layout.edges, [{ from: "u1", to: "a1", kind: "chain" }]);
  assert.equal(layout.width, TREE_COLUMN_WIDTH + 40);
  assert.equal(layout.height, TREE_ROW_HEIGHT * 2 + 40);
});

test("a compaction hangs under the row it summarized", () => {
  const layout = layoutOf(
    tree({
      messages: [node("u1", "user", "one"), node("a1", "assistant", "two")],
      compactions: [
        {
          id: "c1",
          createdAt: "2026-10-19T10:00:02Z",
          summary: "context compacted",
          throughMessageId: "a1",
        },
      ],
    }),
  );
  const compaction = layout.nodes.find((entry) => entry.id === "c1");
  assert.ok(compaction);
  assert.equal(compaction.kind, "compaction");
  assert.equal(compaction.x, 0);
  assert.equal(compaction.y, 1.5);
  assert.deepEqual(
    layout.edges.find((edge) => edge.to === "c1"),
    { from: "a1", to: "c1", kind: "chain" },
  );
});

test("a regenerate family becomes a parallel column under its user turn", () => {
  const layout = layoutOf(
    tree({
      messages: [node("u1", "user", "question"), node("a1", "assistant", "answer")],
      branches: [
        {
          rootUserId: "u1",
          revisions: [
            {
              index: 1,
              isActive: false,
              createdAt: "2026-10-19T10:00:03Z",
              messageCount: 1,
              live: false,
              messages: [node("v1", "assistant", "alternative")],
            },
            {
              index: 2,
              isActive: true,
              createdAt: "2026-10-19T10:00:04Z",
              messageCount: 2,
              live: true,
              messages: [node("a1", "assistant", "answer"), node("t1", "tool", "bash")],
            },
          ],
        },
      ],
    }),
  );

  const head1 = layout.nodes.find((entry) => entry.kind === "branch" && entry.branch?.index === 1);
  const head2 = layout.nodes.find((entry) => entry.kind === "branch" && entry.branch?.index === 2);
  assert.ok(head1 && head2);
  assert.equal(head1.x, 1);
  assert.equal(head1.y, 1, "first variant starts one row below the user turn");
  assert.equal(head2.x, 1, "variants of one family share a column");
  assert.equal(head2.y, 3.5, "the second variant stacks below the first variant's rows");
  assert.equal(head1.branch.rootUserId, "u1");
  assert.equal(head2.branch.live, true);

  // The branch head hangs off the user turn, not off the transcript tail.
  assert.deepEqual(
    layout.edges.filter((edge) => edge.kind === "branch" && edge.from === "u1").map((edge) => edge.to),
    ["revision:u1:1", "revision:u1:2"],
  );
  const variantMessage = layout.nodes.find((entry) => entry.id === "revision:u1:1:v1");
  assert.ok(variantMessage);
  assert.equal(variantMessage.x, 1);
  assert.deepEqual(
    layout.edges.find((edge) => edge.to === "revision:u1:1:v1"),
    { from: "revision:u1:1", to: "revision:u1:1:v1", kind: "branch" },
  );
});

test("a long label is shortened for the canvas", () => {
  const layout = layoutOf(
    tree({ messages: [node("u1", "user", "x".repeat(200))] }),
  );
  const label = layout.nodes[0].label;
  assert.ok(label.endsWith("…"));
  assert.ok(label.length < 80);
  assert.equal(layout.nodes[0].detail.length, 200);
});

test("a branch whose root is missing is skipped, not drawn at the top", () => {
  const layout = layoutOf(
    tree({
      messages: [node("u1", "user", "question")],
      branches: [
        {
          rootUserId: "gone",
          revisions: [
            {
              index: 1,
              isActive: false,
              createdAt: "2026-10-19T10:00:03Z",
              messageCount: 1,
              live: false,
              messages: [node("v1", "assistant", "orphan")],
            },
          ],
        },
      ],
    }),
  );
  assert.equal(layout.nodes.filter((entry) => entry.kind === "branch").length, 0);
});

test("revision labels and details come from the translator", () => {
  const calls = [];
  const t = (key, options) => {
    calls.push([key, options]);
    return `${key}:${options?.index ?? options?.messages ?? ""}`;
  };
  const layout = layoutOf(
    tree({
      messages: [node("u1", "user", "question")],
      branches: [
        {
          rootUserId: "u1",
          revisions: [
            {
              index: 1,
              isActive: false,
              createdAt: "2026-10-19T10:00:03Z",
              messageCount: 2,
              live: false,
              messages: [node("v1", "assistant", "alternative")],
            },
            {
              index: 2,
              isActive: true,
              createdAt: "2026-10-19T10:00:04Z",
              messageCount: 1,
              live: true,
              messages: [node("a1", "assistant", "answer")],
            },
          ],
        },
      ],
    }),
    t,
  );

  const archived = layout.nodes.find(
    (entry) => entry.kind === "branch" && entry.branch?.index === 1,
  );
  const live = layout.nodes.find(
    (entry) => entry.kind === "branch" && entry.branch?.index === 2,
  );
  assert.equal(archived?.label, "sessionTree.revision:1");
  assert.equal(archived?.detail, "sessionTree.archivedDetail:2");
  assert.equal(live?.label, "sessionTree.revisionLive:2");
  assert.equal(live?.detail, "sessionTree.liveDetail:");
  assert.deepEqual(
    calls.filter(([key]) => key === "sessionTree.revision" || key === "sessionTree.revisionLive"),
    [
      ["sessionTree.revision", { index: 1 }],
      ["sessionTree.revisionLive", { index: 2 }],
    ],
  );
  assert.deepEqual(
    calls.find(([key]) => key === "sessionTree.archivedDetail")?.[1],
    { messages: 2, createdAt: "2026-10-19T10:00:03Z" },
  );
  assert.ok(calls.some(([key]) => key === "sessionTree.liveDetail"));
});
