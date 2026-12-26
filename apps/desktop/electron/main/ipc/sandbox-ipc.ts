import { IPC, type SandboxBrowserAction } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { SandboxBrowserManager } from "../sandbox-browser";
import type { IpcRegistrar } from "./types";

export type SandboxIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  sandboxBrowser: SandboxBrowserManager;
  logger?: Pick<Logger, "app">;
};

function requireHost(getHost: () => HostProcess | null): HostProcess {
  const host = getHost();
  if (!host) {
    throw Object.assign(new Error("host unavailable"), {
      errorCode: "HOST_UNAVAILABLE",
    });
  }
  return host;
}

function requiredString(input: unknown, key: string): string {
  const value =
    input && typeof input === "object" && typeof (input as Record<string, unknown>)[key] === "string"
      ? ((input as Record<string, unknown>)[key] as string).trim()
      : "";
  if (!value) {
    throw Object.assign(new Error(`${key} required`), { errorCode: "INVALID_ARGUMENT" });
  }
  return value;
}

/** Renderer IPC for sandbox CRUD, session opening, and the shared browser shell. */
export function registerSandboxIpc({
  registrar,
  getHost,
  sandboxBrowser,
  logger,
}: SandboxIpcDependencies): void {
  registrar.handle(IPC.invoke.sandboxList, async () =>
    requireHost(getHost).call("sandbox.list", {}),
  );
  registrar.handle(IPC.invoke.sandboxCreate, async (input: unknown) => {
    const name =
      input && typeof input === "object" && typeof (input as { name?: unknown }).name === "string"
        ? (input as { name: string }).name
        : undefined;
    return requireHost(getHost).call("sandbox.create", { ...(name !== undefined ? { name } : {}) });
  });
  registrar.handle(IPC.invoke.sandboxRename, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    const name = requiredString(input, "name");
    return requireHost(getHost).call("sandbox.rename", { sandboxId, name });
  });
  registrar.handle(IPC.invoke.sandboxReset, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    const confirmed =
      Boolean(input && typeof input === "object" && (input as { confirmed?: unknown }).confirmed === true);
    return requireHost(getHost).call("sandbox.reset", { sandboxId, confirmed });
  });
  registrar.handle(IPC.invoke.sandboxArchive, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    const result = await requireHost(getHost).call("sandbox.archive", { sandboxId });
    sandboxBrowser.closeSandbox(sandboxId);
    logger?.app("runtime", "info", "sandbox archived", { data: { sandboxId } });
    return result;
  });
  registrar.handle(IPC.invoke.sandboxOpenSession, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const payload: Record<string, unknown> = { sandboxId };
    for (const key of ["title", "providerId", "modelId", "mode", "thinkingLevel", "permissionMode"]) {
      if (typeof source[key] === "string" && source[key]) payload[key] = source[key];
    }
    return requireHost(getHost).call("sandbox.openSession", payload);
  });
  registrar.handle(IPC.invoke.sandboxBrowserOpen, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    const name =
      input && typeof input === "object" && typeof (input as { name?: unknown }).name === "string"
        ? (input as { name: string }).name
        : undefined;
    const state = await sandboxBrowser.open(sandboxId, name);
    return { state };
  });
  registrar.handle(IPC.invoke.sandboxBrowserClose, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    sandboxBrowser.closeSandbox(sandboxId);
    return { ok: true };
  });
  registrar.handle(IPC.invoke.sandboxBrowserGetState, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    return { state: sandboxBrowser.getState(sandboxId) };
  });
  registrar.handle(IPC.invoke.sandboxBrowserNavigate, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    const url = requiredString(input, "url");
    const name =
      input && typeof input === "object" && typeof (input as { name?: unknown }).name === "string"
        ? (input as { name: string }).name
        : undefined;
    const state = await sandboxBrowser.navigate(sandboxId, url, name);
    return { state };
  });
  registrar.handle(IPC.invoke.sandboxBrowserAction, async (input: unknown) => {
    const sandboxId = requiredString(input, "sandboxId");
    const actionRaw = requiredString(input, "action");
    if (actionRaw !== "back" && actionRaw !== "forward" && actionRaw !== "reload") {
      throw Object.assign(new Error("action must be back, forward, or reload"), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    return {
      state: sandboxBrowser.action(sandboxId, actionRaw as SandboxBrowserAction),
    };
  });
}
