import {
  WEB_ACCESS_LIVE_DEFAULT_FPS,
  WEB_ACCESS_LIVE_EVENT_FRAME,
  WEB_ACCESS_LIVE_MAX_FRAME_BASE64_BYTES,
  WEB_ACCESS_LIVE_MIN_MAX_WIDTH,
  WEB_ACCESS_LIVE_MIN_QUALITY,
  type WebAccessLiveAnnotationEvent,
  type WebAccessLiveDisplay,
  type WebAccessLiveEvent,
  type WebAccessLiveFrameEvent,
  type WebAccessLiveSubscribeParams,
  normalizeWebAccessLiveSubscribeParams,
} from "@pi-desktop/shared";

export type LiveCaptureResult = {
  pngBase64: string;
  width?: number;
  height?: number;
  originX?: number;
  originY?: number;
};

export type LiveFrameEncoderOptions = {
  maxWidth: number;
  quality: number;
};

export type LiveFrameEncoderResult = {
  data: string;
  width: number;
  height: number;
};

export type LiveFrameEncoder = (
  pngBase64: string,
  options: LiveFrameEncoderOptions,
) => LiveFrameEncoderResult | null | Promise<LiveFrameEncoderResult | null>;

export type LiveEventSender = (
  connectionId: string,
  event: WebAccessLiveEvent,
) => Promise<void> | void;

export type LiveSendCanceller = (
  connectionId: string,
  streamId?: string,
) => void;

export type LiveServiceLogger = (
  level: "info" | "warn" | "error",
  message: string,
  data?: unknown,
) => void;

export type WebAccessLiveServiceOptions = {
  capture: (display: WebAccessLiveDisplay) => Promise<LiveCaptureResult>;
  encodeJpeg: LiveFrameEncoder;
  sendEvent: LiveEventSender;
  cancelSend?: LiveSendCanceller;
  isAllowed?: () => boolean;
  now?: () => number;
  setTimer?: (handler: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  randomId?: () => string;
  maxFrameBase64Bytes?: number;
  log?: LiveServiceLogger;
};

type Subscription = {
  streamId: string;
  connectionId: string;
  params: WebAccessLiveSubscribeParams;
  seq: number;
  dropped: number;
  stopped: boolean;
  capturing: boolean;
  sending: boolean;
  pending: WebAccessLiveFrameEvent | null;
  timer: unknown;
};

export class WebAccessLiveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WebAccessLiveError";
    this.code = code;
  }
}

const MAX_ENCODE_ATTEMPTS = 8;

export class WebAccessLiveService {
  private readonly options: WebAccessLiveServiceOptions;
  private readonly now: () => number;
  private readonly setTimer: (handler: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly maxFrameBase64Bytes: number;
  private readonly subscriptions = new Map<string, Subscription>();

  constructor(options: WebAccessLiveServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((handler, ms) => {
        const timer = setTimeout(handler, ms);
        timer.unref?.();
        return timer;
      });
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as never));
    this.maxFrameBase64Bytes =
      options.maxFrameBase64Bytes ??
      WEB_ACCESS_LIVE_MAX_FRAME_BASE64_BYTES;
  }

  private allowed(): boolean {
    return this.options.isAllowed ? this.options.isAllowed() : true;
  }

  isAllowed(): boolean {
    return this.allowed();
  }

  private newStreamId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = this.options.randomId
        ? this.options.randomId()
        : `live-${globalThis.crypto.randomUUID()}`;
      if (candidate && !this.subscriptions.has(candidate)) return candidate;
    }
    throw new WebAccessLiveError(
      "INTERNAL",
      "could not allocate live stream id",
    );
  }

  subscribe(
    connectionId: string,
    rawParams: unknown,
  ): { streamId: string; params: WebAccessLiveSubscribeParams } {
    if (typeof connectionId !== "string" || !connectionId) {
      throw new WebAccessLiveError("INVALID_PARAMS", "connection id is required");
    }
    if (!this.allowed()) {
      throw new WebAccessLiveError(
        "CAPABILITY_UNAVAILABLE",
        "Live screen view is disabled",
      );
    }
    const normalized = normalizeWebAccessLiveSubscribeParams(rawParams);
    if (!normalized.ok) {
      throw new WebAccessLiveError("INVALID_PARAMS", normalized.error);
    }
    const streamId = this.newStreamId();
    const subscription: Subscription = {
      streamId,
      connectionId,
      params: normalized.value,
      seq: 0,
      dropped: 0,
      stopped: false,
      capturing: false,
      sending: false,
      pending: null,
      timer: null,
    };
    this.subscriptions.set(streamId, subscription);
    void this.tick(subscription);
    return { streamId, params: { ...subscription.params } };
  }

  unsubscribe(connectionId: string, streamId: unknown): boolean {
    if (typeof streamId !== "string" || !streamId) return false;
    const subscription = this.subscriptions.get(streamId);
    if (!subscription || subscription.connectionId !== connectionId) {
      return false;
    }
    this.stopSubscription(subscription);
    return true;
  }

  dropConnection(connectionId: string): void {
    for (const subscription of [...this.subscriptions.values()]) {
      if (subscription.connectionId === connectionId) {
        this.stopSubscription(subscription);
      }
    }
  }

  dropWhere(predicate: (connectionId: string) => boolean): void {
    for (const subscription of [...this.subscriptions.values()]) {
      if (predicate(subscription.connectionId)) {
        this.stopSubscription(subscription);
      }
    }
  }

  stopAll(): void {
    for (const subscription of [...this.subscriptions.values()]) {
      this.stopSubscription(subscription);
    }
  }

  subscriberCount(): number {
    return this.subscriptions.size;
  }

  broadcastAnnotation(
    annotation: Omit<WebAccessLiveAnnotationEvent, "type">,
  ): void {
    if (
      !Number.isFinite(annotation?.x) ||
      !Number.isFinite(annotation?.y) ||
      typeof annotation?.kind !== "string" ||
      !annotation.kind
    ) {
      return;
    }
    const event: WebAccessLiveAnnotationEvent = {
      type: "live.annotate",
      x: annotation.x,
      y: annotation.y,
      kind: annotation.kind,
      ...(typeof annotation.label === "string" && annotation.label
        ? { label: annotation.label }
        : {}),
    };
    const connections = new Set<string>();
    for (const subscription of this.subscriptions.values()) {
      connections.add(subscription.connectionId);
    }
    for (const connectionId of connections) {
      try {
        const result = this.options.sendEvent(connectionId, event);
        if (result && typeof result.then === "function") {
          result.catch(() => undefined);
        }
      } catch {
        // Annotation delivery must not break input execution.
      }
    }
  }

  private stopSubscription(subscription: Subscription): void {
    if (subscription.stopped) return;
    subscription.stopped = true;
    this.subscriptions.delete(subscription.streamId);
    if (subscription.timer !== null) {
      this.clearTimer(subscription.timer);
      subscription.timer = null;
    }
    subscription.pending = null;
    const remaining = [...this.subscriptions.values()].some(
      (entry) => entry.connectionId === subscription.connectionId,
    );
    try {
      this.options.cancelSend?.(
        subscription.connectionId,
        remaining ? subscription.streamId : undefined,
      );
    } catch {
      // Cancellation is best-effort.
    }
  }

  private scheduleNext(subscription: Subscription): void {
    if (subscription.stopped) return;
    const interval = Math.max(
      1,
      Math.round(1000 / subscription.params.fps),
    );
    subscription.timer = this.setTimer(() => {
      subscription.timer = null;
      void this.tick(subscription);
    }, interval);
  }

  private async tick(subscription: Subscription): Promise<void> {
    if (subscription.stopped) return;
    if (!this.allowed()) {
      this.stopSubscription(subscription);
      return;
    }
    subscription.capturing = true;
    try {
      const captured = await this.options.capture(subscription.params.display);
      if (subscription.stopped) return;
      if (
        !captured ||
        typeof captured.pngBase64 !== "string" ||
        !captured.pngBase64
      ) {
        throw new Error("capture returned no image data");
      }
      const encoded = await this.encodeWithinBudget(
        captured.pngBase64,
        subscription.params,
      );
      if (subscription.stopped) return;
      if (!encoded) {
        subscription.seq += 1;
        subscription.dropped += 1;
        return;
      }
      subscription.seq += 1;
      const event: WebAccessLiveFrameEvent = {
        type: WEB_ACCESS_LIVE_EVENT_FRAME,
        streamId: subscription.streamId,
        seq: subscription.seq,
        mime: "image/jpeg",
        width: encoded.width,
        height: encoded.height,
        data: encoded.data,
        ts: this.now(),
        dropped: subscription.dropped,
        originX:
          typeof captured.originX === "number" &&
          Number.isFinite(captured.originX)
            ? captured.originX
            : 0,
        originY:
          typeof captured.originY === "number" &&
          Number.isFinite(captured.originY)
            ? captured.originY
            : 0,
        sourceWidth:
          typeof captured.width === "number" &&
          captured.width > 0 &&
          Number.isFinite(captured.width)
            ? captured.width
            : encoded.width,
        sourceHeight:
          typeof captured.height === "number" &&
          captured.height > 0 &&
          Number.isFinite(captured.height)
            ? captured.height
            : encoded.height,
      };
      this.queueSend(subscription, event);
    } catch (error) {
      if (!subscription.stopped) {
        subscription.dropped += 1;
        this.options.log?.("warn", "Web access live capture failed", {
          streamId: subscription.streamId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      subscription.capturing = false;
      if (
        !subscription.stopped &&
        this.subscriptions.has(subscription.streamId)
      ) {
        this.scheduleNext(subscription);
      }
    }
  }

  private async encodeWithinBudget(
    pngBase64: string,
    params: WebAccessLiveSubscribeParams,
  ): Promise<LiveFrameEncoderResult | null> {
    let quality = params.quality;
    let maxWidth = params.maxWidth;
    for (let attempt = 0; attempt < MAX_ENCODE_ATTEMPTS; attempt += 1) {
      const encoded = await this.options.encodeJpeg(pngBase64, {
        maxWidth,
        quality,
      });
      if (!encoded || typeof encoded.data !== "string" || !encoded.data) {
        return null;
      }
      if (encoded.data.length <= this.maxFrameBase64Bytes) {
        return {
          data: encoded.data,
          width: Number.isFinite(encoded.width)
            ? encoded.width
            : params.maxWidth,
          height: Number.isFinite(encoded.height)
            ? encoded.height
            : params.maxWidth,
        };
      }
      if (quality > WEB_ACCESS_LIVE_MIN_QUALITY) {
        quality = Math.max(WEB_ACCESS_LIVE_MIN_QUALITY, quality - 15);
      } else if (maxWidth > WEB_ACCESS_LIVE_MIN_MAX_WIDTH) {
        maxWidth = Math.max(
          WEB_ACCESS_LIVE_MIN_MAX_WIDTH,
          Math.floor(maxWidth * 0.75),
        );
      } else {
        break;
      }
    }
    return null;
  }

  private queueSend(
    subscription: Subscription,
    event: WebAccessLiveFrameEvent,
  ): void {
    if (subscription.sending) {
      subscription.dropped += 1;
      subscription.pending = { ...event, dropped: subscription.dropped };
      return;
    }
    subscription.sending = true;
    void this.deliver(subscription, event);
  }

  private async deliver(
    subscription: Subscription,
    event: WebAccessLiveFrameEvent,
  ): Promise<void> {
    try {
      await this.options.sendEvent(subscription.connectionId, event);
    } catch (error) {
      this.options.log?.("warn", "Web access live frame delivery failed", {
        streamId: subscription.streamId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    subscription.sending = false;
    if (subscription.stopped) return;
    const next = subscription.pending;
    if (next) {
      subscription.pending = null;
      subscription.sending = true;
      void this.deliver(subscription, next);
    }
  }
}
