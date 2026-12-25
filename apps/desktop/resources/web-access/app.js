(() => {
  "use strict";

  const COLUMN_WIDTH = 232;
  const ROW_HEIGHT = 112;
  const STAGE_PADDING = 32;
  const NODE_WIDTH = COLUMN_WIDTH - 40;
  const NODE_HEIGHT = 64;
  const SVG_NS = "http://www.w3.org/2000/svg";

  const LANGUAGE =
    String(
      (Array.isArray(navigator.languages) && navigator.languages[0]) ||
        navigator.language ||
        "en",
    )
      .toLowerCase()
      .startsWith("zh")
      ? "zh"
      : "en";

  const STRINGS = {
    en: {
      windowTitle: "Guiyuan Qianshu — Session state tree",
      title: "Guiyuan Qianshu",
      subtitle: "Immutable session states, arranged as a tree",
      refresh: "Refresh",
      session: "Session",
      loading: "Loading session states…",
      loadingSessions: "Loading sessions…",
      error: "The session state tree could not be loaded.",
      empty: "No states have been recorded for this session yet.",
      noSessions: "No sessions yet.",
      unauthorized:
        "Authentication failed. Open this page with the current access link or token.",
      requestFailed: "Request failed.",
      truncated: "Older states are hidden.",
      root: "Initial state",
      context: "Context update",
      resources: "Directory changed",
      layer: "Layer {{depth}}",
      current: "Current",
      incomplete: "Incomplete capture",
      selectHint:
        "Double-click or press Enter to switch. Hover or focus to preview.",
      previewLoading: "Loading state summary…",
      previewError: "Could not load this state summary.",
      previewRetry: "Try again",
      contextTitle: "Context",
      resourceTitle: "Directory",
      messages: "{{n}} messages",
      compactions: "{{n}} compactions",
      changed: "Changed",
      unchanged: "Unchanged",
      added: "+{{n}} added",
      modified: "~{{n}} modified",
      deleted: "−{{n}} deleted",
      pathsTruncated: "Some changed paths are hidden.",
      unmanagedIgnored: "Ignored entries: {{n}}",
      unmanagedSubmodules: "Submodules excluded: {{n}}",
      unmanagedLfs: "LFS pointers excluded: {{n}}",
      gitMetadata: ".git metadata is excluded from the snapshot.",
      captureError: "Capture error",
      lastUser: "Last user",
      lastAssistant: "Last assistant",
      providerResourcesTitle: "Plugin resources",
      providerManaged: "Captured",
      providerUnmanaged: "Unmanaged",
      providerIncomplete: "Incomplete",
      switchToSelected: "Switch to selected state",
      switching: "Switching…",
      switched: "Switched to the selected state.",
      backupSaved: "Local changes were saved as a backup state.",
      incompleteTarget: "Incomplete states cannot be restored.",
      guardRunning: "A turn is running; state switching is unavailable.",
      guardRemote: "Remote sessions are read-only; state switching is unavailable.",
      guardReadOnly: "This session is read-only; state switching is unavailable.",
      conflictTitle: "Overwrite local directory changes?",
      conflictBody:
        "These workspace paths differ from the current state. They will be saved as a new backup state before restoring:",
      confirmRestore: "Back up and restore",
      cancel: "Cancel",
      switchError: "Could not switch to this state.",
      forkFromSelected: "Fork to new session",
      forking: "Forking…",
      forked: "Created a new forked session.",
      forkError: "Could not fork this state.",
    },
    zh: {
      windowTitle: "归元千树 — 会话状态树",
      title: "归元千树",
      subtitle: "以状态树呈现不可变会话状态",
      refresh: "刷新",
      session: "会话",
      loading: "正在加载会话状态…",
      loadingSessions: "正在加载会话…",
      error: "无法加载会话状态树。",
      empty: "该会话还没有记录任何状态。",
      noSessions: "还没有会话。",
      unauthorized: "认证失败。请使用当前访问链接或令牌打开此页面。",
      requestFailed: "请求失败。",
      truncated: "较早的状态已隐藏。",
      root: "初始状态",
      context: "上下文更新",
      resources: "目录变化",
      layer: "第 {{depth}} 层",
      current: "当前",
      incomplete: "捕获不完整",
      selectHint: "双击或按 Enter 切换状态；悬浮或聚焦可预览。",
      previewLoading: "正在加载状态摘要…",
      previewError: "无法加载该状态摘要。",
      previewRetry: "重试",
      contextTitle: "上下文",
      resourceTitle: "目录",
      messages: "{{n}} 条消息",
      compactions: "{{n}} 次压缩",
      changed: "已变化",
      unchanged: "未变化",
      added: "+{{n}} 新增",
      modified: "~{{n}} 修改",
      deleted: "−{{n}} 删除",
      pathsTruncated: "部分变更路径已隐藏。",
      unmanagedIgnored: "忽略条目：{{n}}",
      unmanagedSubmodules: "排除的子模块：{{n}}",
      unmanagedLfs: "排除的 LFS 指针：{{n}}",
      gitMetadata: ".git 元数据不包含在快照中。",
      captureError: "捕获错误",
      lastUser: "最后用户消息",
      lastAssistant: "最后助手消息",
      providerResourcesTitle: "插件资源",
      providerManaged: "已捕获",
      providerUnmanaged: "未托管",
      providerIncomplete: "不完整",
      switchToSelected: "切换到选中状态",
      switching: "正在切换…",
      switched: "已切换到选中状态。",
      backupSaved: "本地变更已保存为备份状态。",
      incompleteTarget: "无法恢复不完整的状态。",
      guardRunning: "回合正在运行，暂时无法切换状态。",
      guardRemote: "远程会话为只读，暂时无法切换状态。",
      guardReadOnly: "该会话为只读，暂时无法切换状态。",
      conflictTitle: "覆盖本地目录变更？",
      conflictBody:
        "以下工作区路径与当前状态不同。恢复前会先将它们保存为新的备份状态：",
      confirmRestore: "备份并恢复",
      cancel: "取消",
      switchError: "无法切换到该状态。",
      forkFromSelected: "从此状态新建会话",
      forking: "正在新建…",
      forked: "已创建新的分支会话。",
      forkError: "无法从此状态新建会话。",
    },
  };

  const copy = STRINGS[LANGUAGE];

  function t(key, vars) {
    let text = copy[key] || key;
    if (vars) {
      for (const [name, value] of Object.entries(vars)) {
        text = text.replaceAll(`{{${name}}}`, String(value));
      }
    }
    return text;
  }

  const urlToken = new URLSearchParams(window.location.search).get("t");

  const dom = {
    html: document.documentElement,
    title: document.getElementById("i18n-title"),
    subtitle: document.getElementById("i18n-subtitle"),
    refresh: document.getElementById("refresh"),
    refreshLabel: document.getElementById("i18n-refresh"),
    sessionLabel: document.getElementById("i18n-session"),
    sessionSelect: document.getElementById("session-select"),
    sessionPath: document.getElementById("session-path"),
    guard: document.getElementById("guard"),
    status: document.getElementById("status"),
    conflict: document.getElementById("conflict"),
    conflictTitle: document.getElementById("conflict-title"),
    conflictBody: document.getElementById("conflict-body"),
    conflictPaths: document.getElementById("conflict-paths"),
    conflictCancel: document.getElementById("conflict-cancel"),
    conflictConfirm: document.getElementById("conflict-confirm"),
    selectHint: document.getElementById("select-hint"),
    truncated: document.getElementById("truncated"),
    switchSelected: document.getElementById("switch-selected"),
    forkSelected: document.getElementById("fork-selected"),
    viewport: document.getElementById("viewport"),
    stage: document.getElementById("stage"),
    edges: document.getElementById("edges"),
    nodes: document.getElementById("nodes"),
    empty: document.getElementById("empty"),
  };

  let sessions = [];
  let sessionId = null;
  let list = null;
  let selectedId = null;
  let hoverId = null;
  let focusId = null;
  let previewCache = new Map();
  let nodeWraps = new Map();
  let loadGeneration = 0;
  let switchingId = null;
  let forkingId = null;
  let conflict = null;

  function describeError(error) {
    if (error && error.status === 401) return t("unauthorized");
    if (error && typeof error.message === "string" && error.message) {
      return error.message;
    }
    return t("requestFailed");
  }

  async function apiRequest(path, options = {}) {
    const headers = {};
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (urlToken) {
      headers.Authorization = `Bearer ${urlToken}`;
    }
    let response;
    try {
      response = await fetch(path, {
        method: options.method || "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store",
        body: options.body,
      });
    } catch {
      const error = new Error(t("requestFailed"));
      error.status = 0;
      error.code = "NETWORK_ERROR";
      throw error;
    }
    let data = null;
    const text = await response.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      const error = new Error(
        data && typeof data.error === "string" && data.error
          ? data.error
          : `HTTP ${response.status}`,
      );
      error.status = response.status;
      error.code = data && data.code;
      error.conflict = data && data.conflict;
      throw error;
    }
    return data;
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function setStatus(kind, text) {
    if (!text) {
      dom.status.hidden = true;
      dom.status.textContent = "";
      dom.status.classList.remove("is-error");
      return;
    }
    dom.status.hidden = false;
    dom.status.classList.toggle("is-error", kind === "error");
    dom.status.setAttribute("role", kind === "error" ? "alert" : "status");
    dom.status.textContent = text;
  }

  function setEmpty(text) {
    dom.empty.hidden = false;
    dom.empty.textContent = text;
    dom.stage.hidden = true;
  }

  function edgeLabel(kind) {
    if (kind === "root") return t("root");
    if (kind === "resources") return t("resources");
    return t("context");
  }

  function statePreviewText(summary) {
    if (!summary || !summary.context) return summary && summary.transitionKind ? summary.transitionKind : "";
    return (
      summary.context.lastAssistantPreview ||
      summary.context.lastUserPreview ||
      summary.transitionKind ||
      ""
    );
  }

  function guardMessage() {
    const guard = list && list.switchGuard;
    if (!guard || guard.canSwitch) return null;
    if (guard.readOnlyReason === "running" || guard.running) {
      return t("guardRunning");
    }
    if (guard.readOnlyReason === "remote" || guard.remote) {
      return t("guardRemote");
    }
    return t("guardReadOnly");
  }

  function isBusy() {
    return switchingId !== null || forkingId !== null;
  }

  function selectedNode() {
    if (!list || !selectedId) return null;
    return list.states.find((state) => state.id === selectedId) || null;
  }

  function canActivateSelected() {
    const node = selectedNode();
    return Boolean(
      node &&
        list &&
        guardMessage() === null &&
        node.captureStatus === "complete" &&
        node.id !== list.currentStateId &&
        !isBusy(),
    );
  }

  function canForkSelected() {
    const node = selectedNode();
    return Boolean(
      node &&
        list &&
        guardMessage() === null &&
        node.captureStatus === "complete" &&
        !isBusy(),
    );
  }

  function updateControls() {
    const busy = isBusy();
    dom.refresh.disabled = busy;
    dom.refreshLabel.textContent = t("refresh");
    dom.sessionSelect.disabled = sessions.length === 0 || busy;
    dom.switchSelected.disabled = !canActivateSelected();
    dom.switchSelected.textContent = switchingId
      ? t("switching")
      : t("switchToSelected");
    dom.forkSelected.disabled = !canForkSelected();
    dom.forkSelected.textContent = forkingId
      ? t("forking")
      : t("forkFromSelected");
    dom.truncated.hidden = !(list && list.truncated);
    dom.truncated.textContent = t("truncated");
    const selected = sessions.find((session) => session.id === sessionId);
    dom.sessionPath.textContent = selected && selected.projectPath ? selected.projectPath : "";
    if (conflict) {
      dom.conflictCancel.disabled = busy;
      dom.conflictConfirm.disabled = busy;
      dom.conflictConfirm.textContent =
        conflict.action === "fork"
          ? forkingId
            ? t("forking")
            : t("confirmRestore")
          : switchingId
            ? t("switching")
            : t("confirmRestore");
    }
  }

  function updateGuard() {
    const message = guardMessage();
    if (!message) {
      dom.guard.hidden = true;
      dom.guard.textContent = "";
      delete dom.guard.dataset.switchGuard;
      return;
    }
    dom.guard.hidden = false;
    dom.guard.textContent = message;
    const guard = list && list.switchGuard;
    dom.guard.dataset.switchGuard =
      (guard && guard.readOnlyReason) || (guard && guard.running ? "running" : guard && guard.remote ? "remote" : "blocked");
  }

  function layoutStates(states) {
    const layers = new Map();
    for (const state of states) {
      const layer =
        state.edgeKind === "root"
          ? 0
          : Math.max(0, Math.round(Number(state.resourceDepth) || 0));
      if (!layers.has(layer)) layers.set(layer, []);
      layers.get(layer).push(state);
    }
    const nodes = [];
    const byId = new Map();
    const sortedLayers = [...layers.keys()].sort((a, b) => a - b);
    let maxColumns = 0;
    let maxLayer = 0;
    for (const layer of sortedLayers) {
      const entries = layers.get(layer) || [];
      maxLayer = Math.max(maxLayer, layer);
      maxColumns = Math.max(maxColumns, entries.length);
      entries.forEach((state, column) => {
        const node = {
          id: state.id,
          state,
          layer,
          column,
          x: STAGE_PADDING + column * COLUMN_WIDTH,
          y: STAGE_PADDING + layer * ROW_HEIGHT,
        };
        nodes.push(node);
        byId.set(node.id, node);
      });
    }
    const edges = [];
    for (const state of states) {
      if (!state.parentId) continue;
      const parent = byId.get(state.parentId);
      const child = byId.get(state.id);
      if (!parent || !child) continue;
      edges.push({
        from: parent,
        to: child,
        kind: state.edgeKind === "resources" ? "resources" : "context",
      });
    }
    const width =
      STAGE_PADDING * 2 +
      Math.max(1, maxColumns) * COLUMN_WIDTH -
      (COLUMN_WIDTH - NODE_WIDTH);
    const height =
      STAGE_PADDING * 2 +
      (sortedLayers.length === 0 ? 0 : (maxLayer + 1) * ROW_HEIGHT) -
      (ROW_HEIGHT - NODE_HEIGHT);
    return { nodes, edges, width, height, maxLayer, maxColumns };
  }

  function edgePath(edge) {
    const parent = edge.from;
    const child = edge.to;
    if (parent.y === child.y) {
      const parentCenter = parent.x + NODE_WIDTH / 2;
      const childCenter = child.x + NODE_WIDTH / 2;
      const goingRight = childCenter >= parentCenter;
      const startX = goingRight ? parent.x + NODE_WIDTH : parent.x;
      const endX = goingRight ? child.x : child.x + NODE_WIDTH;
      const y = parent.y + NODE_HEIGHT / 2;
      const midX = (startX + endX) / 2;
      return `M ${startX} ${y} C ${midX} ${y}, ${midX} ${y}, ${endX} ${y}`;
    }
    const startX = parent.x + NODE_WIDTH / 2;
    const startY = parent.y + NODE_HEIGHT;
    const endX = child.x + NODE_WIDTH / 2;
    const endY = child.y;
    const midY = (startY + endY) / 2;
    return `M ${startX} ${startY} C ${startX} ${midY}, ${endX} ${midY}, ${endX} ${endY}`;
  }

  function renderTree() {
    nodeWraps = new Map();
    dom.nodes.replaceChildren();
    dom.edges.replaceChildren();
    if (!list || !Array.isArray(list.states) || list.states.length === 0) {
      dom.stage.hidden = true;
      return;
    }
    const layout = layoutStates(list.states);
    dom.stage.hidden = false;
    dom.empty.hidden = true;
    dom.stage.style.width = `${layout.width}px`;
    dom.stage.style.height = `${layout.height}px`;
    dom.edges.setAttribute("width", String(layout.width));
    dom.edges.setAttribute("height", String(layout.height));
    dom.edges.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);

    for (const edge of layout.edges) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", edgePath(edge));
      path.setAttribute("class", `edge ${edge.kind}`);
      path.dataset.edgeKind = edge.kind;
      dom.edges.appendChild(path);
    }

    for (const node of layout.nodes) {
      const state = node.state;
      const wrap = makeElement("div", "node-wrap");
      wrap.dataset.stateId = state.id;
      wrap.style.left = `${node.x}px`;
      wrap.style.top = `${node.y}px`;
      wrap.style.width = `${NODE_WIDTH}px`;
      wrap.style.height = `${NODE_HEIGHT}px`;

      const button = makeElement(
        "button",
        `node edge-${state.edgeKind}${state.id === list.currentStateId ? " is-current" : ""}${state.captureStatus !== "complete" ? " is-incomplete" : ""}`,
      );
      button.type = "button";
      button.dataset.stateId = state.id;
      button.dataset.edgeKind = state.edgeKind;
      button.dataset.captureStatus = state.captureStatus;
      button.dataset.canSwitch =
        guardMessage() === null &&
        state.captureStatus === "complete" &&
        state.id !== list.currentStateId
          ? "true"
          : "false";
      button.setAttribute("aria-pressed", state.id === selectedId ? "true" : "false");
      if (state.id === list.currentStateId) {
        button.setAttribute("aria-current", "true");
      }
      const title = makeElement(
        "span",
        "node-title",
        state.id === list.currentStateId
          ? `${edgeLabel(state.edgeKind)} · ${t("current")}`
          : edgeLabel(state.edgeKind),
      );
      const sub = makeElement("span", "node-sub", statePreviewText(state.summary));
      const depth = makeElement("span", "node-depth", t("layer", { depth: node.layer }));
      const text = makeElement("span", "node-text");
      text.append(title, sub);
      const dot = makeElement("span", "node-dot");
      dot.setAttribute("aria-hidden", "true");
      button.append(dot, text, depth);
      if (state.captureStatus !== "complete" || (state.summary && state.summary.captureError)) {
        const warning = makeElement("span", "node-warning", "!");
        warning.setAttribute("aria-hidden", "true");
        button.append(warning);
      }

      button.addEventListener("click", () => {
        selectedId = state.id;
        updateSelection();
        updateControls();
        renderPreview();
      });
      button.addEventListener("dblclick", (event) => {
        event.preventDefault();
        void attemptSwitch(state.id);
      });
      button.addEventListener("mouseenter", () => {
        hoverId = state.id;
        renderPreview();
      });
      button.addEventListener("mouseleave", () => {
        if (hoverId === state.id) hoverId = null;
        renderPreview();
      });
      button.addEventListener("focus", () => {
        focusId = state.id;
        renderPreview();
      });
      button.addEventListener("blur", () => {
        if (focusId === state.id) focusId = null;
        renderPreview();
      });
      button.addEventListener("keydown", (event) => {
        if (
          event.key === "Enter" &&
          !event.repeat &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey
        ) {
          event.preventDefault();
          void attemptSwitch(state.id);
        }
      });

      wrap.appendChild(button);
      dom.nodes.appendChild(wrap);
      nodeWraps.set(state.id, wrap);
    }
    updateSelection();
    renderPreview();
    updateGuard();
    updateControls();
  }

  function updateSelection() {
    for (const [id, wrap] of nodeWraps) {
      const button = wrap.querySelector(".node");
      if (!button) continue;
      const selected = id === selectedId;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    }
  }

  function activePreviewId() {
    return hoverId || focusId || selectedId || null;
  }

  function ensurePreview(stateId) {
    if (!sessionId) return;
    const existing = previewCache.get(stateId);
    if (existing && (existing.status === "loading" || existing.status === "ready")) {
      return;
    }
    previewCache.set(stateId, { status: "loading" });
    const requestSession = sessionId;
    const requestGeneration = loadGeneration;
    const params = new URLSearchParams({ sessionId, stateId });
    apiRequest(`/api/states/preview?${params.toString()}`)
      .then((preview) => {
        if (requestGeneration !== loadGeneration || requestSession !== sessionId) return;
        previewCache.set(stateId, { status: "ready", preview });
        if (activePreviewId() === stateId) renderPreview();
      })
      .catch((error) => {
        if (requestGeneration !== loadGeneration || requestSession !== sessionId) return;
        previewCache.set(stateId, {
          status: "error",
          message: describeError(error),
        });
        if (activePreviewId() === stateId) renderPreview();
      });
  }

  function appendPaths(parent, delta, labelKey) {
    if (!delta) return;
    for (const field of ["added", "modified", "deleted"]) {
      const entries = Array.isArray(delta[field]) ? delta[field] : [];
      if (entries.length > 0) {
        parent.appendChild(
          makeElement("p", "preview-paths", entries.join(", ")),
        );
      }
    }
    if (delta.truncated) {
      parent.appendChild(
        makeElement("p", "preview-muted", t("pathsTruncated")),
      );
    }
  }

  function deltaCounts(resource) {
    const delta = (resource && resource.delta) || {};
    return [
      t("added", { n: Number(delta.addedCount) || 0 }),
      t("modified", { n: Number(delta.modifiedCount) || 0 }),
      t("deleted", { n: Number(delta.deletedCount) || 0 }),
    ].join(" · ");
  }

  function buildPreviewContent(preview) {
    const fragment = document.createDocumentFragment();
    const head = makeElement("div", "preview-head");
    head.appendChild(makeElement("strong", "", edgeLabel(preview.edgeKind)));
    head.appendChild(makeElement("span", "preview-muted", t("layer", { depth: Number(preview.resourceDepth) || 0 })));
    if (preview.captureStatus !== "complete") {
      head.appendChild(makeElement("span", "badge warning", t("incomplete")));
    }
    fragment.appendChild(head);
    if (preview.captureError) {
      fragment.appendChild(
        makeElement(
          "p",
          "preview-error",
          `${t("captureError")}: ${preview.captureError}`,
        ),
      );
    }

    const context = preview.context || {};
    const contextSection = makeElement("section", "preview-section");
    contextSection.appendChild(makeElement("h3", "", t("contextTitle")));
    let contextLine = `${t("messages", { n: Number(context.messageCount) || 0 })} · ${t("compactions", { n: Number(context.compactionCount) || 0 })}`;
    const delta = Number(context.messageDelta) || 0;
    if (delta !== 0) contextLine += ` · ${delta > 0 ? "+" : ""}${delta}`;
    contextSection.appendChild(makeElement("p", "preview-muted", contextLine));
    if (context.lastUserPreview) {
      const line = makeElement("p", "preview-line");
      line.appendChild(makeElement("span", "preview-muted", `${t("lastUser")}:`));
      line.appendChild(document.createTextNode(` ${context.lastUserPreview}`));
      contextSection.appendChild(line);
    }
    if (context.lastAssistantPreview) {
      const line = makeElement("p", "preview-line");
      line.appendChild(
        makeElement("span", "preview-muted", `${t("lastAssistant")}:`),
      );
      line.appendChild(document.createTextNode(` ${context.lastAssistantPreview}`));
      contextSection.appendChild(line);
    }
    const modelLine = [
      context.providerId,
      context.modelId,
      context.mode,
      context.thinkingLevel,
    ]
      .filter(Boolean)
      .join(" · ");
    if (modelLine) {
      contextSection.appendChild(makeElement("p", "preview-muted", modelLine));
    }
    fragment.appendChild(contextSection);

    const resource = preview.resource || {};
    const resourceSection = makeElement("section", "preview-section");
    resourceSection.appendChild(makeElement("h3", "", t("resourceTitle")));
    let resourceLine = resource.changed ? t("changed") : t("unchanged");
    if (resource.changed) resourceLine += ` · ${deltaCounts(resource)}`;
    resourceSection.appendChild(makeElement("p", "preview-muted", resourceLine));
    if (resource.changed) appendPaths(resourceSection, resource.delta);
    const unmanaged = resource.unmanaged || {};
    if ((Number(unmanaged.ignoredCount) || 0) > 0) {
      resourceSection.appendChild(
        makeElement(
          "p",
          "preview-muted",
          t("unmanagedIgnored", { n: Number(unmanaged.ignoredCount) || 0 }),
        ),
      );
    }
    if (Array.isArray(unmanaged.submodules) && unmanaged.submodules.length > 0) {
      resourceSection.appendChild(
        makeElement(
          "p",
          "preview-muted",
          t("unmanagedSubmodules", { n: unmanaged.submodules.length }),
        ),
      );
    }
    if (Array.isArray(unmanaged.lfsPointers) && unmanaged.lfsPointers.length > 0) {
      resourceSection.appendChild(
        makeElement(
          "p",
          "preview-muted",
          t("unmanagedLfs", { n: unmanaged.lfsPointers.length }),
        ),
      );
    }
    if (unmanaged.gitMetadata) {
      resourceSection.appendChild(
        makeElement("p", "preview-muted", t("gitMetadata")),
      );
    }
    fragment.appendChild(resourceSection);

    const providers = Array.isArray(resource.providers)
      ? resource.providers
      : [];
    if (providers.length > 0) {
      const providersSection = makeElement("section", "preview-section");
      providersSection.dataset.providerResources = "true";
      providersSection.appendChild(
        makeElement("h3", "", t("providerResourcesTitle")),
      );
      for (const provider of providers) {
        const box = makeElement("div", "preview-provider");
        const providerHead = makeElement("div", "preview-head");
        providerHead.appendChild(
          makeElement("strong", "", provider.title || provider.provider || ""),
        );
        const statusText =
          provider.status === "complete"
            ? t("providerManaged")
            : provider.status === "incomplete"
              ? t("providerIncomplete")
              : t("providerUnmanaged");
        providerHead.appendChild(
          makeElement(
            "span",
            `badge${provider.status === "complete" ? "" : " warning"}`,
            statusText,
          ),
        );
        box.appendChild(providerHead);
        let providerLine;
        if (provider.managed) {
          providerLine = provider.changed ? t("changed") : t("unchanged");
          if (provider.changed) providerLine += ` · ${deltaCounts(provider)}`;
        } else {
          providerLine = t("providerUnmanaged");
        }
        box.appendChild(makeElement("p", "preview-muted", providerLine));
        if (provider.changed) appendPaths(box, provider.delta);
        const providerUnmanaged = provider.unmanaged || {};
        const entries = Array.isArray(providerUnmanaged.entries)
          ? providerUnmanaged.entries
          : [];
        if (entries.length > 0) {
          box.appendChild(makeElement("p", "preview-paths", entries.join(", ")));
        }
        if (providerUnmanaged.truncated) {
          box.appendChild(makeElement("p", "preview-muted", t("pathsTruncated")));
        }
        if (providerUnmanaged.note) {
          box.appendChild(
            makeElement("p", "preview-muted", providerUnmanaged.note),
          );
        }
        if (provider.error) {
          box.appendChild(makeElement("p", "preview-error", provider.error));
        }
        providersSection.appendChild(box);
      }
      fragment.appendChild(providersSection);
    }
    return fragment;
  }

  function renderPreview() {
    const active = activePreviewId();
    for (const wrap of nodeWraps.values()) {
      const existing = wrap.querySelector(".preview");
      if (existing) existing.remove();
      const button = wrap.querySelector(".node");
      if (button) button.removeAttribute("aria-describedby");
    }
    if (!active) return;
    const wrap = nodeWraps.get(active);
    if (!wrap) return;
    const button = wrap.querySelector(".node");
    ensurePreview(active);
    const entry = previewCache.get(active);
    const card = makeElement("div", "preview");
    card.id = "state-preview-active";
    card.setAttribute("role", "tooltip");

    if (!entry || entry.status === "loading") {
      card.appendChild(
        makeElement("p", "preview-muted", t("previewLoading")),
      );
    } else if (entry.status === "error") {
      card.appendChild(
        makeElement("p", "preview-error", t("previewError")),
      );
      card.appendChild(makeElement("p", "preview-muted", entry.message));
      const retry = makeElement("button", "btn secondary small", t("previewRetry"));
      retry.type = "button";
      retry.addEventListener("click", () => {
        previewCache.delete(active);
        ensurePreview(active);
        renderPreview();
      });
      card.appendChild(retry);
    } else {
      card.appendChild(buildPreviewContent(entry.preview));
    }
    wrap.appendChild(card);
    if (button) button.setAttribute("aria-describedby", card.id);
  }

  function updateUrlSession(id) {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get("session") === id) return;
      url.searchParams.set("session", id);
      window.history.replaceState(null, "", url.toString());
    } catch {
      // History replacement is a convenience; selection still works without it.
    }
  }

  function renderSessionOptions() {
    dom.sessionSelect.replaceChildren();
    if (sessions.length === 0) {
      const option = makeElement("option", "", t("noSessions"));
      option.value = "";
      dom.sessionSelect.appendChild(option);
      dom.sessionSelect.disabled = true;
      return;
    }
    for (const session of sessions) {
      const option = makeElement(
        "option",
        "",
        session.title || session.id,
      );
      option.value = session.id;
      dom.sessionSelect.appendChild(option);
    }
    dom.sessionSelect.value = sessionId || "";
    dom.sessionSelect.disabled = false;
  }

  async function loadStates() {
    const requestSession = sessionId;
    const generation = ++loadGeneration;
    if (!requestSession) {
      list = null;
      selectedId = null;
      previewCache = new Map();
      renderSessionOptions();
      setEmpty(t("noSessions"));
      updateGuard();
      updateControls();
      return;
    }
    setEmpty(t("loading"));
    try {
      const params = new URLSearchParams({ sessionId: requestSession });
      const next = await apiRequest(`/api/states?${params.toString()}`);
      if (generation !== loadGeneration || requestSession !== sessionId) return;
      list = next;
      previewCache = new Map();
      hoverId = null;
      focusId = null;
      const stateIds = new Set(
        (Array.isArray(list.states) ? list.states : []).map((state) => state.id),
      );
      if (selectedId && !stateIds.has(selectedId)) selectedId = null;
      if (!Array.isArray(list.states) || list.states.length === 0) {
        renderTree();
        setEmpty(t("empty"));
        updateGuard();
        updateControls();
        return;
      }
      renderTree();
    } catch (error) {
      if (generation !== loadGeneration || requestSession !== sessionId) return;
      list = null;
      previewCache = new Map();
      nodeWraps = new Map();
      dom.nodes.replaceChildren();
      dom.edges.replaceChildren();
      setEmpty(describeError(error));
      updateGuard();
      updateControls();
    }
  }

  async function loadSessions() {
    try {
      const data = await apiRequest("/api/sessions");
      sessions = Array.isArray(data && data.sessions) ? data.sessions : [];
      const urlSession = new URLSearchParams(window.location.search).get("session");
      let nextSession = null;
      if (urlSession && sessions.some((session) => session.id === urlSession)) {
        nextSession = urlSession;
      } else if (sessionId && sessions.some((session) => session.id === sessionId)) {
        nextSession = sessionId;
      } else if (sessions.length > 0) {
        nextSession = sessions[0].id;
      }
      const sessionChanged = nextSession !== sessionId;
      sessionId = nextSession;
      if (sessionChanged) {
        selectedId = null;
        hoverId = null;
        focusId = null;
        list = null;
        previewCache = new Map();
      }
      renderSessionOptions();
      if (sessionId) {
        updateUrlSession(sessionId);
        await loadStates();
      } else {
        list = null;
        selectedId = null;
        previewCache = new Map();
        nodeWraps = new Map();
        dom.nodes.replaceChildren();
        dom.edges.replaceChildren();
        setEmpty(t("noSessions"));
        updateGuard();
        updateControls();
      }
    } catch (error) {
      setEmpty(describeError(error));
      updateGuard();
      updateControls();
    }
  }

  function clearConflict() {
    conflict = null;
    dom.conflict.hidden = true;
    dom.conflictPaths.replaceChildren();
  }

  function showConflict(stateId, details, action) {
    conflict = { stateId, details, action };
    dom.conflictTitle.textContent = t("conflictTitle");
    dom.conflictBody.textContent = t("conflictBody");
    const paths =
      details && Array.isArray(details.paths) ? details.paths : [];
    dom.conflictPaths.replaceChildren(
      ...paths.map((path) => makeElement("li", "", String(path))),
    );
    dom.conflictCancel.textContent = t("cancel");
    dom.conflictConfirm.textContent = t("confirmRestore");
    dom.conflict.hidden = false;
    dom.conflict.dataset.action = action;
    updateControls();
  }

  function handleActionError(error, stateId, action) {
    if (error && error.code === "STATE_CONFLICT" && error.conflict) {
      showConflict(stateId, error.conflict, action);
      return;
    }
    clearConflict();
    if (error && error.code === "STATE_CURRENT_CHANGED") {
      setStatus("error", describeError(error));
      void loadStates();
      return;
    }
    const prefix =
      action === "fork" ? t("forkError") : t("switchError");
    setStatus("error", `${prefix} ${describeError(error)}`);
  }

  async function attemptSwitch(stateId, confirm = false) {
    if (!sessionId || !list || isBusy()) return;
    const blocked = guardMessage();
    if (blocked) {
      setStatus("error", blocked);
      return;
    }
    const target = list.states.find((state) => state.id === stateId);
    if (!target) return;
    if (target.captureStatus !== "complete") {
      setStatus("error", t("incompleteTarget"));
      return;
    }
    if (target.id === list.currentStateId && !confirm) return;
    if (!confirm) {
      clearConflict();
      setStatus(null, "");
    }
    switchingId = stateId;
    updateControls();
    try {
      const result = await apiRequest("/api/states/switch", {
        method: "POST",
        body: JSON.stringify({ sessionId, stateId, confirm }),
      });
      clearConflict();
      selectedId =
        result && typeof result.currentStateId === "string"
          ? result.currentStateId
          : stateId;
      await loadStates();
      setStatus(
        "info",
        result && result.backupStateId
          ? `${t("switched")} ${t("backupSaved")}`
          : t("switched"),
      );
    } catch (error) {
      handleActionError(error, stateId, "switch");
    } finally {
      switchingId = null;
      updateControls();
    }
  }

  async function attemptFork(stateId, confirm = false) {
    if (!sessionId || !list || isBusy()) return;
    const blocked = guardMessage();
    if (blocked) {
      setStatus("error", blocked);
      return;
    }
    const target = list.states.find((state) => state.id === stateId);
    if (!target) return;
    if (target.captureStatus !== "complete") {
      setStatus("error", t("incompleteTarget"));
      return;
    }
    if (!confirm) {
      clearConflict();
      setStatus(null, "");
    }
    forkingId = stateId;
    updateControls();
    try {
      const result = await apiRequest("/api/states/fork", {
        method: "POST",
        body: JSON.stringify({ sessionId, stateId, confirm }),
      });
      clearConflict();
      await loadSessions();
      setStatus(
        "info",
        result && result.backupStateId
          ? `${t("forked")} ${t("backupSaved")}`
          : t("forked"),
      );
    } catch (error) {
      handleActionError(error, stateId, "fork");
    } finally {
      forkingId = null;
      updateControls();
    }
  }

  function applyStaticText() {
    dom.html.lang = LANGUAGE === "zh" ? "zh-CN" : "en";
    document.title = t("windowTitle");
    dom.title.textContent = t("title");
    dom.subtitle.textContent = t("subtitle");
    dom.refreshLabel.textContent = t("refresh");
    dom.sessionLabel.textContent = t("session");
    dom.selectHint.textContent = t("selectHint");
    dom.conflictTitle.textContent = t("conflictTitle");
    dom.conflictBody.textContent = t("conflictBody");
    dom.conflictCancel.textContent = t("cancel");
    dom.conflictConfirm.textContent = t("confirmRestore");
    dom.switchSelected.textContent = t("switchToSelected");
    dom.forkSelected.textContent = t("forkFromSelected");
    dom.empty.textContent = t("loadingSessions");
    dom.truncated.textContent = t("truncated");
  }

  function init() {
    applyStaticText();
    dom.sessionSelect.addEventListener("change", () => {
      const next = dom.sessionSelect.value;
      if (!next || next === sessionId) return;
      sessionId = next;
      selectedId = null;
      hoverId = null;
      focusId = null;
      list = null;
      previewCache = new Map();
      clearConflict();
      setStatus(null, "");
      updateUrlSession(sessionId);
      void loadStates();
    });
    dom.refresh.addEventListener("click", () => {
      if (isBusy()) return;
      setStatus(null, "");
      clearConflict();
      void loadSessions();
    });
    dom.switchSelected.addEventListener("click", () => {
      if (selectedId) void attemptSwitch(selectedId);
    });
    dom.forkSelected.addEventListener("click", () => {
      if (selectedId) void attemptFork(selectedId);
    });
    dom.conflictCancel.addEventListener("click", () => {
      clearConflict();
      updateControls();
    });
    dom.conflictConfirm.addEventListener("click", () => {
      if (!conflict) return;
      const { stateId, action } = conflict;
      if (action === "fork") void attemptFork(stateId, true);
      else void attemptSwitch(stateId, true);
    });
    void loadSessions();
  }

  init();
})();
