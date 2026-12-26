import { readFile, unlink } from "node:fs/promises";
import {
  COMPUTER_USE_EMERGENCY_STOP_SHORTCUT,
  normalizeComputerUseSettings,
  type ComputerUseBackendStatus,
  type ComputerUseSettings,
} from "@pi-desktop/shared";
import {
  CuaHelperError,
  createDefaultCuaHelper,
  type ComputerActionRequest,
  type CuaHelper,
} from "./helper-client";
import {
  computerActionAnnotation,
  type ComputerOverlay,
} from "./overlay";

export { CuaHelperError } from "./helper-client";
export type { ComputerActionRequest, CuaHelper } from "./helper-client";

const COMPUTER_ACTION_TIMEOUT_MS = 25_000;

export type ComputerUseLogLevel = "debug" | "info" | "warn" | "error";

export type ComputerUseManagerDependencies = {
  platform?: NodeJS.Platform;
  createHelper?: () => CuaHelper;
  registerShortcut?: (accelerator: string, handler: () => void) => boolean;
  unregisterShortcut?: (accelerator: string) => void;
  callHost?: (method: string, params: unknown) => Promise<unknown>;
  onSettingsDisabled?: (settings: ComputerUseSettings) => void;
  onSettingsApplied?: (settings: ComputerUseSettings) => void;
  overlay?: ComputerOverlay;
  onSystemMessages?: (
    messages: Array<{ sessionId: string; message: unknown }>,
  ) => void;
  log?: (level: ComputerUseLogLevel, message: string, data?: unknown) => void;
};

type JobMeta = {
  requestId?: string;
  sessionId?: string;
  toolCallId?: string;
};

type QueuedJob = {
  id: number;
  request: ComputerActionRequest;
  meta: JobMeta;
  controller: AbortController;
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

export type ComputerHostRequest = {
  requestId: string;
  sessionId?: string;
  toolCallId?: string;
  request: ComputerActionRequest;
};

export type ComputerHostResolvePayload =
  | { ok: true; result: unknown }
  | { ok: false; errorCode: string; error: string };

export class ComputerActionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ComputerActionError";
    this.code = code;
  }
}

function normalizeActionError(error: unknown): { code: string; message: string } {
  if (error instanceof CuaHelperError || error instanceof ComputerActionError) {
    return { code: error.code || "TOOL_FAILED", message: error.message || "computer action failed" };
  }
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    return {
      code: typeof code === "string" && code ? code : "TOOL_FAILED",
      message: typeof message === "string" && message ? message : "computer action failed",
    };
  }
  return { code: "TOOL_FAILED", message: String(error || "computer action failed") };
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ComputerActionError("TOOL_ABORTED", "computer action was aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ComputerActionError("TOOL_ABORTED", "computer action was aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => undefined);
      reject(new ComputerActionError("TOOL_ABORTED", "computer action was aborted"));
      return;
    }
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(new ComputerActionError("TOOL_ABORTED", "computer action was aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Serializes desktop actions, owns the Windows helper process, and enforces
 * the global emergency stop. Every action is refused unless explicitly
 * enabled in settings.
 */
export class ComputerUseManager {
  private settings: ComputerUseSettings = normalizeComputerUseSettings(undefined);
  private shortcutRegistered = false;
  private active: QueuedJob | null = null;
  private queue: QueuedJob[] = [];
  private helper: CuaHelper | null = null;
  private lastError: string | null = null;
  private nextJobId = 1;

  private readonly deps: ComputerUseManagerDependencies;

  constructor(deps: ComputerUseManagerDependencies = {}) {
    this.deps = deps;
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private log(level: ComputerUseLogLevel, message: string, data?: unknown): void {
    this.deps.log?.(level, message, data);
  }

  getSettings(): ComputerUseSettings {
    return { ...this.settings };
  }

  applySettings(settings: unknown): ComputerUseSettings {
    const next = normalizeComputerUseSettings(settings);
    const wasEnabled = this.settings.enabled;
    this.settings = next;
    if (!next.enabled && wasEnabled) {
      this.cancelAll("CAPABILITY_UNAVAILABLE", "Computer use is disabled in Settings");
    }
    if (!next.enabled || !next.overlay) {
      this.clearOverlay();
    }
    this.syncShortcut();
    this.notifySettingsApplied();
    return this.getSettings();
  }

  private clearOverlay(): void {
    try {
      this.deps.overlay?.clear();
    } catch {
      // Overlay feedback is best-effort.
    }
  }

  private notifySettingsApplied(): void {
    try {
      this.deps.onSettingsApplied?.(this.getSettings());
    } catch {
      // Consumers refresh their own state.
    }
  }

  private annotateAction(request: ComputerActionRequest): void {
    if (!this.settings.enabled || !this.settings.overlay) return;
    const annotation = computerActionAnnotation(request);
    if (!annotation) return;
    try {
      this.deps.overlay?.annotate(annotation);
    } catch {
      // Overlay feedback must never block desktop input.
    }
  }

  private syncShortcut(): void {
    const shouldRegister =
      this.settings.emergencyStopShortcut && this.platform === "win32";
    if (shouldRegister && !this.shortcutRegistered) {
      let registered = false;
      try {
        registered =
          this.deps.registerShortcut?.(
            COMPUTER_USE_EMERGENCY_STOP_SHORTCUT,
            () => void this.emergencyStop(),
          ) ?? false;
      } catch (error) {
        this.log("warn", "computer emergency-stop shortcut registration failed", String(error));
      }
      if (registered) {
        this.shortcutRegistered = true;
      } else {
        this.log("warn", "computer emergency-stop shortcut unavailable");
      }
    } else if (!shouldRegister && this.shortcutRegistered) {
      try {
        this.deps.unregisterShortcut?.(COMPUTER_USE_EMERGENCY_STOP_SHORTCUT);
      } catch {
        // Shortcut may already be gone.
      }
      this.shortcutRegistered = false;
    }
  }

  getStatus(): ComputerUseBackendStatus {
    const supported = this.platform === "win32";
    return {
      platform: this.platform,
      supported,
      backend: supported ? "windows-powershell" : "unsupported",
      helperRunning: this.helper?.isRunning() ?? false,
      error: this.lastError,
      emergencyStopRegistered: this.shortcutRegistered,
      emergencyStopShortcut: COMPUTER_USE_EMERGENCY_STOP_SHORTCUT,
    };
  }

  private ensureHelper(): CuaHelper {
    if (!this.helper) {
      try {
        this.helper = this.deps.createHelper
          ? this.deps.createHelper()
          : createDefaultCuaHelper((line) => {
              this.log("warn", "computer helper stderr", line);
            });
      } catch (error) {
        const normalized = normalizeActionError(error);
        this.lastError = normalized.message;
        throw new ComputerActionError(normalized.code, normalized.message);
      }
    }
    return this.helper;
  }

  private cancelJob(job: QueuedJob, code: string, message: string): void {
    if (job.settled) return;
    job.settled = true;
    job.controller.abort();
    job.reject(new ComputerActionError(code, message));
  }

  private cancelAll(code: string, message: string): void {
    const jobs: QueuedJob[] = [];
    if (this.active) jobs.push(this.active);
    jobs.push(...this.queue);
    this.active = null;
    this.queue = [];
    for (const job of jobs) {
      this.cancelJob(job, code, message);
    }
    if (this.helper) {
      this.helper.stop();
      this.helper = null;
    }
    this.clearOverlay();
  }

  execute(request: ComputerActionRequest, meta: JobMeta = {}): Promise<unknown> {
    if (!this.settings.enabled) {
      return Promise.reject(
        new ComputerActionError("CAPABILITY_UNAVAILABLE", "Computer use is disabled in Settings"),
      );
    }
    if (!request || typeof request !== "object" || typeof request.action !== "string") {
      return Promise.reject(
        new ComputerActionError("INVALID_ARGUMENT", "Computer request is invalid"),
      );
    }
    return new Promise((resolve, reject) => {
      const job: QueuedJob = {
        id: this.nextJobId++,
        request,
        meta,
        controller: new AbortController(),
        settled: false,
        resolve,
        reject,
      };
      this.queue.push(job);
      this.pump();
    });
  }

  private pump(): void {
    if (this.active || this.queue.length === 0) return;
    const job = this.queue.shift()!;
    this.active = job;
    void this.runJob(job);
  }

  private async runJob(job: QueuedJob): Promise<void> {
    try {
      const result = await this.perform(job);
      if (!job.settled) {
        job.settled = true;
        job.resolve(result);
      }
    } catch (error) {
      const normalized = normalizeActionError(error);
      if (!job.settled) {
        job.settled = true;
        job.reject(new ComputerActionError(normalized.code, normalized.message));
      }
      if (!["SCREEN_LOCKED", "INVALID_ARGUMENT", "TOOL_ABORTED", "CAPABILITY_UNAVAILABLE", "NOT_SUPPORTED"].includes(normalized.code)) {
        this.lastError = normalized.message;
      }
    } finally {
      if (this.active === job) {
        this.active = null;
        this.pump();
      }
    }
  }

  private async perform(job: QueuedJob): Promise<unknown> {
    const request = job.request;
    if (!this.settings.enabled) {
      throw new ComputerActionError("CAPABILITY_UNAVAILABLE", "Computer use is disabled in Settings");
    }
    if (this.platform !== "win32") {
      if (request.action === "list_windows") return { windows: [] };
      throw new ComputerActionError(
        "NOT_SUPPORTED",
        "Computer use is only supported on Windows",
      );
    }
    if (request.action === "wait") {
      const ms = Number(request.ms);
      if (!Number.isInteger(ms) || ms < 0 || ms > 10_000) {
        throw new ComputerActionError("INVALID_ARGUMENT", "wait ms must be between 0 and 10000");
      }
      await waitWithSignal(ms, job.controller.signal);
      return { ms };
    }
    const helper = this.ensureHelper();
    try {
      this.annotateAction(request);
      const result = await raceWithSignal(
        helper.request(request, COMPUTER_ACTION_TIMEOUT_MS),
        job.controller.signal,
      );
      this.lastError = null;
      return await this.normalizeHelperResult(request, result);
    } catch (error) {
      if (error instanceof CuaHelperError) {
        throw new ComputerActionError(error.code, error.message);
      }
      throw error;
    }
  }

  private async normalizeHelperResult(
    request: ComputerActionRequest,
    result: unknown,
  ): Promise<unknown> {
    if (request.action !== "screenshot") return result ?? {};
    const record =
      result && typeof result === "object"
        ? (result as Record<string, unknown>)
        : {};
    const tempPath = typeof record.tempPath === "string" ? record.tempPath : "";
    if (!tempPath) {
      throw new ComputerActionError(
        "TOOL_FAILED",
        "desktop helper returned no screenshot path",
      );
    }
    try {
      const bytes = await readFile(tempPath);
      const payload: Record<string, unknown> = {
        pngBase64: bytes.toString("base64"),
      };
      if (typeof record.displayCount === "number") {
        payload.displayCount = record.displayCount;
      }
      if (typeof record.width === "number") payload.width = record.width;
      if (typeof record.height === "number") payload.height = record.height;
      if (
        typeof record.originX === "number" &&
        Number.isFinite(record.originX)
      ) {
        payload.originX = record.originX;
      }
      if (
        typeof record.originY === "number" &&
        Number.isFinite(record.originY)
      ) {
        payload.originY = record.originY;
      }
      if (
        typeof record.display === "number" ||
        typeof record.display === "string"
      ) {
        payload.display = record.display;
      }
      return payload;
    } catch (error) {
      throw new ComputerActionError(
        "TOOL_FAILED",
        `could not read screenshot: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await unlink(tempPath).catch(() => undefined);
    }
  }

  /** Reuse the Computer screenshot path for the live screen view. */
  async captureScreenshot(display: unknown = "all"): Promise<{
    pngBase64: string;
    width?: number;
    height?: number;
    originX?: number;
    originY?: number;
  }> {
    const result = await this.execute(
      { action: "screenshot", display },
      {},
    );
    const record =
      result && typeof result === "object"
        ? (result as Record<string, unknown>)
        : {};
    if (typeof record.pngBase64 !== "string" || !record.pngBase64) {
      throw new ComputerActionError(
        "TOOL_FAILED",
        "desktop helper returned no screenshot data",
      );
    }
    return {
      pngBase64: record.pngBase64,
      ...(typeof record.width === "number" ? { width: record.width } : {}),
      ...(typeof record.height === "number" ? { height: record.height } : {}),
      ...(typeof record.originX === "number"
        ? { originX: record.originX }
        : {}),
      ...(typeof record.originY === "number"
        ? { originY: record.originY }
        : {}),
    };
  }

  abortHostRequest(query: {
    requestId?: string;
    sessionId?: string;
    toolCallId?: string;
  }): boolean {
    const matches = (job: QueuedJob): boolean => {
      if (query.requestId && job.meta.requestId === query.requestId) return true;
      if (
        query.sessionId &&
        query.toolCallId &&
        job.meta.sessionId === query.sessionId &&
        job.meta.toolCallId === query.toolCallId
      ) {
        return true;
      }
      return false;
    };
    let found = false;
    const remaining: QueuedJob[] = [];
    for (const job of this.queue) {
      if (matches(job)) {
        found = true;
        this.cancelJob(job, "TOOL_ABORTED", "computer action was aborted");
      } else {
        remaining.push(job);
      }
    }
    this.queue = remaining;
    if (this.active && matches(this.active)) {
      found = true;
      const active = this.active;
      this.active = null;
      this.cancelJob(active, "TOOL_ABORTED", "computer action was aborted");
      if (this.helper) {
        this.helper.stop();
        this.helper = null;
      }
    }
    return found;
  }

  async handleHostRequest(
    query: ComputerHostRequest,
    resolve: (payload: ComputerHostResolvePayload) => Promise<void>,
  ): Promise<void> {
    const meta: JobMeta = {
      requestId: query.requestId,
      sessionId: query.sessionId,
      toolCallId: query.toolCallId,
    };
    try {
      const result = await this.execute(query.request, meta);
      this.log("info", "computer action completed", {
        action: query.request?.action,
      });
      await resolve({ ok: true, result: result ?? null });
    } catch (error) {
      const normalized = normalizeActionError(error);
      this.log("info", "computer action failed", {
        action: query.request?.action,
        code: normalized.code,
      });
      await resolve({
        ok: false,
        errorCode: normalized.code,
        error: normalized.message,
      });
    }
  }

  /**
   * Hard stop: cancels active and queued actions immediately, terminates the
   * helper, disables computer use locally and in persisted settings, then
   * appends the emergency-stop system notice to affected sessions.
   */
  async emergencyStop(): Promise<void> {
    const sessionIds = new Set<string>();
    const jobs = [...(this.active ? [this.active] : []), ...this.queue];
    for (const job of jobs) {
      if (job.meta.sessionId) sessionIds.add(job.meta.sessionId);
    }
    this.cancelAll("TOOL_ABORTED", "computer use was emergency stopped");
    this.settings = { ...this.settings, enabled: false };
    const disabled = this.getSettings();
    this.clearOverlay();
    try {
      this.deps.onSettingsDisabled?.(disabled);
    } catch {
      // Renderer state refresh is best-effort.
    }
    this.notifySettingsApplied();
    this.log("info", "computer emergency stop", {
      cancelled: jobs.length,
      sessions: sessionIds.size,
    });
    if (this.deps.callHost) {
      try {
        const result = await this.deps.callHost("computer.emergencyStop", {
          sessionIds: [...sessionIds],
        });
        const messages =
          result && typeof result === "object"
            ? (result as { messages?: unknown }).messages
            : undefined;
        if (Array.isArray(messages)) {
          this.deps.onSystemMessages?.(
            messages.filter(
              (item): item is { sessionId: string; message: unknown } =>
                Boolean(item) &&
                typeof item === "object" &&
                typeof (item as { sessionId?: unknown }).sessionId === "string",
            ),
          );
        }
      } catch (error) {
        this.log("warn", "computer emergency stop persistence failed", String(error));
      }
    }
  }

  dispose(): void {
    this.cancelAll("TOOL_ABORTED", "computer use was disposed");
    try {
      this.deps.overlay?.dispose?.();
    } catch {
      // Overlay teardown is best-effort.
    }
    if (this.shortcutRegistered) {
      try {
        this.deps.unregisterShortcut?.(COMPUTER_USE_EMERGENCY_STOP_SHORTCUT);
      } catch {
        // Ignore shutdown shortcut cleanup failures.
      }
      this.shortcutRegistered = false;
    }
  }
}
