import { describe, expect, it } from "vitest";
import {
  WEB_ACCESS_LIVE_DEFAULT_FPS,
  WEB_ACCESS_LIVE_DEFAULT_MAX_WIDTH,
  WEB_ACCESS_LIVE_DEFAULT_QUALITY,
  WEB_ACCESS_LIVE_MAX_FRAME_BASE64_BYTES,
  WEB_ACCESS_LIVE_MAX_FPS,
  WEB_ACCESS_LIVE_MAX_QUALITY,
  WEB_ACCESS_LIVE_MAX_WIDTH,
  WEB_ACCESS_LIVE_MIN_QUALITY,
  liveEventFromRelayEventFrame,
  liveEventToRelayEventFrame,
  normalizeWebAccessLiveSubscribeParams,
} from "./web-access-live.js";

describe("web access live view contract", () => {
  it("uses documented defaults and clamps subscription parameters", () => {
    expect(WEB_ACCESS_LIVE_DEFAULT_FPS).toBe(2);
    expect(WEB_ACCESS_LIVE_MAX_FPS).toBe(5);
    expect(WEB_ACCESS_LIVE_DEFAULT_MAX_WIDTH).toBe(960);
    expect(WEB_ACCESS_LIVE_MAX_WIDTH).toBe(1280);
    expect(WEB_ACCESS_LIVE_DEFAULT_QUALITY).toBe(50);
    expect(WEB_ACCESS_LIVE_MIN_QUALITY).toBe(30);
    expect(WEB_ACCESS_LIVE_MAX_QUALITY).toBe(80);
    expect(WEB_ACCESS_LIVE_MAX_FRAME_BASE64_BYTES).toBe(200 * 1024);

    expect(normalizeWebAccessLiveSubscribeParams(undefined)).toEqual({
      ok: true,
      value: { display: "all", fps: 2, quality: 50, maxWidth: 960 },
    });
    expect(
      normalizeWebAccessLiveSubscribeParams({
        display: 1,
        fps: 99,
        quality: 1,
        maxWidth: 4000,
      }),
    ).toEqual({
      ok: true,
      value: { display: 1, fps: 5, quality: 30, maxWidth: 1280 },
    });
    expect(
      normalizeWebAccessLiveSubscribeParams({ fps: 0, quality: 200 }),
    ).toEqual({
      ok: true,
      value: { display: "all", fps: 1, quality: 80, maxWidth: 960 },
    });
    expect(
      normalizeWebAccessLiveSubscribeParams({ display: -1 }).ok,
    ).toBe(false);
    expect(normalizeWebAccessLiveSubscribeParams({ fps: "2" }).ok).toBe(false);
    expect(normalizeWebAccessLiveSubscribeParams([]).ok).toBe(false);
  });

  it("flattens live events to and from transport event frames", () => {
    const frame = {
      type: "live.annotate" as const,
      x: -12,
      y: 44,
      kind: "click",
      label: "left",
    };
    const wire = liveEventToRelayEventFrame(frame);
    expect(wire).toEqual({
      v: 1,
      id: 0,
      type: "event",
      event: "live.annotate",
      x: -12,
      y: 44,
      kind: "click",
      label: "left",
    });
    expect(liveEventFromRelayEventFrame(wire)).toEqual(frame);
  });
});
