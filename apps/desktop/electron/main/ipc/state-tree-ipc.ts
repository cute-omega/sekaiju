import type { IpcMainInvokeEvent } from "electron";
import { ErrorCodes, IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { StateTreeWindowManager } from "../state-tree-window";
import { normalizeStateTreeSessionId } from "../../shared/state-tree-window-policy";
import type { IpcRegistrar } from "./types";

export type StateTreeIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  stateTreeWindows: StateTreeWindowManager;
};

function permissionDenied(message: string): Error {
  return Object.assign(new Error(message), {
    errorCode: "PERMISSION_DENIED",
  });
}

function invalidArgument(message: string): Error {
  return Object.assign(new Error(message), {
    errorCode: ErrorCodes.INVALID_ARGUMENT,
  });
}

function requireStateTreeSession(
  event: IpcMainInvokeEvent,
  windows: StateTreeWindowManager,
  requested: unknown,
): string {
  const bound = windows.sessionForSender(event.sender.id);
  if (!bound) throw permissionDenied("renderer is not a state tree window");
  if (requested !== undefined && requested !== null) {
    const normalized = normalizeStateTreeSessionId(requested);
    if (!normalized) throw invalidArgument("sessionId is invalid");
    if (normalized !== bound) {
      throw permissionDenied("state tree window cannot read another session");
    }
  }
  return bound;
}

function isNotFound(error: unknown): boolean {
  const record = error as {
    code?: unknown;
    data?: { errorCode?: unknown };
    message?: unknown;
  };
  return (
    record?.code === "NOT_FOUND" ||
    record?.data?.errorCode === "NOT_FOUND" ||
    (typeof record?.message === "string" && /session not found/i.test(record.message))
  );
}

/** Narrow renderer bridge for the separate 归元千树 window. */
export function registerStateTreeIpc({
  registrar,
  getHost,
  stateTreeWindows,
}: StateTreeIpcDependencies): void {
  const { handleWithEvent } = registrar;

  handleWithEvent(IPC.invoke.stateTreeOpen, async (event, input: unknown = {}) => {
    registrar.assertMainWindowSender(event);
    const sessionId = normalizeStateTreeSessionId(
      (input as { sessionId?: unknown })?.sessionId,
    );
    if (!sessionId) throw invalidArgument("sessionId is required");
    return stateTreeWindows.open(sessionId);
  });

  handleWithEvent(IPC.invoke.stateTreeGetLanguage, async (event) => {
    requireStateTreeSession(event, stateTreeWindows, undefined);
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const settings = await host.call<{ language?: unknown }>("settings.get");
    return {
      language:
        typeof settings?.language === "string" ? settings.language : "auto",
    };
  });

  handleWithEvent(IPC.invoke.sessionStatesList, async (event, input: unknown = {}) => {
    const sessionId = requireStateTreeSession(
      event,
      stateTreeWindows,
      (input as { sessionId?: unknown })?.sessionId,
    );
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    try {
      return await host.call("session.states.list", { sessionId });
    } catch (error) {
      if (isNotFound(error)) stateTreeWindows.closeSession(sessionId);
      throw error;
    }
  });

  handleWithEvent(
    IPC.invoke.sessionStatesPreview,
    async (event, input: unknown = {}) => {
      const record = input as { sessionId?: unknown; stateId?: unknown };
      const sessionId = requireStateTreeSession(
        event,
        stateTreeWindows,
        record?.sessionId,
      );
      const stateId = normalizeStateTreeSessionId(record?.stateId);
      if (!stateId) throw invalidArgument("stateId is required");
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      return host.call("session.states.preview", { sessionId, stateId });
    },
  );

  handleWithEvent(
    IPC.invoke.sessionStatesSwitch,
    async (event, input: unknown = {}) => {
      const record = input as {
        sessionId?: unknown;
        stateId?: unknown;
        expectedCurrentStateId?: unknown;
        confirmResourceRestore?: unknown;
      };
      const sessionId = requireStateTreeSession(
        event,
        stateTreeWindows,
        record?.sessionId,
      );
      const stateId = normalizeStateTreeSessionId(record?.stateId);
      if (!stateId) throw invalidArgument("stateId is required");
      const expectedCurrentStateId = normalizeStateTreeSessionId(
        record?.expectedCurrentStateId,
      );
      if (!expectedCurrentStateId) {
        throw invalidArgument("expectedCurrentStateId is required");
      }
      const confirmResourceRestore = record?.confirmResourceRestore === true;
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      try {
        return await host.call("session.states.switch", {
          sessionId,
          stateId,
          expectedCurrentStateId,
          confirmResourceRestore,
        });
      } catch (error) {
        if (isNotFound(error)) stateTreeWindows.closeSession(sessionId);
        throw error;
      }
    },
  );

  handleWithEvent(
    IPC.invoke.sessionStatesFork,
    async (event, input: unknown = {}) => {
      const record = input as {
        sessionId?: unknown;
        stateId?: unknown;
        confirmResourceRestore?: unknown;
      };
      const sessionId = requireStateTreeSession(
        event,
        stateTreeWindows,
        record?.sessionId,
      );
      const stateId = normalizeStateTreeSessionId(record?.stateId);
      if (!stateId) throw invalidArgument("stateId is required");
      const confirmResourceRestore = record?.confirmResourceRestore === true;
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      try {
        return await host.call("session.states.fork", {
          sessionId,
          stateId,
          confirmResourceRestore,
        });
      } catch (error) {
        if (isNotFound(error)) stateTreeWindows.closeSession(sessionId);
        throw error;
      }
    },
  );
}
