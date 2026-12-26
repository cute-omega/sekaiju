import { IPC } from "@pi-desktop/shared";

export type OverlayRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type OverlayAnnotation = {
  x: number;
  y: number;
  kind: string;
  label?: string;
  ttlMs?: number;
};

export type OverlayIpcPayload = {
  x: number;
  y: number;
  kind: string;
  label?: string;
  ttlMs: number;
};

export type OverlayWindowLike = {
  isDestroyed(): boolean;
  setBounds?(bounds: OverlayRect): void;
  showInactive(): void;
  hide(): void;
  destroy?(): void;
  webContents: {
    send(channel: string, payload: unknown): void;
  };
};

export type OverlayTimerHandle = ReturnType<typeof setTimeout>;

export type ComputerOverlayOptions = {
  createWindow: (bounds: OverlayRect) => OverlayWindowLike | null;
  getDisplays: () => readonly OverlayRect[];
  now?: () => number;
  setTimer?: (handler: () => void, ms: number) => OverlayTimerHandle;
  clearTimer?: (handle: OverlayTimerHandle) => void;
  channel?: string;
  ttlMs?: number;
  onAnnotation?: (annotation: {
    x: number;
    y: number;
    kind: string;
    label?: string;
  }) => void;
};

export const DEFAULT_COMPUTER_OVERLAY_TTL_MS = 800;
export const MAX_COMPUTER_OVERLAY_LABEL_LENGTH = 80;

export type ComputerOverlay = {
  annotate(input: OverlayAnnotation): boolean;
  clear(): void;
  dispose?(): void;
};

/** Union of every display's bounds in virtual-desktop coordinates. */
export function computeVirtualDesktopBounds(
  displays: readonly OverlayRect[],
): OverlayRect | null {
  const valid = displays.filter(
    (display) =>
      Number.isFinite(display.x) &&
      Number.isFinite(display.y) &&
      Number.isFinite(display.width) &&
      Number.isFinite(display.height) &&
      display.width > 0 &&
      display.height > 0,
  );
  if (valid.length === 0) return null;
  const left = Math.min(...valid.map((display) => display.x));
  const top = Math.min(...valid.map((display) => display.y));
  const right = Math.max(...valid.map((display) => display.x + display.width));
  const bottom = Math.max(...valid.map((display) => display.y + display.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Convert virtual-desktop coordinates into overlay-window local points. */
export function toOverlayPoint(
  x: number,
  y: number,
  bounds: OverlayRect,
): { x: number; y: number } {
  return { x: x - bounds.x, y: y - bounds.y };
}

export function normalizeOverlayAnnotation(
  input: OverlayAnnotation,
  defaultTtlMs = DEFAULT_COMPUTER_OVERLAY_TTL_MS,
): OverlayIpcPayload | null {
  if (!input || typeof input !== "object") return null;
  const x = input.x;
  const y = input.y;
  if (typeof x !== "number" || !Number.isFinite(x)) return null;
  if (typeof y !== "number" || !Number.isFinite(y)) return null;
  const kind =
    typeof input.kind === "string" && input.kind.trim()
      ? input.kind.trim().slice(0, 32)
      : "";
  if (!kind) return null;
  const rawLabel =
    typeof input.label === "string" ? input.label.trim() : "";
  const label = rawLabel
    ? rawLabel.slice(0, MAX_COMPUTER_OVERLAY_LABEL_LENGTH)
    : undefined;
  const requestedTtl =
    typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs)
      ? input.ttlMs
      : defaultTtlMs;
  const ttlMs = Math.max(50, Math.min(10_000, Math.round(requestedTtl)));
  return {
    x,
    y,
    kind,
    ...(label ? { label } : {}),
    ttlMs,
  };
}

/**
 * Testable state machine for the transparent click-through CUA overlay.
 * The main process converts virtual-desktop coordinates to overlay-local
 * points, sends one annotation payload over IPC, shows the topmost window,
 * and hides it again after the annotation TTL or an explicit clear.
 */
export class ComputerOverlayController implements ComputerOverlay {
  private readonly options: ComputerOverlayOptions;
  private readonly channel: string;
  private readonly now: () => number;
  private readonly setTimer: (
    handler: () => void,
    ms: number,
  ) => OverlayTimerHandle;
  private readonly clearTimer: (handle: OverlayTimerHandle) => void;
  private readonly defaultTtlMs: number;
  private window: OverlayWindowLike | null = null;
  private lastBounds: OverlayRect | null = null;
  private hideHandle: OverlayTimerHandle | null = null;
  private visible = false;
  private disposed = false;
  private current: OverlayIpcPayload | null = null;

  constructor(options: ComputerOverlayOptions) {
    this.options = options;
    this.channel = options.channel ?? IPC.event.computerOverlay;
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((handler, ms) => {
        const handle = setTimeout(handler, ms);
        handle.unref?.();
        return handle;
      });
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.defaultTtlMs =
      options.ttlMs ?? DEFAULT_COMPUTER_OVERLAY_TTL_MS;
  }

  isVisible(): boolean {
    return this.visible;
  }

  getCurrent(): OverlayIpcPayload | null {
    return this.current ? { ...this.current } : null;
  }

  annotate(input: OverlayAnnotation): boolean {
    if (this.disposed) return false;
    const annotation = normalizeOverlayAnnotation(input, this.defaultTtlMs);
    if (!annotation) return false;
    const bounds = computeVirtualDesktopBounds(this.options.getDisplays());
    if (!bounds) return false;
    const window = this.ensureWindow(bounds);
    if (!window) return false;
    const local = toOverlayPoint(annotation.x, annotation.y, bounds);
    const payload: OverlayIpcPayload = {
      x: local.x,
      y: local.y,
      kind: annotation.kind,
      ...(annotation.label ? { label: annotation.label } : {}),
      ttlMs: annotation.ttlMs,
    };
    this.current = payload;
    try {
      if (!this.visible) {
        window.showInactive();
        this.visible = true;
      }
      window.webContents.send(this.channel, payload);
    } catch {
      this.resetWindow();
      return false;
    }
    this.scheduleHide(annotation.ttlMs);
    try {
      this.options.onAnnotation?.({
        x: annotation.x,
        y: annotation.y,
        kind: annotation.kind,
        ...(annotation.label ? { label: annotation.label } : {}),
      });
    } catch {
      // Live-view listeners must never break input feedback.
    }
    return true;
  }

  clear(): void {
    this.cancelHide();
    this.current = null;
    const window = this.window;
    if (window && !window.isDestroyed()) {
      try {
        window.webContents.send(this.channel, null);
      } catch {
        // Window is going away.
      }
      try {
        window.hide();
      } catch {
        // Window is going away.
      }
    }
    this.visible = false;
  }

  dispose(): void {
    this.clear();
    this.disposed = true;
    const window = this.window;
    this.window = null;
    this.lastBounds = null;
    if (window && !window.isDestroyed()) {
      try {
        window.destroy?.();
      } catch {
        // Already closed.
      }
    }
  }

  private ensureWindow(bounds: OverlayRect): OverlayWindowLike | null {
    if (this.window && !this.window.isDestroyed()) {
      if (
        !this.lastBounds ||
        this.lastBounds.x !== bounds.x ||
        this.lastBounds.y !== bounds.y ||
        this.lastBounds.width !== bounds.width ||
        this.lastBounds.height !== bounds.height
      ) {
        try {
          this.window.setBounds?.(bounds);
        } catch {
          // Keep the existing bounds; coordinates still use current bounds.
        }
        this.lastBounds = bounds;
      }
      return this.window;
    }
    this.window = this.options.createWindow(bounds);
    this.lastBounds = bounds;
    return this.window;
  }

  private resetWindow(): void {
    this.cancelHide();
    this.window = null;
    this.lastBounds = null;
    this.visible = false;
    this.current = null;
  }

  private scheduleHide(ttlMs: number): void {
    this.cancelHide();
    this.hideHandle = this.setTimer(() => {
      this.hideHandle = null;
      if (!this.disposed) this.clear();
    }, Math.max(0, ttlMs));
  }

  private cancelHide(): void {
    if (this.hideHandle !== null) {
      try {
        this.clearTimer(this.hideHandle);
      } catch {
        // Timer already gone.
      }
      this.hideHandle = null;
    }
  }
}

/** Build the annotation sent before desktop input actions. */
export function computerActionAnnotation(
  request: Record<string, unknown>,
): OverlayAnnotation | null {
  const action = request.action;
  if (typeof action !== "string") return null;
  if (action === "click" || action === "move" || action === "scroll") {
    const x = request.x;
    const y = request.y;
    if (
      typeof x !== "number" ||
      !Number.isFinite(x) ||
      typeof y !== "number" ||
      !Number.isFinite(y)
    ) {
      return null;
    }
    if (action === "click") {
      const button =
        typeof request.button === "string" && request.button
          ? request.button
          : "left";
      const count =
        typeof request.count === "number" &&
        Number.isInteger(request.count) &&
        request.count > 1
          ? ` ×${request.count}`
          : "";
      return { x, y, kind: action, label: `${button}${count}` };
    }
    if (action === "scroll") {
      const deltaY =
        typeof request.deltaY === "number" && Number.isFinite(request.deltaY)
          ? request.deltaY
          : 0;
      return {
        x,
        y,
        kind: action,
        label: `${deltaY > 0 ? "+" : ""}${deltaY}`,
      };
    }
    return { x, y, kind: action };
  }
  if (action === "drag") {
    const fromX = request.fromX;
    const fromY = request.fromY;
    if (
      typeof fromX !== "number" ||
      !Number.isFinite(fromX) ||
      typeof fromY !== "number" ||
      !Number.isFinite(fromY)
    ) {
      return null;
    }
    return { x: fromX, y: fromY, kind: action };
  }
  return null;
}
