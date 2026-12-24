import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { SessionTree } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useAppStore } from "../stores/app-store";
import {
  focusComposerInput,
  sessionTreeForkAnchor,
  sessionTreeMutationAccess,
} from "../features/session-tree/actions";
import {
  TREE_COLUMN_WIDTH,
  TREE_ROW_HEIGHT,
  buildSessionTreeLayout,
  type SessionTreeLayoutNode,
} from "../features/session-tree/layout";
import { Badge, Button, OverlayBackdrop, TooltipButton } from "./ui";
import { IconClose } from "./icons";

/** Rendered chip height; the SVG edge maths needs the same value. */
const NODE_HEIGHT = 28;

/**
 * Read the session as a tree, then act on a node.
 *
 * The transcript is the vertical chain; every regenerate family of a user turn
 * becomes a parallel column under that turn. Switching a branch rewrites the
 * live transcript through the host, so the user keeps typing in the composer
 * afterwards — this surface never appends messages itself.
 */
export function SessionTreeDialog({
  sessionId,
  onClose,
}: {
  sessionId: string;
  onClose: () => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const [tree, setTree] = useState<SessionTree | null>(null);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const session = useAppStore((state) =>
    state.sessions.find((entry) => entry.id === sessionId),
  );

  const load = useCallback(async () => {
    try {
      setFailed(false);
      setActionError(false);
      const next = await api.getSessionTree(sessionId);
      setTree(next);
      setSelectedId((current) => current ?? next.leafId);
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const layout = useMemo(
    () => (tree ? buildSessionTreeLayout(tree, t) : null),
    [t, tree],
  );
  const selected = layout?.nodes.find((node) => node.id === selectedId) ?? null;
  const forkAnchor = sessionTreeForkAnchor(selected);
  const { canSwitch, canFork } = sessionTreeMutationAccess(sessionId, session, tree);

  const closeWithComposerFocus = useCallback(() => {
    onClose();
    focusComposerInput();
  }, [onClose]);

  const switchTo = useCallback(
    async (node: SessionTreeLayoutNode) => {
      if (!node.branch || !canSwitch || busy) return false;
      setBusy(true);
      setActionError(false);
      try {
        const switched = await useAppStore
          .getState()
          .activateMessageRevision(node.branch.rootUserId, node.branch.index);
        if (!switched) {
          setActionError(true);
          return false;
        }
        return await load();
      } catch {
        setActionError(true);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, canSwitch, load],
  );

  const continueHere = useCallback(
    async (node: SessionTreeLayoutNode) => {
      if (node.branch) {
        if (await switchTo(node)) closeWithComposerFocus();
        return;
      }
      if (node.id === tree?.leafId) closeWithComposerFocus();
    },
    [closeWithComposerFocus, switchTo, tree],
  );

  const forkHere = useCallback(
    async (node: SessionTreeLayoutNode) => {
      const anchor = sessionTreeForkAnchor(node);
      if (busy || !canFork || !anchor) return;
      setBusy(true);
      try {
        const result = await api.forkSession(sessionId, undefined, anchor);
        await useAppStore.getState().refreshSessions();
        await useAppStore.getState().selectSession(result.session.id);
        onClose();
      } catch {
        setFailed(true);
      } finally {
        setBusy(false);
      }
    },
    [busy, canFork, onClose, sessionId],
  );

  const dialog = (
    <OverlayBackdrop
      className="overlay session-tree-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog session-tree-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-tree-title"
        tabIndex={-1}
        style={{
          display: "flex",
          flexDirection: "column",
          width: "min(960px, 94vw)",
          height: "78vh",
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <header
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 14px",
            borderBottom: "1px solid var(--border, rgba(128,128,128,0.25))",
          }}
        >
          <h2 id="session-tree-title" style={{ margin: 0, fontSize: "var(--text-base, 14px)" }}>
            {t("sessionTree.title")}
          </h2>
          {tree?.running ? <Badge tone="warning">{t("sessionTree.running")}</Badge> : null}
          {tree?.truncated ? <Badge>{t("sessionTree.truncated")}</Badge> : null}
          <span style={{ marginLeft: "auto" }} />
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void load()}>
            {t("sessionTree.refresh")}
          </Button>
          <TooltipButton
            tooltip={t("sessionTree.close")}
            ariaLabel={t("sessionTree.close")}
            onClick={onClose}
          >
            <IconClose size={14} />
          </TooltipButton>
        </header>

        {actionError ? (
          <div
            role="alert"
            style={{
              padding: "8px 14px",
              borderBottom: "1px solid var(--border, rgba(128,128,128,0.25))",
            }}
          >
            {t("sessionTree.switchFailed")}
          </div>
        ) : null}

        <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, overflow: "auto", position: "relative" }}>
            {failed ? (
              <div style={centeredStyle}>{t("sessionTree.error")}</div>
            ) : !layout ? (
              <div style={centeredStyle}>{t("sessionTree.loading")}</div>
            ) : layout.nodes.length === 0 ? (
              <div style={centeredStyle}>{t("sessionTree.empty")}</div>
            ) : (
              <div style={{ position: "relative", width: layout.width, height: layout.height }}>
                <svg
                  width={layout.width}
                  height={layout.height}
                  style={{ position: "absolute", inset: 0 }}
                  aria-hidden="true"
                >
                  {layout.edges.map((edge) => {
                    const from = layout.nodes.find((node) => node.id === edge.from);
                    const to = layout.nodes.find((node) => node.id === edge.to);
                    if (!from || !to) return null;
                    return (
                      <line
                        key={`${edge.from}->${edge.to}`}
                        x1={nodeCenterX(from.x)}
                        y1={nodeCenterY(from.y)}
                        x2={nodeCenterX(to.x)}
                        y2={nodeCenterY(to.y)}
                        stroke="currentColor"
                        strokeOpacity={edge.kind === "branch" ? 0.45 : 0.25}
                        strokeDasharray={edge.kind === "branch" ? "4 3" : undefined}
                        strokeWidth={1.2}
                      />
                    );
                  })}
                </svg>
                {layout.nodes.map((node) => {
                  const isLeaf = node.id === tree?.leafId;
                  const isSelected = node.id === selectedId;
                  return (
                    <Button
                      key={node.id}
                      size="sm"
                      variant={isSelected ? "primary" : "secondary"}
                      aria-pressed={isSelected}
                      aria-current={isLeaf ? "true" : undefined}
                      onClick={() => {
                        setSelectedId(node.id);
                        setActionError(false);
                      }}
                      style={{
                        position: "absolute",
                        left: node.x * TREE_COLUMN_WIDTH + 20,
                        top: node.y * TREE_ROW_HEIGHT + 20,
                        width: TREE_COLUMN_WIDTH - 40,
                        justifyContent: "flex-start",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        opacity: node.branch ? 0.95 : 1,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: "50%",
                          flex: "0 0 auto",
                          background: "currentColor",
                          opacity: node.branch ? 0.5 : node.role === "user" ? 0.9 : 0.4,
                        }}
                      />
                      {node.label || t("sessionTree.none")}
                    </Button>
                  );
                })}
              </div>
            )}
          </div>

          <aside
            aria-label={t("sessionTree.detail")}
            style={{
              width: 300,
              flex: "0 0 300px",
              borderLeft: "1px solid var(--border, rgba(128,128,128,0.25))",
              overflow: "auto",
              padding: 12,
            }}
          >
            {selected ? (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <strong>{t("sessionTree.detail")}</strong>
                  <Badge>{selected.kind}</Badge>
                  {selected.role ? <Badge>{selected.role}</Badge> : null}
                </div>
                <p style={{ margin: "8px 0", opacity: 0.7, wordBreak: "break-word" }}>
                  {selected.id}
                </p>
                <p style={{ margin: "8px 0", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {selected.detail || t("sessionTree.none")}
                </p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 12 }}>
                  {selected.branch ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!canSwitch || busy}
                      onClick={() => void switchTo(selected)}
                    >
                      {busy ? t("sessionTree.switching") : t("sessionTree.switchBranch")}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || !(selected.branch ? canSwitch : selected.id === tree?.leafId)}
                    onClick={() => void continueHere(selected)}
                  >
                    {t("sessionTree.continueHere")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || !canFork || !forkAnchor}
                    onClick={() => void forkHere(selected)}
                  >
                    {t("sessionTree.forkHere")}
                  </Button>
                </div>
              </>
            ) : (
              <p style={{ opacity: 0.7 }}>{t("sessionTree.selectNode")}</p>
            )}
          </aside>
        </div>
      </div>
    </OverlayBackdrop>
  );

  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}

const centeredStyle = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  height: "100%",
  padding: 24,
  textAlign: "center" as const,
  opacity: 0.75,
};

/** Half a column / row: edges meet the centre of each node chip. */
function nodeCenterX(column: number) {
  return column * TREE_COLUMN_WIDTH + 20 + (TREE_COLUMN_WIDTH - 40) / 2;
}

function nodeCenterY(row: number) {
  return row * TREE_ROW_HEIGHT + 20 + NODE_HEIGHT / 2;
}
