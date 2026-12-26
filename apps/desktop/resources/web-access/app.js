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
      transportDirect: "Direct",
      transportRelay: "Relay",
      transportP2P: "P2P",
      transportConnecting: "Connecting…",
      transportConnected: "Connected",
      transportDisconnected: "Disconnected",
      liveTitle: "Live screen",
      liveStarting: "Connecting to live screen…",
      liveUnavailable: "Live screen view is unavailable.",
      liveError: "Live screen view failed: {{error}}",
      liveWaiting: "Waiting for screen frames…",
      liveFps: "{{n}} fps",
      liveLastFrame: "Last frame: {{time}}",
      liveDropped: "Dropped: {{n}}",
      pairTitle: "Pair this browser",
      pairDesc:
        "Enter the 8-character pairing code shown in PI-Desktop settings.",
      pairPlaceholder: "ABCD-2345",
      pairButton: "Pair",
      pairAgain: "Pair again",
      pairSubmitting: "Pairing…",
      pairInvalid: "The pairing code is invalid or already used.",
      pairExpired: "The pairing code expired. Generate a new code in PI-Desktop settings.",
      pairRateLimited: "Too many attempts. Wait a minute and try again.",
      hostDisconnected:
        "The host disconnected. Wait for it to reconnect, then pair again.",
      clientsRevoked:
        "This browser was revoked. Pair again with a new code.",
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
      transportDirect: "直连",
      transportRelay: "中继",
      transportP2P: "P2P",
      transportConnecting: "连接中…",
      transportConnected: "已连接",
      transportDisconnected: "已断开",
      liveTitle: "实时画面",
      liveStarting: "正在连接实时画面…",
      liveUnavailable: "实时画面不可用。",
      liveError: "实时画面失败：{{error}}",
      liveWaiting: "等待屏幕帧…",
      liveFps: "{{n}} fps",
      liveLastFrame: "最后帧：{{time}}",
      liveDropped: "丢帧：{{n}}",
      pairTitle: "配对浏览器",
      pairDesc: "输入 PI-Desktop 设置中显示的 8 位配对码。",
      pairPlaceholder: "ABCD-2345",
      pairButton: "配对",
      pairAgain: "重新配对",
      pairSubmitting: "正在配对…",
      pairInvalid: "配对码无效或已被使用。",
      pairExpired: "配对码已过期，请在 PI-Desktop 设置中重新生成。",
      pairRateLimited: "尝试次数过多，请等待一分钟后再试。",
      hostDisconnected: "主机已断开。请等待主机重新连接后再配对。",
      clientsRevoked: "此浏览器已被撤销访问，请使用新配对码重新配对。",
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

  const TRANSPORT_KINDS = Object.freeze({
    DIRECT: "direct",
    RELAY: "relay",
    // Reserved for Stage 8c WebRTC P2P; the UI label and status enum exist now.
    P2P: "p2p",
  });
  const P2P_CHANNEL_LABEL = "pi-web-access-p2p";
  const DEFAULT_STUN_URLS = [
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
  ];
  const RELAY_STORAGE_KEY = "pi-web-access-relay";
  const RELAY_FRAME_VERSION = 1;

  function transportKindLabel(kind, language = LANGUAGE) {
    const strings = STRINGS[language] || STRINGS.en;
    if (kind === TRANSPORT_KINDS.P2P) return strings.transportP2P;
    if (kind === TRANSPORT_KINDS.RELAY) return strings.transportRelay;
    return strings.transportDirect;
  }

  function transportStateLabel(state, language = LANGUAGE) {
    const strings = STRINGS[language] || STRINGS.en;
    if (state === "connecting") return strings.transportConnecting;
    if (state === "disconnected") return strings.transportDisconnected;
    return strings.transportConnected;
  }

  function formatTransportStatus(status, language = LANGUAGE) {
    const kind = status && status.kind ? status.kind : TRANSPORT_KINDS.DIRECT;
    const state = status && status.state ? status.state : "connected";
    return {
      kind,
      state,
      label: transportKindLabel(kind, language),
      stateLabel: transportStateLabel(state, language),
      reason: (status && status.reason) || null,
    };
  }

  function transportError(message, code, status) {
    const error = new Error(message || t("requestFailed"));
    error.code = code;
    error.status = status;
    return error;
  }

  function parseResponseBody(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function createClientId(prefix) {
    const cryptoImpl = typeof crypto !== "undefined" ? crypto : null;
    if (cryptoImpl && typeof cryptoImpl.randomUUID === "function") {
      return `${prefix}${cryptoImpl.randomUUID()}`;
    }
    return `${prefix}${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function decodeLiveEventFrame(frame) {
    if (
      !frame ||
      typeof frame !== "object" ||
      frame.type !== "event" ||
      (frame.event !== "live.frame" && frame.event !== "live.annotate")
    ) {
      return null;
    }
    const payload = { type: frame.event };
    for (const [key, value] of Object.entries(frame)) {
      if (key === "v" || key === "id" || key === "type" || key === "event") {
        continue;
      }
      payload[key] = value;
    }
    return payload;
  }

  function liveAnnotationCanvasPoint(annotation, frame, canvasWidth, canvasHeight) {
    if (!annotation || !frame) return null;
    const width = Number(canvasWidth);
    const height = Number(canvasHeight);
    const frameWidth = Number(frame.width);
    const frameHeight = Number(frame.height);
    const sourceWidth = Number(frame.sourceWidth) > 0 ? Number(frame.sourceWidth) : frameWidth;
    const sourceHeight = Number(frame.sourceHeight) > 0 ? Number(frame.sourceHeight) : frameHeight;
    const originX = Number(frame.originX) || 0;
    const originY = Number(frame.originY) || 0;
    const x = Number(annotation.x);
    const y = Number(annotation.y);
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      !Number.isFinite(sourceWidth) ||
      !Number.isFinite(sourceHeight) ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      width <= 0 ||
      height <= 0 ||
      sourceWidth <= 0 ||
      sourceHeight <= 0
    ) {
      return null;
    }
    return {
      x: ((x - originX) / sourceWidth) * width,
      y: ((y - originY) / sourceHeight) * height,
    };
  }

  function drawLiveAnnotation(ctx, point, annotation, canvasWidth, canvasHeight) {
    if (!ctx || !point) return;
    const kind = typeof annotation.kind === "string" ? annotation.kind : "click";
    const radius = Math.max(8, Math.min(canvasWidth, canvasHeight) * 0.018);
    if (typeof ctx.save === "function") ctx.save();
    ctx.strokeStyle = "rgba(86, 180, 255, 0.95)";
    ctx.lineWidth = Math.max(2, radius * 0.16);
    if (typeof ctx.beginPath === "function") ctx.beginPath();
    if (typeof ctx.arc === "function") {
      ctx.arc(point.x, point.y, radius * 2.3, 0, Math.PI * 2);
      if (typeof ctx.stroke === "function") ctx.stroke();
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      if (typeof ctx.stroke === "function") ctx.stroke();
    }
    if (kind === "drag" || kind === "scroll") {
      const direction = kind === "scroll" ? 1 : 0;
      if (typeof ctx.beginPath === "function") ctx.beginPath();
      if (typeof ctx.moveTo === "function") {
        if (direction === 0) {
          ctx.moveTo(point.x + radius * 1.5, point.y);
          ctx.lineTo(point.x + radius * 4, point.y);
          ctx.moveTo(point.x + radius * 3.1, point.y - radius * 0.8);
          ctx.lineTo(point.x + radius * 4, point.y);
          ctx.lineTo(point.x + radius * 3.1, point.y + radius * 0.8);
        } else {
          const sign = String(annotation.label || "").startsWith("-") ? 1 : -1;
          ctx.moveTo(point.x, point.y + sign * radius * 1.5);
          ctx.lineTo(point.x, point.y + sign * radius * 4);
          ctx.moveTo(point.x - radius * 0.8, point.y + sign * radius * 3.1);
          ctx.lineTo(point.x, point.y + sign * radius * 4);
          ctx.lineTo(point.x + radius * 0.8, point.y + sign * radius * 3.1);
        }
      }
      if (typeof ctx.stroke === "function") ctx.stroke();
    }
    if (typeof annotation.label === "string" && annotation.label) {
      const fontSize = Math.max(12, Math.round(Math.min(canvasWidth, canvasHeight) * 0.025));
      if ("font" in ctx) ctx.font = `600 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
      const metrics =
        typeof ctx.measureText === "function"
          ? ctx.measureText(annotation.label)
          : { width: annotation.label.length * fontSize * 0.6 };
      const boxWidth = Math.ceil(metrics.width || 0) + 14;
      const boxHeight = fontSize + 10;
      const boxX = point.x + radius * 1.8;
      const boxY = point.y - radius * 2 - boxHeight;
      ctx.fillStyle = "rgba(18, 24, 34, 0.85)";
      if (typeof ctx.fillRect === "function") {
        ctx.fillRect(boxX, boxY, boxWidth, boxHeight);
      }
      if (typeof ctx.fillText === "function") {
        ctx.fillStyle = "#f2f7ff";
        ctx.textBaseline = "middle";
        ctx.fillText(annotation.label, boxX + 7, boxY + boxHeight / 2);
      }
    }
    if (typeof ctx.restore === "function") ctx.restore();
  }

  function drawLiveFrame(canvas, image, frame, annotations = []) {
    if (!canvas || !frame) return;
    const width = Math.round(Number(frame.width));
    const height = Math.round(Number(frame.height));
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!ctx) return;
    if (typeof ctx.clearRect === "function") ctx.clearRect(0, 0, width, height);
    if (image && typeof ctx.drawImage === "function") {
      try {
        ctx.drawImage(image, 0, 0, width, height);
      } catch {
        // A frame that cannot be drawn yet must not break the panel.
      }
    }
    for (const annotation of annotations || []) {
      if (!annotation) continue;
      const point = liveAnnotationCanvasPoint(annotation, frame, width, height);
      if (point) drawLiveAnnotation(ctx, point, annotation, width, height);
    }
  }

  function createLivePanelController(options = {}) {
    const transportImpl = options.transport;
    const canvas = options.canvas || null;
    const ImageImpl =
      options.ImageImpl || (typeof Image !== "undefined" ? Image : null);
    const now = options.now || (() => Date.now());
    const requestedFps = options.fps === undefined ? 2 : options.fps;
    const requestedQuality = options.quality === undefined ? 50 : options.quality;
    const requestedMaxWidth = options.maxWidth === undefined ? 960 : options.maxWidth;
    const requestedDisplay = options.display === undefined ? "all" : options.display;
    const onStatus =
      typeof options.onStatus === "function" ? options.onStatus : () => undefined;
    let open = false;
    let generation = 0;
    let streamId = null;
    let eventUnsubscribe = null;
    let frame = null;
    let image = null;
    let annotation = null;
    let annotationTimer = null;
    let lastFrameAt = null;
    let dropped = 0;
    let receivedTimes = [];
    let frameCount = 0;
    let status = "closed";
    let error = null;

    function snapshot() {
      const current = now();
      receivedTimes = receivedTimes.filter((time) => current - time <= 1000);
      return {
        open,
        status,
        error,
        streamId,
        fps: receivedTimes.length,
        lastFrameAt,
        dropped,
        frameCount,
      };
    }

    function emit() {
      try {
        onStatus(snapshot());
      } catch {
        // UI updates must not break the live stream.
      }
    }

    function drawCurrent() {
      if (!canvas || !frame) return;
      drawLiveFrame(canvas, image, frame, annotation ? [annotation] : []);
    }

    function clearAnnotation() {
      annotation = null;
      if (annotationTimer) {
        clearTimeout(annotationTimer);
        annotationTimer = null;
      }
    }

    function handleEvent(event) {
      if (!open || !event || typeof event !== "object") return;
      if (event.type === "live.frame") {
        if (streamId && event.streamId && event.streamId !== streamId) return;
        const applyFrame = (loadedImage) => {
          if (!open) return;
          frame = event;
          image = loadedImage;
          lastFrameAt = now();
          dropped = Math.max(dropped, Number(event.dropped) || 0);
          frameCount += 1;
          receivedTimes.push(now());
          drawCurrent();
          emit();
        };
        if (ImageImpl) {
          const nextImage = new ImageImpl();
          nextImage.onload = () => applyFrame(nextImage);
          nextImage.onerror = () => applyFrame(null);
          nextImage.src = `data:${event.mime || "image/jpeg"};base64,${event.data || ""}`;
        } else {
          applyFrame(null);
        }
        return;
      }
      if (event.type === "live.annotate") {
        annotation = {
          type: "live.annotate",
          x: event.x,
          y: event.y,
          kind: event.kind,
          ...(typeof event.label === "string" && event.label
            ? { label: event.label }
            : {}),
        };
        if (annotationTimer) clearTimeout(annotationTimer);
        annotationTimer = setTimeout(() => {
          annotationTimer = null;
          annotation = null;
          drawCurrent();
        }, 800);
        if (annotationTimer && typeof annotationTimer.unref === "function") {
          annotationTimer.unref();
        }
        drawCurrent();
        emit();
      }
    }

    async function openPanel() {
      if (open) return;
      if (!transportImpl || typeof transportImpl.request !== "function") {
        status = "error";
        error = t("liveUnavailable");
        emit();
        return;
      }
      open = true;
      status = "starting";
      error = null;
      generation += 1;
      const currentGeneration = generation;
      emit();
      if (typeof transportImpl.onEvent === "function") {
        eventUnsubscribe = transportImpl.onEvent(handleEvent);
      }
      try {
        const result = await transportImpl.request(
          "POST",
          "/api/live/subscribe",
          {
            display: requestedDisplay,
            fps: requestedFps,
            quality: requestedQuality,
            maxWidth: requestedMaxWidth,
          },
        );
        if (!open || currentGeneration !== generation) {
          if (result && typeof result.streamId === "string" && result.streamId) {
            try {
              await transportImpl.request("POST", "/api/live/unsubscribe", {
                streamId: result.streamId,
              });
            } catch {
              // The subscription is being abandoned.
            }
          }
          return;
        }
        streamId =
          result && typeof result.streamId === "string" ? result.streamId : null;
        if (!streamId) throw new Error(t("liveUnavailable"));
        status = "live";
        error = null;
        emit();
      } catch (caught) {
        if (!open || currentGeneration !== generation) return;
        status = "error";
        error =
          caught && typeof caught.message === "string" && caught.message
            ? caught.message
            : t("liveUnavailable");
        open = false;
        if (eventUnsubscribe) {
          try {
            eventUnsubscribe();
          } catch {
            // Already removed.
          }
          eventUnsubscribe = null;
        }
        emit();
      }
    }

    function closePanel() {
      if (!open && !streamId) return Promise.resolve();
      open = false;
      generation += 1;
      status = "closed";
      error = null;
      const previousStream = streamId;
      streamId = null;
      clearAnnotation();
      frame = null;
      image = null;
      lastFrameAt = null;
      dropped = 0;
      receivedTimes = [];
      frameCount = 0;
      if (eventUnsubscribe) {
        try {
          eventUnsubscribe();
        } catch {
          // Already removed.
        }
        eventUnsubscribe = null;
      }
      emit();
      if (
        previousStream &&
        transportImpl &&
        typeof transportImpl.request === "function"
      ) {
        return transportImpl
          .request("POST", "/api/live/unsubscribe", {
            streamId: previousStream,
          })
          .catch(() => undefined);
      }
      return Promise.resolve();
    }

    return {
      open: openPanel,
      close: closePanel,
      handleEvent,
      isOpen: () => open,
      getStatus: snapshot,
    };
  }

  function relayStorage() {
    try {
      return typeof window !== "undefined" ? window.localStorage : null;
    } catch {
      return null;
    }
  }

  function readStoredRelayCredentials(storage = relayStorage()) {
    if (!storage) return null;
    try {
      const raw = storage.getItem(RELAY_STORAGE_KEY);
      if (!raw) return null;
      const parsed = parseResponseBody(raw);
      if (
        parsed &&
        typeof parsed.room === "string" &&
        parsed.room &&
        typeof parsed.clientToken === "string" &&
        parsed.clientToken
      ) {
        return { room: parsed.room, clientToken: parsed.clientToken };
      }
    } catch {
      // Ignore unavailable or malformed storage.
    }
    return null;
  }

  function storeRelayCredentials(credentials, storage = relayStorage()) {
    if (!storage) return;
    try {
      storage.setItem(
        RELAY_STORAGE_KEY,
        JSON.stringify({
          room: credentials.room,
          clientToken: credentials.clientToken,
        }),
      );
    } catch {
      // Pairing still works for this page load when storage is unavailable.
    }
  }

  function clearStoredRelayCredentials(storage = relayStorage()) {
    if (!storage) return;
    try {
      storage.removeItem(RELAY_STORAGE_KEY);
    } catch {
      // Nothing to clear when storage is unavailable.
    }
  }

  async function detectRelayHost(options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    try {
      const response = await fetchImpl("/health", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) return false;
      const data = parseResponseBody(await response.text());
      return Boolean(data && data.service === "web-access-relay");
    } catch {
      return false;
    }
  }

  async function pairWithRelayCode(code, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const storage = options.storage === undefined ? relayStorage() : options.storage;
    let response;
    try {
      response = await fetchImpl("/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ code }),
      });
    } catch {
      throw transportError(t("pairInvalid"), "NETWORK_ERROR", 0);
    }
    const data = parseResponseBody(await response.text());
    if (!response.ok) {
      const error = new Error(
        data && typeof data.error === "string" && data.error
          ? data.error
          : t("pairInvalid"),
      );
      error.status = response.status;
      error.code = data && data.code;
      throw error;
    }
    if (
      !data ||
      typeof data.clientToken !== "string" ||
      !data.clientToken ||
      typeof data.room !== "string" ||
      !data.room
    ) {
      throw transportError(t("pairInvalid"), "INVALID_RESPONSE", 502);
    }
    const credentials = {
      room: data.room,
      clientToken: data.clientToken,
    };
    storeRelayCredentials(credentials, storage);
    return credentials;
  }

  function createDirectTransport(options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const urlToken =
      options.urlToken !== undefined
        ? options.urlToken
        : new URLSearchParams(window.location.search).get("t");
    const clientId = options.clientId || createClientId("direct:");
    const listeners = new Set();
    const eventListeners = new Set();
    let closed = false;
    let eventTimer = null;
    let eventPolling = false;
    const status = {
      kind: TRANSPORT_KINDS.DIRECT,
      state: "connected",
      reason: null,
    };

    function directHeaders() {
      const headers = { "X-PI-Web-Client": clientId };
      if (urlToken) headers.Authorization = `Bearer ${urlToken}`;
      return headers;
    }

    function scheduleEventPoll(delay) {
      if (closed || eventPolling || eventListeners.size === 0 || eventTimer) {
        return;
      }
      eventTimer = setTimeout(() => {
        eventTimer = null;
        void pollEvents();
      }, delay);
      if (eventTimer && typeof eventTimer.unref === "function") {
        eventTimer.unref();
      }
    }

    async function pollEvents() {
      if (closed || eventPolling || eventListeners.size === 0) return;
      eventPolling = true;
      let delay = 25;
      try {
        const response = await fetchImpl("/api/live/events?waitMs=1000", {
          method: "GET",
          headers: directHeaders(),
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!closed && response && response.ok) {
          const data = parseResponseBody(await response.text());
          if (data && data.event) {
            delay = 0;
            for (const listener of [...eventListeners]) {
              try {
                listener(data.event);
              } catch {
                // Event listeners must not break polling.
              }
            }
          }
        } else if (!closed && response && response.status === 401) {
          delay = 1000;
        }
      } catch {
        delay = 500;
      } finally {
        eventPolling = false;
        if (!closed && eventListeners.size > 0) scheduleEventPoll(delay);
      }
    }

    return {
      kind: TRANSPORT_KINDS.DIRECT,
      clientId,
      async request(method, path, body) {
        const headers = directHeaders();
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }
        let response;
        try {
          response = await fetchImpl(path, {
            method: method || "GET",
            headers,
            credentials: "same-origin",
            cache: "no-store",
            body: body === undefined ? undefined : JSON.stringify(body),
          });
        } catch {
          const error = new Error(t("requestFailed"));
          error.status = 0;
          error.code = "NETWORK_ERROR";
          throw error;
        }
        const data = parseResponseBody(await response.text());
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
      },
      subscribe(listener) {
        listeners.add(listener);
        listener({ ...status });
        return () => {
          listeners.delete(listener);
        };
      },
      onEvent(listener) {
        eventListeners.add(listener);
        if (eventListeners.size === 1) scheduleEventPoll(0);
        return () => {
          eventListeners.delete(listener);
          if (eventListeners.size === 0 && eventTimer) {
            clearTimeout(eventTimer);
            eventTimer = null;
          }
        };
      },
      close() {
        closed = true;
        if (eventTimer) {
          clearTimeout(eventTimer);
          eventTimer = null;
        }
        eventListeners.clear();
        listeners.clear();
      },
    };
  }

  function createRelayTransport(options = {}) {
    const credentials = options.credentials || {};
    const room =
      typeof options.room === "string" ? options.room : credentials.room;
    const clientToken =
      typeof options.clientToken === "string"
        ? options.clientToken
        : credentials.clientToken;
    const locationLike =
      options.location ||
      (typeof window !== "undefined"
        ? window.location
        : { protocol: "https:", host: "localhost" });
    const WebSocketImpl =
      options.WebSocketImpl ||
      (typeof WebSocket !== "undefined" ? WebSocket : null);
    const reconnectBaseMs =
      options.reconnectBaseMs === undefined ? 1000 : options.reconnectBaseMs;
    const reconnectMaxMs =
      options.reconnectMaxMs === undefined ? 30000 : options.reconnectMaxMs;
    const authTimeoutMs =
      options.authTimeoutMs === undefined ? 15000 : options.authTimeoutMs;
    const listeners = new Set();
    const signalListeners = new Set();
    const eventListeners = new Set();
    const pending = new Map();
    const readyWaiters = new Set();
    let nextId = 1;
    let socket = null;
    let open = false;
    let stopped = false;
    let terminal = false;
    let accessToken = null;
    let grantedStunUrls = null;
    let attempt = 0;
    let retryTimer = null;
    let state = "connecting";
    let reason = null;

    function snapshot() {
      return { kind: TRANSPORT_KINDS.RELAY, state, reason };
    }

    function setState(next, nextReason = null) {
      state = next;
      reason = nextReason;
      const value = snapshot();
      for (const listener of [...listeners]) {
        try {
          listener({ ...value });
        } catch {
          // Listener errors must not break the socket.
        }
      }
    }

    function rejectPending(error) {
      for (const entry of [...pending.values()]) entry.reject(error);
      pending.clear();
    }

    function resolveReady() {
      for (const waiter of [...readyWaiters]) waiter.resolve();
      readyWaiters.clear();
    }

    function rejectReady(error) {
      for (const waiter of [...readyWaiters]) waiter.reject(error);
      readyWaiters.clear();
    }

    function waitUntilAuthorized() {
      if (accessToken && open && socket && socket.readyState === 1) {
        return Promise.resolve();
      }
      if (stopped) {
        return Promise.reject(
          transportError(t("requestFailed"), "RELAY_DISCONNECTED", 503),
        );
      }
      if (terminal) {
        return Promise.reject(
          transportError(t("requestFailed"), "RELAY_TERMINAL", 503),
        );
      }
      return new Promise((resolve, reject) => {
        const waiter = {};
        let timer = null;
        waiter.resolve = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        waiter.reject = (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        };
        timer = setTimeout(() => {
          readyWaiters.delete(waiter);
          reject(
            transportError(t("requestFailed"), "RELAY_AUTH_TIMEOUT", 503),
          );
        }, authTimeoutMs);
        readyWaiters.add(waiter);
      });
    }

    function handleTerminal(eventName) {
      terminal = true;
      const message = t(
        eventName === "revoked" ? "clientsRevoked" : "hostDisconnected",
      );
      const error = transportError(
        message,
        eventName === "revoked" ? "RELAY_REVOKED" : "RELAY_HOST_DISCONNECTED",
        503,
      );
      rejectPending(error);
      rejectReady(error);
      const ws = socket;
      try {
        if (ws) ws.close();
      } catch {
        // Already closed.
      }
      setState("disconnected", eventName);
    }

    function handleFrame(raw) {
      let text = null;
      if (typeof raw === "string") text = raw;
      else if (raw instanceof ArrayBuffer) {
        text = new TextDecoder().decode(new Uint8Array(raw));
      }
      if (text === null) return;
      const frame = parseResponseBody(text);
      if (!frame || frame.v !== RELAY_FRAME_VERSION) return;
      if (frame.type === "signal") {
        for (const listener of [...signalListeners]) {
          try {
            listener(frame.signal);
          } catch {
            // Signal listeners must not break the relay socket.
          }
        }
        return;
      }
      if (frame.type === "event") {
        if (
          frame.event === "grant" &&
          typeof frame.token === "string" &&
          frame.token
        ) {
          accessToken = frame.token;
          if (Array.isArray(frame.stunUrls)) {
            grantedStunUrls = frame.stunUrls.filter(
              (url) => typeof url === "string",
            );
          }
          resolveReady();
        } else if (
          frame.event === "host_disconnected" ||
          frame.event === "revoked"
        ) {
          handleTerminal(frame.event);
        } else {
          const event = decodeLiveEventFrame(frame);
          if (event) {
            for (const listener of [...eventListeners]) {
              try {
                listener(event);
              } catch {
                // Event listeners must not break the relay socket.
              }
            }
          }
        }
        return;
      }
      if (frame.type !== "res" && frame.type !== "err") return;
      const key = String(frame.id);
      const entry = pending.get(key);
      if (!entry) return;
      pending.delete(key);
      if (frame.type === "res") {
        entry.resolve(frame.body === undefined ? null : frame.body);
        return;
      }
      const error = new Error(
        typeof frame.error === "string" && frame.error
          ? frame.error
          : t("requestFailed"),
      );
      error.code = typeof frame.code === "string" ? frame.code : "INTERNAL";
      error.status = typeof frame.status === "number" ? frame.status : 500;
      if (frame.conflict !== undefined) error.conflict = frame.conflict;
      entry.reject(error);
    }

    function scheduleReconnect() {
      if (stopped || terminal) return;
      const delay = Math.min(
        reconnectMaxMs,
        reconnectBaseMs * 2 ** Math.min(attempt, 20),
      );
      attempt += 1;
      setState("disconnected", "closed");
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!stopped && !terminal) connect();
      }, delay);
      if (retryTimer && typeof retryTimer.unref === "function") {
        retryTimer.unref();
      }
    }

    function connect() {
      if (stopped || terminal) return;
      if (!WebSocketImpl || !room || !clientToken) {
        setState("disconnected", "invalid");
        return;
      }
      setState("connecting");
      const protocol = locationLike.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${locationLike.host}/ws?role=client&room=${encodeURIComponent(
        room,
      )}&token=${encodeURIComponent(clientToken)}`;
      let ws;
      try {
        ws = new WebSocketImpl(url);
      } catch {
        handleDisconnect();
        return;
      }
      socket = ws;
      const listen = (type, handler) => {
        if (typeof ws.addEventListener === "function") {
          ws.addEventListener(type, handler);
        } else {
          ws[`on${type}`] = handler;
        }
      };
      listen("open", () => {
        if (socket !== ws) return;
        open = true;
        attempt = 0;
        setState("connected");
      });
      listen("message", (event) => {
        if (socket !== ws) return;
        const raw =
          event && typeof event === "object" && "data" in event
            ? event.data
            : event;
        handleFrame(raw);
      });
      listen("close", () => {
        if (socket !== ws) return;
        socket = null;
        open = false;
        accessToken = null;
        if (terminal || stopped) {
          setState("disconnected", terminal ? reason : null);
          return;
        }
        const error = transportError(
          t("requestFailed"),
          "RELAY_DISCONNECTED",
          503,
        );
        rejectPending(error);
        rejectReady(error);
        scheduleReconnect();
      });
      listen("error", () => {
        // The close event owns reconnection scheduling.
      });
    }

    function handleDisconnect() {
      if (stopped || terminal) return;
      const error = transportError(
        t("requestFailed"),
        "RELAY_DISCONNECTED",
        503,
      );
      rejectPending(error);
      rejectReady(error);
      scheduleReconnect();
    }

    const transport = {
      kind: TRANSPORT_KINDS.RELAY,
      request(method, path, body) {
        if (stopped) {
          return Promise.reject(
            transportError(t("requestFailed"), "RELAY_DISCONNECTED", 503),
          );
        }
        if (terminal) {
          return Promise.reject(
            transportError(t("requestFailed"), "RELAY_TERMINAL", 503),
          );
        }
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(String(id), { resolve, reject });
          waitUntilAuthorized()
            .then(() => {
              if (!socket || socket.readyState !== 1) {
                throw transportError(
                  t("requestFailed"),
                  "RELAY_DISCONNECTED",
                  503,
                );
              }
              const headers = {};
              if (body !== undefined) {
                headers["Content-Type"] = "application/json";
              }
              if (accessToken) {
                headers.Authorization = `Bearer ${accessToken}`;
              }
              const frame = {
                v: RELAY_FRAME_VERSION,
                id,
                type: "req",
                method: method || "GET",
                path,
              };
              if (Object.keys(headers).length > 0) frame.headers = headers;
              if (body !== undefined) frame.body = body;
              socket.send(JSON.stringify(frame));
            })
            .catch((error) => {
              pending.delete(String(id));
              reject(error);
            });
        });
      },
      subscribe(listener) {
        listeners.add(listener);
        listener(snapshot());
        return () => {
          listeners.delete(listener);
        };
      },
      sendSignal(signal) {
        if (stopped) {
          return Promise.reject(
            transportError(t("requestFailed"), "RELAY_DISCONNECTED", 503),
          );
        }
        if (terminal) {
          return Promise.reject(
            transportError(t("requestFailed"), "RELAY_TERMINAL", 503),
          );
        }
        return waitUntilAuthorized().then(() => {
          if (!socket || socket.readyState !== 1) {
            throw transportError(t("requestFailed"), "RELAY_DISCONNECTED", 503);
          }
          socket.send(
            JSON.stringify({
              v: RELAY_FRAME_VERSION,
              id: 0,
              type: "signal",
              signal,
            }),
          );
        });
      },
      onSignal(listener) {
        signalListeners.add(listener);
        return () => {
          signalListeners.delete(listener);
        };
      },
      onEvent(listener) {
        eventListeners.add(listener);
        return () => {
          eventListeners.delete(listener);
        };
      },
      getAccessToken() {
        return accessToken;
      },
      getStunUrls() {
        return Array.isArray(grantedStunUrls) ? [...grantedStunUrls] : null;
      },
      waitForAccessToken() {
        if (accessToken && open && socket && socket.readyState === 1) {
          return Promise.resolve(accessToken);
        }
        return waitUntilAuthorized().then(() => {
          if (!accessToken) {
            throw transportError(t("requestFailed"), "RELAY_DISCONNECTED", 503);
          }
          return accessToken;
        });
      },
      close() {
        stopped = true;
        terminal = false;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        const error = transportError(
          t("requestFailed"),
          "RELAY_DISCONNECTED",
          503,
        );
        rejectPending(error);
        rejectReady(error);
        const ws = socket;
        socket = null;
        open = false;
        accessToken = null;
        if (ws) {
          try {
            ws.close();
          } catch {
            // Already closed.
          }
        }
        signalListeners.clear();
        eventListeners.clear();
        setState("disconnected", null);
      },
      status: snapshot,
    };

    connect();
    return transport;
  }

  function serializeP2PDescription(description) {
    if (!description) return null;
    const value =
      typeof description.toJSON === "function"
        ? description.toJSON()
        : description;
    if (
      !value ||
      (value.type !== "offer" && value.type !== "answer") ||
      typeof value.sdp !== "string"
    ) {
      return null;
    }
    return { type: value.type, sdp: value.sdp };
  }

  function serializeP2PCandidate(candidate) {
    if (!candidate) return null;
    const value =
      typeof candidate.toJSON === "function" ? candidate.toJSON() : candidate;
    if (!value || typeof value.candidate !== "string") return null;
    return {
      candidate: value.candidate,
      sdpMid: value.sdpMid === undefined ? null : value.sdpMid,
      sdpMLineIndex:
        value.sdpMLineIndex === undefined ? null : value.sdpMLineIndex,
      ...(value.usernameFragment !== undefined
        ? { usernameFragment: value.usernameFragment }
        : {}),
    };
  }

  function createP2PTransport(options = {}) {
    const credentials = options.credentials || {};
    const room =
      typeof options.room === "string" ? options.room : credentials.room;
    const clientToken =
      typeof options.clientToken === "string"
        ? options.clientToken
        : credentials.clientToken;
    const RTCPeerConnectionImpl =
      options.RTCPeerConnectionImpl ||
      (typeof RTCPeerConnection !== "undefined" ? RTCPeerConnection : null);
    const configuredStunUrls = Array.isArray(options.stunUrls)
      ? options.stunUrls
      : null;
    const p2pTimeoutMs =
      options.p2pTimeoutMs === undefined ? 6000 : options.p2pTimeoutMs;
    const relay =
      options.relayTransport ||
      createRelayTransport({
        ...options,
        room,
        clientToken,
      });
    const listeners = new Set();
    const eventListeners = new Set();
    const routeWaiters = [];
    const pendingP2P = new Map();
    const pendingRemoteCandidates = [];
    const bufferedOutgoingCandidates = [];
    let outgoingChain = Promise.resolve();
    let incomingChain = Promise.resolve();
    let relayStatus = { state: "connecting", reason: null };
    let status = {
      kind: TRANSPORT_KINDS.P2P,
      state: "connecting",
      reason: null,
    };
    let closed = false;
    let fallback = false;
    let terminalError = null;
    let negotiationStarted = false;
    let p2pState = "connecting";
    let pc = null;
    let dc = null;
    let p2pTimer = null;
    let signalUnsubscribe = null;
    let relayUnsubscribe = null;
    let relayEventUnsubscribe = null;
    let offerSent = false;
    let remoteDescriptionSet = false;
    let nextId = 1;

    function snapshot() {
      return { ...status };
    }

    function emit(next) {
      status = next;
      for (const listener of [...listeners]) {
        try {
          listener({ ...status });
        } catch {
          // Listener errors must not break the transport.
        }
      }
    }

    function emitEvent(event) {
      for (const listener of [...eventListeners]) {
        try {
          listener(event);
        } catch {
          // Event listener errors must not break the transport.
        }
      }
    }

    function clearP2PTimer() {
      if (p2pTimer) {
        clearTimeout(p2pTimer);
        p2pTimer = null;
      }
    }

    function resolveRouteWaiters() {
      for (const resolve of routeWaiters.splice(0)) resolve();
    }

    function waitForRoute() {
      if (closed || fallback || p2pState === "open") {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        routeWaiters.push(resolve);
      });
    }

    function rejectPendingP2P(code, message, errorStatus) {
      for (const entry of [...pendingP2P.values()]) {
        entry.reject(transportError(message, code, errorStatus));
      }
      pendingP2P.clear();
    }

    function cleanupP2P(rejectCode, rejectMessage, rejectStatus) {
      clearP2PTimer();
      if (signalUnsubscribe) {
        try {
          signalUnsubscribe();
        } catch {
          // Already removed.
        }
        signalUnsubscribe = null;
      }
      const channel = dc;
      dc = null;
      if (channel) {
        channel.onopen = null;
        channel.onclose = null;
        channel.onmessage = null;
        channel.onerror = null;
        try {
          channel.close();
        } catch {
          // Already closed.
        }
      }
      const connection = pc;
      pc = null;
      if (connection) {
        connection.onicecandidate = null;
        connection.onconnectionstatechange = null;
        try {
          connection.close();
        } catch {
          // Already closed.
        }
      }
      pendingRemoteCandidates.length = 0;
      bufferedOutgoingCandidates.length = 0;
      if (rejectCode) {
        rejectPendingP2P(rejectCode, rejectMessage, rejectStatus);
      }
    }

    function fallbackToRelay(reason, code, message) {
      if (closed || fallback) return;
      fallback = true;
      p2pState = "failed";
      cleanupP2P(
        code || "P2P_DISCONNECTED",
        message || t("requestFailed"),
        503,
      );
      resolveRouteWaiters();
      emit({
        kind: TRANSPORT_KINDS.RELAY,
        state: relayStatus.state,
        reason: relayStatus.reason,
      });
    }

    function handleDataChannelMessage(event) {
      const raw =
        event && typeof event === "object" && "data" in event
          ? event.data
          : event;
      let text = null;
      if (typeof raw === "string") text = raw;
      else if (raw instanceof ArrayBuffer) {
        text = new TextDecoder().decode(new Uint8Array(raw));
      }
      if (text === null) return;
      const frame = parseResponseBody(text);
      if (!frame || frame.v !== RELAY_FRAME_VERSION) return;
      if (frame.type === "event") {
        const event = decodeLiveEventFrame(frame);
        if (event) emitEvent(event);
        return;
      }
      if (frame.type !== "res" && frame.type !== "err") return;
      const key = String(frame.id);
      const entry = pendingP2P.get(key);
      if (!entry) return;
      pendingP2P.delete(key);
      if (frame.type === "res") {
        entry.resolve(frame.body === undefined ? null : frame.body);
        return;
      }
      const error = new Error(
        typeof frame.error === "string" && frame.error
          ? frame.error
          : t("requestFailed"),
      );
      error.code = typeof frame.code === "string" ? frame.code : "INTERNAL";
      error.status = typeof frame.status === "number" ? frame.status : 500;
      if (frame.conflict !== undefined) error.conflict = frame.conflict;
      entry.reject(error);
    }

    function handleIncomingSignal(signal) {
      incomingChain = incomingChain
        .then(async () => {
          if (closed || fallback || !pc || !signal || typeof signal !== "object") {
            return;
          }
          if (signal.kind === "reject") {
            fallbackToRelay(
              typeof signal.code === "string" ? signal.code : "p2p_rejected",
            );
            return;
          }
          if (signal.kind === "candidate") {
            const candidate = signal.candidate;
            if (candidate === null || candidate === undefined) return;
            if (!remoteDescriptionSet) {
              pendingRemoteCandidates.push(candidate);
              return;
            }
            try {
              await pc.addIceCandidate(candidate);
            } catch {
              // An unusable remote candidate must not break negotiation.
            }
            return;
          }
          if (signal.kind === "answer") {
            if (
              !signal.description ||
              typeof signal.description.sdp !== "string" ||
              remoteDescriptionSet
            ) {
              return;
            }
            try {
              await pc.setRemoteDescription({
                type: "answer",
                sdp: signal.description.sdp,
              });
              if (closed || fallback || !pc) return;
              remoteDescriptionSet = true;
              const queued = pendingRemoteCandidates.splice(0);
              for (const candidate of queued) {
                try {
                  await pc.addIceCandidate(candidate);
                } catch {
                  // Ignore stale candidate failures.
                }
              }
            } catch {
              fallbackToRelay("p2p_negotiation_failed");
            }
          }
        })
        .catch(() => {
          if (!closed && !fallback) fallbackToRelay("p2p_negotiation_failed");
        });
    }

    function queueOutgoingSignal(signal) {
      if (closed || fallback) return;
      if (!offerSent && signal.kind !== "offer") {
        bufferedOutgoingCandidates.push(signal);
        return;
      }
      outgoingChain = outgoingChain.then(async () => {
        if (closed || fallback) return;
        try {
          await relay.sendSignal(signal);
        } catch {
          if (!closed && !fallback) fallbackToRelay("p2p_signal_failed");
        }
      });
    }

    function startP2PNegotiation() {
      if (
        negotiationStarted ||
        closed ||
        fallback ||
        p2pState !== "connecting"
      ) {
        return;
      }
      negotiationStarted = true;
      void (async () => {
        try {
          if (typeof relay.waitForAccessToken === "function") {
            await relay.waitForAccessToken();
          }
          if (closed || fallback) return;
          if (!setupP2P()) return;
          const offer = await pc.createOffer();
          if (closed || fallback || !pc) return;
          await pc.setLocalDescription(offer);
          if (closed || fallback || !pc) return;
          const description = serializeP2PDescription(
            pc.localDescription || offer,
          );
          if (!description || description.type !== "offer") {
            fallbackToRelay("p2p_offer_failed");
            return;
          }
          await relay.sendSignal({ kind: "offer", description });
          if (closed || fallback) return;
          offerSent = true;
          for (const signal of bufferedOutgoingCandidates.splice(0)) {
            queueOutgoingSignal(signal);
          }
        } catch {
          if (!closed && !fallback) fallbackToRelay("p2p_signal_failed");
        }
      })();
    }

    function setupP2P() {
      if (pc) return true;
      if (!RTCPeerConnectionImpl || typeof relay.sendSignal !== "function" || typeof relay.onSignal !== "function") {
        fallbackToRelay("p2p_unsupported");
        return false;
      }
      const grantedStunUrls =
        typeof relay.getStunUrls === "function" ? relay.getStunUrls() : null;
      const stunUrls =
        configuredStunUrls ||
        (Array.isArray(grantedStunUrls) ? grantedStunUrls : DEFAULT_STUN_URLS);
      try {
        pc = new RTCPeerConnectionImpl({
          iceServers: stunUrls.map((urls) => ({ urls })),
        });
        dc = pc.createDataChannel(P2P_CHANNEL_LABEL, { ordered: true });
      } catch {
        cleanupP2P();
        fallbackToRelay("p2p_unsupported");
        return false;
      }
      const channel = dc;
      const connection = pc;
      channel.onopen = () => {
        if (closed || fallback || dc !== channel) return;
        p2pState = "open";
        clearP2PTimer();
        emit({
          kind: TRANSPORT_KINDS.P2P,
          state: "connected",
          reason: null,
        });
        resolveRouteWaiters();
      };
      channel.onclose = () => {
        if (closed || fallback || dc !== channel) return;
        fallbackToRelay(
          p2pState === "open" ? "p2p_closed" : "p2p_failed",
        );
      };
      channel.onerror = () => {
        if (closed || fallback || dc !== channel) return;
        fallbackToRelay("p2p_failed");
      };
      channel.onmessage = handleDataChannelMessage;
      connection.onicecandidate = (event) => {
        if (closed || fallback || pc !== connection) return;
        const candidate = serializeP2PCandidate(event && event.candidate);
        queueOutgoingSignal({ kind: "candidate", candidate });
      };
      connection.onconnectionstatechange = () => {
        if (closed || fallback || pc !== connection) return;
        const state = connection.connectionState;
        if (
          state === "failed" ||
          state === "closed" ||
          state === "disconnected"
        ) {
          fallbackToRelay(
            p2pState === "open" ? "p2p_disconnected" : "p2p_failed",
          );
        }
      };
      signalUnsubscribe = relay.onSignal(handleIncomingSignal);
      return true;
    }

    function handleRelayStatus(next) {
      if (closed) return;
      relayStatus = {
        state: next && next.state ? next.state : "connecting",
        reason: (next && next.reason) || null,
      };
      if (
        relayStatus.reason === "host_disconnected" ||
        relayStatus.reason === "revoked"
      ) {
        const terminalReason = relayStatus.reason;
        const code =
          terminalReason === "revoked"
            ? "RELAY_REVOKED"
            : "RELAY_HOST_DISCONNECTED";
        const message = t(
          terminalReason === "revoked" ? "clientsRevoked" : "hostDisconnected",
        );
        terminalError = { code, message };
        fallback = true;
        p2pState = "failed";
        cleanupP2P(code, message, 503);
        resolveRouteWaiters();
        emit({
          kind: TRANSPORT_KINDS.RELAY,
          state: "disconnected",
          reason: terminalReason,
        });
        return;
      }
      if (fallback) {
        emit({
          kind: TRANSPORT_KINDS.RELAY,
          state: relayStatus.state,
          reason: relayStatus.reason,
        });
        return;
      }
      if (p2pState === "connecting" && relayStatus.state === "connected") {
        startP2PNegotiation();
        return;
      }
      if (p2pState === "connecting" && relayStatus.state === "disconnected") {
        fallbackToRelay("relay_disconnected");
      }
    }

    function p2pRequest(method, path, body) {
      return (async () => {
        if (
          closed ||
          fallback ||
          p2pState !== "open" ||
          !dc ||
          dc.readyState !== "open"
        ) {
          if (!closed && !fallback) fallbackToRelay("p2p_not_open");
          return relay.request(method, path, body);
        }
        let token = null;
        try {
          token =
            typeof relay.getAccessToken === "function"
              ? relay.getAccessToken()
              : null;
          if (!token && typeof relay.waitForAccessToken === "function") {
            token = await relay.waitForAccessToken();
          }
        } catch {
          if (!closed && !fallback) fallbackToRelay("p2p_token_unavailable");
          return relay.request(method, path, body);
        }
        if (
          closed ||
          fallback ||
          p2pState !== "open" ||
          !dc ||
          dc.readyState !== "open"
        ) {
          if (!closed && !fallback) fallbackToRelay("p2p_not_open");
          return relay.request(method, path, body);
        }
        if (!token) {
          fallbackToRelay("p2p_token_unavailable");
          return relay.request(method, path, body);
        }
        const channel = dc;
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pendingP2P.set(String(id), { resolve, reject });
          const headers = {};
          if (body !== undefined) headers["Content-Type"] = "application/json";
          headers.Authorization = `Bearer ${token}`;
          const frame = {
            v: RELAY_FRAME_VERSION,
            id,
            type: "req",
            method: method || "GET",
            path,
          };
          if (Object.keys(headers).length > 0) frame.headers = headers;
          if (body !== undefined) frame.body = body;
          try {
            channel.send(JSON.stringify(frame));
          } catch {
            pendingP2P.delete(String(id));
            fallbackToRelay("p2p_send_failed");
            resolve(relay.request(method, path, body));
          }
        });
      })();
    }

    async function request(method, path, body) {
      if (closed) {
        throw transportError(t("requestFailed"), "P2P_CLOSED", 503);
      }
      if (terminalError) {
        throw transportError(terminalError.message, terminalError.code, 503);
      }
      if (fallback || p2pState === "failed") {
        return relay.request(method, path, body);
      }
      if (p2pState === "open") {
        return p2pRequest(method, path, body);
      }
      await waitForRoute();
      if (closed) {
        throw transportError(t("requestFailed"), "P2P_CLOSED", 503);
      }
      if (terminalError) {
        throw transportError(terminalError.message, terminalError.code, 503);
      }
      if (fallback || p2pState !== "open") {
        return relay.request(method, path, body);
      }
      return p2pRequest(method, path, body);
    }

    function close() {
      if (closed) return;
      closed = true;
      p2pState = "failed";
      cleanupP2P("P2P_CLOSED", t("requestFailed"), 503);
      resolveRouteWaiters();
      if (relayUnsubscribe) {
        try {
          relayUnsubscribe();
        } catch {
          // Already removed.
        }
        relayUnsubscribe = null;
      }
      if (relayEventUnsubscribe) {
        try {
          relayEventUnsubscribe();
        } catch {
          // Already removed.
        }
        relayEventUnsubscribe = null;
      }
      eventListeners.clear();
      try {
        if (relay && typeof relay.close === "function") relay.close();
      } catch {
        // Already closed.
      }
      emit({
        kind: TRANSPORT_KINDS.RELAY,
        state: "disconnected",
        reason: null,
      });
    }

    const transport = {
      kind: TRANSPORT_KINDS.P2P,
      request,
      subscribe(listener) {
        listeners.add(listener);
        listener(snapshot());
        return () => {
          listeners.delete(listener);
        };
      },
      onEvent(listener) {
        eventListeners.add(listener);
        return () => {
          eventListeners.delete(listener);
        };
      },
      close,
      status: snapshot,
    };

    if (typeof relay.onEvent === "function") {
      relayEventUnsubscribe = relay.onEvent((event) => emitEvent(event));
    }

    // One P2P attempt per transport: start the negotiation clock now so a
    // missing relay connection also degrades within the P2P timeout budget.
    p2pTimer = setTimeout(() => {
      if (!closed && !fallback && p2pState === "connecting") {
        fallbackToRelay("p2p_timeout");
      }
    }, p2pTimeoutMs);
    if (p2pTimer && typeof p2pTimer.unref === "function") p2pTimer.unref();
    relayUnsubscribe = relay.subscribe(handleRelayStatus);
    return transport;
  }

  let dom = null;

  function collectDom() {
    return {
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
      transportBadge: document.getElementById("transport-badge"),
      transportState: document.getElementById("transport-state"),
      rePair: document.getElementById("re-pair"),
      pairing: document.getElementById("pairing"),
      pairTitle: document.getElementById("pair-title"),
      pairDesc: document.getElementById("pair-desc"),
      pairForm: document.getElementById("pair-form"),
      pairCode: document.getElementById("pair-code"),
      pairSubmit: document.getElementById("pair-submit"),
      pairError: document.getElementById("pair-error"),
      livePanel: document.getElementById("live-panel"),
      livePanelSummary: document.getElementById("live-panel-summary"),
      livePanelStatus: document.getElementById("live-panel-status"),
      livePanelStats: document.getElementById("live-panel-stats"),
      liveCanvas: document.getElementById("live-canvas"),
    };
  }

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
  let transport = null;
  let transportUnsubscribe = null;
  let liveController = null;
  let pairingBusy = false;
  let relayMode = false;

  function describeError(error) {
    if (error && error.status === 401) return t("unauthorized");
    if (error && typeof error.message === "string" && error.message) {
      return error.message;
    }
    return t("requestFailed");
  }

  async function apiRequest(method, path, body) {
    if (!transport) {
      throw transportError(t("requestFailed"), "TRANSPORT_UNAVAILABLE", 503);
    }
    return transport.request(method, path, body);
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
    const unavailable = !transport;
    dom.refresh.disabled = busy || unavailable;
    dom.refreshLabel.textContent = t("refresh");
    dom.sessionSelect.disabled = sessions.length === 0 || busy || unavailable;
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
    apiRequest("GET", `/api/states/preview?${params.toString()}`)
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
      const next = await apiRequest("GET", `/api/states?${params.toString()}`);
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
      const data = await apiRequest("GET", "/api/sessions");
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
      const result = await apiRequest("POST", "/api/states/switch", {
        sessionId,
        stateId,
        confirm,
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
      const result = await apiRequest("POST", "/api/states/fork", {
        sessionId,
        stateId,
        confirm,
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

  const terminalTransports = new WeakSet();

  function updateTransportIndicator(status) {
    if (!dom || !dom.transportBadge) return;
    const formatted = formatTransportStatus(status, LANGUAGE);
    dom.transportBadge.textContent = formatted.label;
    dom.transportBadge.dataset.transport = formatted.kind;
    dom.transportBadge.dataset.state = formatted.state;
    dom.transportState.textContent = formatted.stateLabel;
    dom.transportState.dataset.state = formatted.state;
  }

  function updateLivePanelStatus(status) {
    if (!dom || !dom.livePanel) return;
    const state = status && status.status ? status.status : "closed";
    if (state === "starting") {
      dom.livePanelStatus.textContent = t("liveStarting");
    } else if (state === "error") {
      dom.livePanelStatus.textContent = t("liveError", {
        error: (status && status.error) || t("liveUnavailable"),
      });
    } else if (state === "live") {
      dom.livePanelStatus.textContent =
        status && status.frameCount > 0 ? "" : t("liveWaiting");
    } else {
      dom.livePanelStatus.textContent = "";
    }
    if (state === "live" && status) {
      const lastFrame = status.lastFrameAt
        ? new Date(status.lastFrameAt).toLocaleTimeString()
        : "—";
      dom.livePanelStats.hidden = false;
      dom.livePanelStats.textContent = [
        t("liveFps", { n: Number(status.fps || 0).toFixed(1) }),
        t("liveLastFrame", { time: lastFrame }),
        t("liveDropped", { n: Number(status.dropped) || 0 }),
      ].join(" · ");
    } else {
      dom.livePanelStats.hidden = true;
    }
  }

  function closeLivePanel() {
    const controller = liveController;
    liveController = null;
    if (controller) {
      try {
        void controller.close();
      } catch {
        // Closing the panel is best-effort.
      }
    }
  }

  function openLivePanel() {
    if (!dom || !dom.livePanel || !dom.livePanel.open) return;
    if (!transport || transport.kind !== TRANSPORT_KINDS.DIRECT) return;
    if (!liveController) {
      liveController = createLivePanelController({
        transport,
        canvas: dom.liveCanvas,
        onStatus: updateLivePanelStatus,
      });
    }
    void liveController.open();
  }

  function configureLivePanel(next) {
    if (!dom || !dom.livePanel) return;
    closeLivePanel();
    const direct = Boolean(
      next &&
        next.kind === TRANSPORT_KINDS.DIRECT &&
        typeof next.onEvent === "function",
    );
    if (!direct) {
      dom.livePanel.hidden = true;
      if (dom.livePanel.open) dom.livePanel.open = false;
      updateLivePanelStatus({ status: "closed" });
      return;
    }
    dom.livePanel.hidden = false;
    updateLivePanelStatus({ status: "closed" });
  }

  function showPairError(text) {
    if (!dom) return;
    if (!text) {
      dom.pairError.hidden = true;
      dom.pairError.textContent = "";
      return;
    }
    dom.pairError.hidden = false;
    dom.pairError.textContent = text;
  }

  function showPairingPanel(message = null) {
    if (!dom) return;
    dom.pairing.hidden = false;
    dom.pairTitle.textContent = t("pairTitle");
    dom.pairDesc.textContent = t("pairDesc");
    dom.pairCode.placeholder = t("pairPlaceholder");
    dom.pairCode.setAttribute("aria-label", t("pairTitle"));
    dom.pairSubmit.textContent = t("pairButton");
    dom.rePair.hidden = true;
    if (message) showPairError(message);
    dom.empty.hidden = false;
    dom.empty.textContent = message || t("pairDesc");
    dom.stage.hidden = true;
    updateControls();
  }

  function hidePairingPanel() {
    if (!dom) return;
    dom.pairing.hidden = true;
    showPairError(null);
  }

  function relayModeTerminal(active, reason) {
    if (terminalTransports.has(active)) return;
    terminalTransports.add(active);
    clearStoredRelayCredentials();
    if (transportUnsubscribe) {
      transportUnsubscribe();
      transportUnsubscribe = null;
    }
    transport = null;
    try {
      active.close();
    } catch {
      // Already closed.
    }
    sessions = [];
    sessionId = null;
    list = null;
    selectedId = null;
    previewCache = new Map();
    nodeWraps = new Map();
    renderSessionOptions();
    const message = t(
      reason === "revoked" ? "clientsRevoked" : "hostDisconnected",
    );
    setStatus("error", message);
    showPairingPanel(message);
  }

  function setTransport(next) {
    if (transportUnsubscribe) {
      transportUnsubscribe();
      transportUnsubscribe = null;
    }
    const previous = transport;
    transport = next;
    if (previous && previous !== next && typeof previous.close === "function") {
      try {
        previous.close();
      } catch {
        // Already closed.
      }
    }
    if (!next) {
      configureLivePanel(null);
      updateTransportIndicator({
        kind: TRANSPORT_KINDS.RELAY,
        state: "disconnected",
        reason: null,
      });
      return;
    }
    configureLivePanel(next);
    transportUnsubscribe = next.subscribe((status) => {
      if (transport !== next) return;
      updateTransportIndicator(status);
      if (
        relayMode &&
        (status.reason === "host_disconnected" || status.reason === "revoked")
      ) {
        relayModeTerminal(next, status.reason);
      }
    });
  }

  async function connectRelayTransport(credentials) {
    hidePairingPanel();
    dom.rePair.hidden = false;
    const next = createP2PTransport({
      room: credentials.room,
      clientToken: credentials.clientToken,
    });
    setTransport(next);
    await loadSessions();
  }

  async function startRelayMode() {
    relayMode = true;
    const credentials = readStoredRelayCredentials();
    if (credentials) {
      await connectRelayTransport(credentials);
      return;
    }
    transport = null;
    updateTransportIndicator({
      kind: TRANSPORT_KINDS.RELAY,
      state: "disconnected",
      reason: null,
    });
    showPairingPanel();
    setStatus(null, "");
  }

  async function submitPairing(event) {
    if (event) event.preventDefault();
    if (pairingBusy || !dom) return;
    const code = dom.pairCode.value.trim();
    if (!code) {
      showPairError(t("pairInvalid"));
      return;
    }
    pairingBusy = true;
    dom.pairSubmit.disabled = true;
    dom.pairSubmit.textContent = t("pairSubmitting");
    showPairError(null);
    try {
      const credentials = await pairWithRelayCode(code);
      dom.pairCode.value = "";
      if (transport) setTransport(null);
      await connectRelayTransport(credentials);
    } catch (error) {
      const message =
        error && error.code === "RATE_LIMITED"
          ? t("pairRateLimited")
          : error && error.code === "PAIR_CODE_EXPIRED"
            ? t("pairExpired")
            : t("pairInvalid");
      showPairError(message);
    } finally {
      pairingBusy = false;
      if (dom) {
        dom.pairSubmit.disabled = false;
        dom.pairSubmit.textContent = t("pairButton");
      }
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
    dom.pairTitle.textContent = t("pairTitle");
    dom.pairDesc.textContent = t("pairDesc");
    dom.pairCode.placeholder = t("pairPlaceholder");
    dom.pairSubmit.textContent = t("pairButton");
    dom.rePair.textContent = t("pairAgain");
    if (dom.livePanelSummary) dom.livePanelSummary.textContent = t("liveTitle");
    if (dom.liveCanvas) dom.liveCanvas.setAttribute("aria-label", t("liveTitle"));
  }

  function init() {
    dom = collectDom();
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
    dom.pairForm.addEventListener("submit", (event) => {
      void submitPairing(event);
    });
    if (dom.livePanel) {
      dom.livePanel.addEventListener("toggle", () => {
        if (dom.livePanel.open) openLivePanel();
        else closeLivePanel();
      });
    }
    dom.rePair.addEventListener("click", () => {
      clearStoredRelayCredentials();
      if (transportUnsubscribe) {
        transportUnsubscribe();
        transportUnsubscribe = null;
      }
      const previous = transport;
      transport = null;
      if (previous && typeof previous.close === "function") {
        try {
          previous.close();
        } catch {
          // Already closed.
        }
      }
      sessions = [];
      sessionId = null;
      list = null;
      selectedId = null;
      previewCache = new Map();
      renderSessionOptions();
      updateTransportIndicator({
        kind: TRANSPORT_KINDS.RELAY,
        state: "disconnected",
        reason: null,
      });
      showPairingPanel();
      setStatus(null, "");
    });
    void (async () => {
      const relayHost = await detectRelayHost();
      if (relayHost) {
        await startRelayMode();
      } else {
        setTransport(createDirectTransport());
        await loadSessions();
      }
    })();
  }

  globalThis.PiWebAccessTransports = {
    TRANSPORT_KINDS,
    createDirectTransport,
    createRelayTransport,
    createP2PTransport,
    transportKindLabel,
    transportStateLabel,
    formatTransportStatus,
    pairWithRelayCode,
    detectRelayHost,
    readStoredRelayCredentials,
    storeRelayCredentials,
    clearStoredRelayCredentials,
    decodeLiveEventFrame,
  };

  globalThis.PiWebAccessLive = {
    liveAnnotationCanvasPoint,
    drawLiveFrame,
    createLivePanelController,
    createClientId,
  };

  if (
    typeof document !== "undefined" &&
    document.getElementById("session-select")
  ) {
    init();
  }
})();
