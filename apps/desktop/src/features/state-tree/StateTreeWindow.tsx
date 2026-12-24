import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  SessionStateList,
  SessionStateNode,
  SessionStatePreview,
  SessionStateSummary,
} from "@pi-desktop/shared";
import { stateTreeBridge } from "../../lib/state-tree-bridge";
import { Badge, Button } from "../../components/ui";
import { IconRefresh, IconWorkflow } from "../../components/icons";
import {
  STATE_TREE_NODE_HEIGHT,
  STATE_TREE_NODE_WIDTH,
  buildStateTreeLayout,
  createStateTreeViewport,
  panStateTreeViewport,
  zoomStateTreeViewport,
  type StateTreeLayoutNode,
  type StateTreeViewport,
} from "./layout";
import {
  createStatePreviewCache,
  type StatePreviewEntry,
} from "./preview-cache";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function edgeLabel(t: (key: string) => string, edgeKind: string): string {
  if (edgeKind === "root") return t("stateTree.root");
  if (edgeKind === "resources") return t("stateTree.resources");
  return t("stateTree.context");
}

function statePreviewText(summary: SessionStateSummary): string {
  return (
    summary.context.lastAssistantPreview ||
    summary.context.lastUserPreview ||
    summary.transitionKind
  );
}

function nodeCenter(node: StateTreeLayoutNode): { x: number; y: number } {
  return {
    x: node.x + STATE_TREE_NODE_WIDTH / 2,
    y: node.y + STATE_TREE_NODE_HEIGHT / 2,
  };
}

/** Tiny inline preview card for hover/focus. All content is immutable state data. */
function StatePreviewCard({
  entry,
  previewId,
  onRetry,
}: {
  entry: StatePreviewEntry | undefined;
  previewId: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (!entry || entry.status === "loading") {
    return (
      <div id={previewId} role="tooltip" className="state-tree-preview">
        <p className="state-tree-preview-muted">{t("stateTree.previewLoading")}</p>
      </div>
    );
  }
  if (entry.status === "error") {
    return (
      <div id={previewId} role="tooltip" className="state-tree-preview">
        <p className="state-tree-preview-error">{t("stateTree.previewError")}</p>
        <p className="state-tree-preview-muted">{entry.message}</p>
        <Button type="button" size="sm" variant="secondary" onClick={onRetry}>
          {t("stateTree.previewRetry")}
        </Button>
      </div>
    );
  }
  const preview: SessionStatePreview = entry.preview;
  const { context, resource } = preview;
  return (
    <div id={previewId} role="tooltip" className="state-tree-preview">
      <div className="state-tree-preview-head">
        <strong>{edgeLabel(t, preview.edgeKind)}</strong>
        <span>{t("stateTree.layer", { depth: preview.resourceDepth })}</span>
        {preview.captureStatus === "incomplete" ? (
          <Badge tone="warning">{t("stateTree.incomplete")}</Badge>
        ) : null}
      </div>
      {preview.captureError ? (
        <p className="state-tree-preview-error">
          {t("stateTree.captureError")}: {preview.captureError}
        </p>
      ) : null}
      <section className="state-tree-preview-section">
        <h3>{t("stateTree.contextTitle")}</h3>
        <p className="state-tree-preview-muted">
          {t("stateTree.messages", { n: context.messageCount })} ·{" "}
          {t("stateTree.compactions", { n: context.compactionCount })}
          {context.messageDelta !== 0
            ? ` · ${context.messageDelta > 0 ? "+" : ""}${context.messageDelta}`
            : ""}
        </p>
        {context.lastUserPreview ? (
          <p className="state-tree-preview-line">
            <span>{t("stateTree.lastUser")}:</span> {context.lastUserPreview}
          </p>
        ) : null}
        {context.lastAssistantPreview ? (
          <p className="state-tree-preview-line">
            <span>{t("stateTree.lastAssistant")}:</span> {context.lastAssistantPreview}
          </p>
        ) : null}
        {context.modelId || context.providerId ? (
          <p className="state-tree-preview-muted">
            {[context.providerId, context.modelId, context.mode, context.thinkingLevel]
              .filter(Boolean)
              .join(" · ")}
          </p>
        ) : null}
      </section>
      <section className="state-tree-preview-section">
        <h3>{t("stateTree.resourceTitle")}</h3>
        <p className="state-tree-preview-muted">
          {resource.changed ? t("stateTree.changed") : t("stateTree.unchanged")}
          {resource.changed ? (
            <>
              {" · "}
              {t("stateTree.added", { n: resource.delta.addedCount })}
              {" · "}
              {t("stateTree.modified", { n: resource.delta.modifiedCount })}
              {" · "}
              {t("stateTree.deleted", { n: resource.delta.deletedCount })}
            </>
          ) : null}
        </p>
        {resource.changed && resource.delta.added.length > 0 ? (
          <p className="state-tree-preview-paths">
            {resource.delta.added.join(", ")}
          </p>
        ) : null}
        {resource.changed && resource.delta.modified.length > 0 ? (
          <p className="state-tree-preview-paths">
            {resource.delta.modified.join(", ")}
          </p>
        ) : null}
        {resource.changed && resource.delta.deleted.length > 0 ? (
          <p className="state-tree-preview-paths">
            {resource.delta.deleted.join(", ")}
          </p>
        ) : null}
        {resource.delta.truncated ? (
          <p className="state-tree-preview-muted">{t("stateTree.pathsTruncated")}</p>
        ) : null}
        {resource.unmanaged.ignoredCount > 0 ? (
          <p className="state-tree-preview-muted">
            {t("stateTree.unmanagedIgnored", { n: resource.unmanaged.ignoredCount })}
          </p>
        ) : null}
        {resource.unmanaged.submodules.length > 0 ? (
          <p className="state-tree-preview-muted">
            {t("stateTree.unmanagedSubmodules", {
              n: resource.unmanaged.submodules.length,
            })}
          </p>
        ) : null}
        {resource.unmanaged.lfsPointers.length > 0 ? (
          <p className="state-tree-preview-muted">
            {t("stateTree.unmanagedLfs", { n: resource.unmanaged.lfsPointers.length })}
          </p>
        ) : null}
        {resource.unmanaged.gitMetadata ? (
          <p className="state-tree-preview-muted">{t("stateTree.gitMetadata")}</p>
        ) : null}
      </section>
    </div>
  );
}

function StateTreeNodeView({
  node,
  list,
  activePreviewId,
  selectedId,
  previewEntry,
  onSelect,
  onHover,
  onFocus,
  onBlur,
  onRetry,
}: {
  node: StateTreeLayoutNode;
  list: SessionStateList;
  activePreviewId: string | null;
  selectedId: string | null;
  previewEntry: StatePreviewEntry | undefined;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
  onFocus: (id: string | null) => void;
  onBlur: (id: string | null) => void;
  onRetry: (id: string) => void;
}) {
  const { t } = useTranslation();
  const previewId = `state-tree-preview-${node.id}`;
  const open = activePreviewId === node.id;
  const isCurrent = list.currentStateId === node.id;
  const isSelected = selectedId === node.id;
  const failure = node.state.summary.captureError;
  return (
    <div
      className="state-tree-node-wrap"
      data-state-id={node.id}
      style={{
        left: node.x,
        top: node.y,
        width: STATE_TREE_NODE_WIDTH,
        height: STATE_TREE_NODE_HEIGHT,
      }}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onFocus(node.id)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onBlur(null);
        }
      }}
    >
      <Button
        type="button"
        size="sm"
        variant={isSelected ? "primary" : "secondary"}
        className={`state-tree-node state-tree-node-${node.state.edgeKind} state-tree-node-depth-${node.layer}${isCurrent ? " is-current" : ""}${failure ? " is-incomplete" : ""}`}
        aria-pressed={isSelected}
        aria-current={isCurrent ? "true" : undefined}
        aria-describedby={open ? previewId : undefined}
        data-edge-kind={node.state.edgeKind}
        data-capture-status={node.state.captureStatus}
        data-can-switch="false"
        onClick={() => onSelect(node.id)}
      >
        <span className="state-tree-node-dot" aria-hidden="true" />
        <span className="state-tree-node-text">
          <span className="state-tree-node-title">
            {edgeLabel(t, node.state.edgeKind)}
            {isCurrent ? ` · ${t("stateTree.current")}` : ""}
          </span>
          <span className="state-tree-node-sub">
            {statePreviewText(node.state.summary)}
          </span>
        </span>
        <span className="state-tree-node-depth">
          {t("stateTree.layer", { depth: node.layer })}
        </span>
        {failure ? (
          <span className="state-tree-node-warning" aria-hidden="true">
            !
          </span>
        ) : null}
      </Button>
      {open ? (
        <StatePreviewCard
          entry={previewEntry}
          previewId={previewId}
          onRetry={() => onRetry(node.id)}
        />
      ) : null}
    </div>
  );
}

export function StateTreeWindow({ sessionId }: { sessionId: string | null }) {
  const { t } = useTranslation();
  const bridge = useMemo(() => {
    try {
      return stateTreeBridge();
    } catch {
      return null;
    }
  }, []);
  const [listState, setListState] = useState<
    | { status: "loading" }
    | { status: "ready"; list: SessionStateList }
    | { status: "error"; message: string }
  >({ status: "loading" });
  const [viewport, setViewport] = useState<StateTreeViewport>(createStateTreeViewport);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const loadGeneration = useRef(0);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const cache = useMemo(
    () =>
      sessionId && bridge
        ? createStatePreviewCache((stateId) => bridge.preview(sessionId, stateId))
        : null,
    [bridge, sessionId],
  );
  const activePreviewId = focusedId ?? hoveredId;
  const subscribePreview = useCallback(
    (listener: () => void) => cache?.subscribe(listener) ?? (() => undefined),
    [cache],
  );
  const previewEntry = useSyncExternalStore(
    subscribePreview,
    () => (cache && activePreviewId ? cache.peek(activePreviewId) : undefined),
    () => undefined,
  );

  useEffect(() => {
    document.title = t("stateTree.windowTitle");
  }, [t]);

  const refresh = useCallback(async () => {
    if (!bridge || !sessionId) return;
    const generation = ++loadGeneration.current;
    try {
      const next = await bridge.list(sessionId);
      if (generation !== loadGeneration.current) return;
      setListState({ status: "ready", list: next });
    } catch (error) {
      if (generation !== loadGeneration.current) return;
      setListState({ status: "error", message: errorMessage(error) });
    }
  }, [bridge, cache, sessionId]);

  useEffect(() => {
    void refresh();
    if (!bridge) return;
    const offSessions = bridge.onSessionsChanged(() => void refresh());
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      loadGeneration.current += 1;
      offSessions();
      window.removeEventListener("focus", onFocus);
    };
  }, [bridge, refresh]);

  useEffect(() => {
    if (activePreviewId && cache) void cache.ensure(activePreviewId);
  }, [activePreviewId, cache]);

  useEffect(() => {
    cache?.reset();
    setHoveredId(null);
    setFocusedId(null);
    setSelectedId(null);
  }, [cache]);

  const layout = useMemo(
    () =>
      listState.status === "ready"
        ? buildStateTreeLayout(listState.list)
        : null,
    [listState],
  );
  const nodeById = useMemo(() => {
    const map = new Map<string, StateTreeLayoutNode>();
    for (const node of layout?.nodes ?? []) map.set(node.id, node);
    return map;
  }, [layout]);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const zoomAtCenter = (factor: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const anchor = rect
      ? { x: rect.width / 2, y: rect.height / 2 }
      : undefined;
    setViewport((current) =>
      zoomStateTreeViewport(current, current.zoom * factor, anchor),
    );
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest("button")) return;
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewport.x,
      originY: viewport.y,
    };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setViewport((current) =>
      panStateTreeViewport(
        { ...current, x: drag.originX, y: drag.originY },
        event.clientX - drag.startX,
        event.clientY - drag.startY,
      ),
    );
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };
  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const factor = Math.exp(-event.deltaY * 0.0015);
    setViewport((current) =>
      zoomStateTreeViewport(current, current.zoom * factor, {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      }),
    );
  };

  if (!bridge || !sessionId) {
    return (
      <main className="state-tree-window">
        <div className="state-tree-empty" role="alert">
          {t("stateTree.error")}
        </div>
      </main>
    );
  }

  return (
    <main className="state-tree-window" data-surface="state-tree">
      <header className="state-tree-header">
        <div className="state-tree-brand">
          <span className="state-tree-brand-icon" aria-hidden="true">
            <IconWorkflow size={18} />
          </span>
          <div>
            <h1>{t("stateTree.title")}</h1>
            <p>{t("stateTree.subtitle")}</p>
          </div>
        </div>
        <div className="state-tree-header-actions">
          <Badge tone="neutral">{t("stateTree.readOnly")}</Badge>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => void refresh()}
          >
            <IconRefresh size={14} aria-hidden />
            {t("stateTree.refresh")}
          </Button>
        </div>
      </header>

      {listState.status === "error" ? (
        <div className="state-tree-empty" role="alert">
          <p>{t("stateTree.error")}</p>
          <p className="state-tree-empty-detail">{listState.message}</p>
          <Button type="button" size="sm" variant="secondary" onClick={() => void refresh()}>
            {t("stateTree.refresh")}
          </Button>
        </div>
      ) : listState.status === "loading" || !layout ? (
        <div className="state-tree-empty" role="status">
          {t("stateTree.loading")}
        </div>
      ) : listState.list.states.length === 0 ? (
        <div className="state-tree-empty">{t("stateTree.empty")}</div>
      ) : (
        <>
          <div className="state-tree-toolbar">
            <div className="state-tree-toolbar-group">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-label={t("stateTree.zoomOut")}
                onClick={() => zoomAtCenter(1 / 1.2)}
              >
                −
              </Button>
              <span className="state-tree-zoom-label">
                {Math.round(viewport.zoom * 100)}%
              </span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-label={t("stateTree.zoomIn")}
                onClick={() => zoomAtCenter(1.2)}
              >
                +
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setViewport(createStateTreeViewport())}
              >
                {t("stateTree.resetView")}
              </Button>
            </div>
            <span className="state-tree-pan-hint">{t("stateTree.panHint")}</span>
            <span className="state-tree-pan-hint">{t("stateTree.selectHint")}</span>
            {listState.list.truncated ? (
              <Badge tone="warning">{t("stateTree.truncated")}</Badge>
            ) : null}
          </div>
          <div
            ref={viewportRef}
            className="state-tree-viewport"
            tabIndex={-1}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onWheel={onWheel}
          >
            <div
              className="state-tree-plane"
              style={{
                width: layout.width,
                height: layout.height,
                transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
                transformOrigin: "0 0",
              }}
            >
              <svg
                className="state-tree-edges"
                width={layout.width}
                height={layout.height}
                aria-hidden="true"
              >
                {layout.edges.map((edge) => {
                  const from = nodeById.get(edge.from);
                  const to = nodeById.get(edge.to);
                  if (!from || !to) return null;
                  const a = nodeCenter(from);
                  const b = nodeCenter(to);
                  return (
                    <line
                      key={`${edge.from}->${edge.to}`}
                      className={`state-tree-edge state-tree-edge-${edge.kind}`}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      vectorEffect="non-scaling-stroke"
                    />
                  );
                })}
              </svg>
              {layout.nodes.map((node) => (
                <StateTreeNodeView
                  key={node.id}
                  node={node}
                  list={listState.list}
                  activePreviewId={activePreviewId}
                  selectedId={selectedId}
                  previewEntry={activePreviewId === node.id ? previewEntry : undefined}
                  onSelect={setSelectedId}
                  onHover={setHoveredId}
                  onFocus={setFocusedId}
                  onBlur={setFocusedId}
                  onRetry={(id) => {
                    if (cache) void cache.retry(id);
                  }}
                />
              ))}
            </div>
          </div>
        </>
      )}
    </main>
  );
}
