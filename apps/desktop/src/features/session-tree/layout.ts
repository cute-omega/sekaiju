import type { SessionTree, SessionTreeNode } from "@pi-desktop/shared";

/** Translator used for the node labels and details the layout writes. */
export type SessionTreeLayoutTranslate = (
  key:
    | "sessionTree.revision"
    | "sessionTree.revisionLive"
    | "sessionTree.liveDetail"
    | "sessionTree.archivedDetail",
  options?: Record<string, unknown>,
) => string;

/** One tree row in pixels; nodes are placed on this grid. */
export const TREE_ROW_HEIGHT = 56;
/** One branch column in pixels. The main transcript owns column 0. */
export const TREE_COLUMN_WIDTH = 240;
/** Characters kept in a node label before the detail pane shows the rest. */
const LABEL_CHARS = 56;

export type SessionTreeLayoutNode = {
  id: string;
  kind: "message" | "compaction" | "branch";
  role?: string;
  label: string;
  /** Full text for the detail pane; the label is only a preview. */
  detail: string;
  x: number;
  y: number;
  /** Real transcript id when `id` is namespaced (branch variants). */
  messageId?: string;
  /** Present on a branch head; carries the revision to activate. */
  branch?: { rootUserId: string; index: number; isActive: boolean; live: boolean };
};

export type SessionTreeLayoutEdge = {
  from: string;
  to: string;
  /** `chain` moves down the session; `branch` is a parallel alternative. */
  kind: "chain" | "branch";
};

export type SessionTreeLayout = {
  nodes: SessionTreeLayoutNode[];
  edges: SessionTreeLayoutEdge[];
  width: number;
  height: number;
};

/**
 * Project the host tree onto a grid: the transcript runs down column 0, and
 * every regenerate family gets its own column to the right, stacked under the
 * user turn it forked from. Pure function: no host calls, no React state.
 */
export function buildSessionTreeLayout(
  tree: SessionTree,
  t: SessionTreeLayoutTranslate,
): SessionTreeLayout {
  const nodes: SessionTreeLayoutNode[] = [];
  const edges: SessionTreeLayoutEdge[] = [];
  const rowOf = new Map<string, number>();
  let maxColumn = 0;
  let maxRow = 0;

  const place = (node: SessionTreeLayoutNode, row: number, column: number) => {
    node.x = column;
    node.y = row;
    nodes.push(node);
    maxColumn = Math.max(maxColumn, column);
    maxRow = Math.max(maxRow, row);
    return node;
  };

  tree.messages.forEach((message, index) => {
    rowOf.set(message.id, index);
    place(messageNode(message), index, 0);
    if (index > 0) {
      edges.push({ from: tree.messages[index - 1].id, to: message.id, kind: "chain" });
    }
  });

  // A compaction hangs below the row it summarized, in the main column.
  for (const compaction of tree.compactions) {
    const anchorRow = rowOf.get(compaction.throughMessageId);
    const row = anchorRow === undefined ? tree.messages.length : anchorRow + 0.5;
    place(
      {
        id: compaction.id,
        kind: "compaction",
        label: labelFor(compaction.summary || compaction.id),
        detail: compaction.summary,
        x: 0,
        y: row,
      },
      row,
      0,
    );
    if (anchorRow !== undefined) {
      edges.push({ from: compaction.throughMessageId, to: compaction.id, kind: "chain" });
    }
  }

  const branches = tree.branches
    .map((branch) => ({
      ...branch,
      anchorRow: rowOf.get(branch.rootUserId),
    }))
    .filter((branch): branch is typeof branch & { anchorRow: number } => branch.anchorRow !== undefined)
    .sort((left, right) => left.anchorRow - right.anchorRow);

  branches.forEach((branch, branchColumn) => {
    const column = branchColumn + 1;
    let row = branch.anchorRow + 1;
    for (const revision of branch.revisions) {
      const headId = revisionHeadId(branch.rootUserId, revision.index);
      place(
        {
          id: headId,
          kind: "branch",
          x: column,
          y: row,
          branch: {
            rootUserId: branch.rootUserId,
            index: revision.index,
            isActive: revision.isActive,
            live: revision.live,
          },
          label: revision.live
            ? t("sessionTree.revisionLive", { index: revision.index })
            : t("sessionTree.revision", { index: revision.index }),
          detail: revision.live
            ? t("sessionTree.liveDetail")
            : t("sessionTree.archivedDetail", {
                messages: revision.messageCount,
                createdAt: revision.createdAt,
              }),
        },
        row,
        column,
      );
      edges.push({ from: branch.rootUserId, to: headId, kind: "branch" });
      row += 1;
      let previousNodeId = headId;
      for (const message of revision.messages) {
        const id = `${headId}:${message.id}`;
        place({ ...messageNode(message), id, messageId: message.id }, row, column);
        edges.push({ from: previousNodeId, to: id, kind: "branch" });
        previousNodeId = id;
        row += 1;
      }
      row += 0.5;
    }
  });

  return {
    nodes,
    edges,
    width: Math.max(1, maxColumn + 1) * TREE_COLUMN_WIDTH + 40,
    height: Math.max(1, maxRow + 1) * TREE_ROW_HEIGHT + 40,
  };
}

function revisionHeadId(rootUserId: string, index: number) {
  return `revision:${rootUserId}:${index}`;
}

function messageNode(message: SessionTreeNode): SessionTreeLayoutNode {
  return {
    id: message.id,
    kind: "message",
    role: message.role,
    label: labelFor(message.text || message.toolName || message.role),
    detail: message.text || "",
    x: 0,
    y: 0,
  };
}

function labelFor(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > LABEL_CHARS ? `${flat.slice(0, LABEL_CHARS)}…` : flat;
}
