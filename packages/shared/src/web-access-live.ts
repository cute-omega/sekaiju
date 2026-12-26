/**
 * Live screen view contracts shared by the Electron host and the web client
 * (Stage 9b).
 *
 * Frames travel as relay/transport event frames scoped to the authenticated
 * connection that called `live.subscribe`; the stream is off unless computer
 * use and `computerUse.liveView` are both enabled.
 */

export const WEB_ACCESS_LIVE_EVENT_FRAME = "live.frame";
export const WEB_ACCESS_LIVE_EVENT_ANNOTATE = "live.annotate";

export const WEB_ACCESS_LIVE_DEFAULT_FPS = 2;
export const WEB_ACCESS_LIVE_MAX_FPS = 5;
export const WEB_ACCESS_LIVE_DEFAULT_MAX_WIDTH = 960;
export const WEB_ACCESS_LIVE_MAX_WIDTH = 1280;
export const WEB_ACCESS_LIVE_MIN_MAX_WIDTH = 160;
export const WEB_ACCESS_LIVE_DEFAULT_QUALITY = 50;
export const WEB_ACCESS_LIVE_MIN_QUALITY = 30;
export const WEB_ACCESS_LIVE_MAX_QUALITY = 80;
export const WEB_ACCESS_LIVE_MAX_FRAME_BASE64_BYTES = 200 * 1024;
export const WEB_ACCESS_LIVE_DEFAULT_WAIT_MS = 250;
export const WEB_ACCESS_LIVE_MAX_WAIT_MS = 1_000;

export type WebAccessLiveDisplay = "all" | number;

export type WebAccessLiveSubscribeParams = {
  display: WebAccessLiveDisplay;
  fps: number;
  quality: number;
  maxWidth: number;
};

export type WebAccessLiveFrameEvent = {
  type: typeof WEB_ACCESS_LIVE_EVENT_FRAME;
  streamId: string;
  seq: number;
  mime: "image/jpeg";
  width: number;
  height: number;
  data: string;
  ts: number;
  /** Frames dropped so far for this subscription (latest-only delivery). */
  dropped: number;
  /** Virtual-desktop origin of the captured frame, used for annotation mapping. */
  originX: number;
  originY: number;
  /** Unscaled capture dimensions used to map virtual-desktop annotations. */
  sourceWidth?: number;
  sourceHeight?: number;
};

export type WebAccessLiveAnnotationEvent = {
  type: typeof WEB_ACCESS_LIVE_EVENT_ANNOTATE;
  x: number;
  y: number;
  kind: string;
  label?: string;
};

export type WebAccessLiveEvent =
  | WebAccessLiveFrameEvent
  | WebAccessLiveAnnotationEvent;

export type NormalizeLiveSubscribeResult =
  | { ok: true; value: WebAccessLiveSubscribeParams }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const bounded = Math.min(max, Math.max(min, value));
  return integer ? Math.floor(bounded) : bounded;
}

/** Clamp live-view request parameters to the documented bounds. */
export function normalizeWebAccessLiveSubscribeParams(
  value: unknown,
): NormalizeLiveSubscribeResult {
  if (value === undefined || value === null) {
    return {
      ok: true,
      value: {
        display: "all",
        fps: WEB_ACCESS_LIVE_DEFAULT_FPS,
        quality: WEB_ACCESS_LIVE_DEFAULT_QUALITY,
        maxWidth: WEB_ACCESS_LIVE_DEFAULT_MAX_WIDTH,
      },
    };
  }
  if (!isRecord(value)) {
    return { ok: false, error: "live.subscribe parameters must be an object" };
  }
  let display: WebAccessLiveDisplay = "all";
  if (value.display !== undefined && value.display !== null) {
    if (value.display === "all") {
      display = "all";
    } else if (
      typeof value.display === "number" &&
      Number.isInteger(value.display) &&
      value.display >= 0
    ) {
      display = value.display;
    } else {
      return {
        ok: false,
        error: 'display must be "all" or a non-negative monitor index',
      };
    }
  }
  for (const field of ["fps", "quality", "maxWidth"] as const) {
    if (
      value[field] !== undefined &&
      value[field] !== null &&
      (typeof value[field] !== "number" || !Number.isFinite(value[field]))
    ) {
      return { ok: false, error: `${field} must be a finite number` };
    }
  }
  return {
    ok: true,
    value: {
      display,
      fps: clampNumber(
        value.fps,
        WEB_ACCESS_LIVE_DEFAULT_FPS,
        1,
        WEB_ACCESS_LIVE_MAX_FPS,
      ),
      quality: clampNumber(
        value.quality,
        WEB_ACCESS_LIVE_DEFAULT_QUALITY,
        WEB_ACCESS_LIVE_MIN_QUALITY,
        WEB_ACCESS_LIVE_MAX_QUALITY,
        true,
      ),
      maxWidth: clampNumber(
        value.maxWidth,
        WEB_ACCESS_LIVE_DEFAULT_MAX_WIDTH,
        WEB_ACCESS_LIVE_MIN_MAX_WIDTH,
        WEB_ACCESS_LIVE_MAX_WIDTH,
        true,
      ),
    },
  };
}

export function isLiveFrameEvent(
  event: WebAccessLiveEvent,
): event is WebAccessLiveFrameEvent {
  return event.type === WEB_ACCESS_LIVE_EVENT_FRAME;
}

export function isLiveAnnotationEvent(
  event: WebAccessLiveEvent,
): event is WebAccessLiveAnnotationEvent {
  return event.type === WEB_ACCESS_LIVE_EVENT_ANNOTATE;
}

/** Convert a wire event frame's payload into a flat live event. */
export function liveEventFromRelayEventFrame(
  frame: Record<string, unknown>,
): WebAccessLiveEvent | null {
  const rawType = frame.event;
  if (
    rawType !== WEB_ACCESS_LIVE_EVENT_FRAME &&
    rawType !== WEB_ACCESS_LIVE_EVENT_ANNOTATE
  ) {
    return null;
  }
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frame)) {
    if (key === "v" || key === "id" || key === "type" || key === "event") {
      continue;
    }
    payload[key] = value;
  }
  return { ...payload, type: rawType } as WebAccessLiveEvent;
}

/** Wrap a live event as the relay/transport event frame carried on the wire. */
export function liveEventToRelayEventFrame(
  event: WebAccessLiveEvent,
): Record<string, unknown> {
  const { type, ...payload } = event;
  return {
    v: 1,
    id: 0,
    type: "event",
    event: type,
    ...payload,
  };
}
