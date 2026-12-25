import type {
  SessionStateConflict,
  SessionStateForkResult,
  SessionStateList,
  SessionStateNode,
  SessionStateSwitchGuard,
  SessionStateSwitchResult,
} from "@pi-desktop/shared";

export type StateSwitchErrorDetails = {
  errorCode?: string;
  conflict?: SessionStateConflict;
};

export type StateSwitchFailure = Error & {
  code?: string;
  details?: StateSwitchErrorDetails;
};

export type StateSwitchOutcome =
  | { kind: "switched"; result: SessionStateSwitchResult }
  | { kind: "blocked"; messageKey: string }
  | { kind: "incomplete" }
  | { kind: "current" }
  | { kind: "conflict"; conflict: SessionStateConflict }
  | { kind: "cursor-changed"; message: string }
  | { kind: "failed"; message: string }
  | { kind: "duplicate" };

export type StateSwitchRunner = {
  isSwitching: () => boolean;
  attempt: (stateId: string, confirm?: boolean) => Promise<StateSwitchOutcome>;
};

/** I18n key for the guard that disables switching, or null when allowed. */
export function stateSwitchGuardMessageKey(
  guard: SessionStateSwitchGuard | undefined | null,
): string | null {
  if (!guard || guard.canSwitch) return null;
  if (guard.readOnlyReason === "running" || guard.running) {
    return "stateTree.guardRunning";
  }
  if (guard.readOnlyReason === "remote" || guard.remote) {
    return "stateTree.guardRemote";
  }
  return "stateTree.guardReadOnly";
}

export function isStateSwitchable(
  node: Pick<SessionStateNode, "id" | "captureStatus">,
  currentStateId: string | null,
  guard: SessionStateSwitchGuard | undefined,
  switching: boolean,
): boolean {
  return (
    !switching &&
    stateSwitchGuardMessageKey(guard) === null &&
    node.captureStatus === "complete" &&
    node.id !== currentStateId
  );
}

export type StateForkOutcome =
  | { kind: "forked"; result: SessionStateForkResult }
  | { kind: "blocked"; messageKey: string }
  | { kind: "incomplete" }
  | { kind: "conflict"; conflict: SessionStateConflict }
  | { kind: "failed"; message: string }
  | { kind: "duplicate" };

export type StateForkRunner = {
  isForking: () => boolean;
  attempt: (stateId: string, confirm?: boolean) => Promise<StateForkOutcome>;
};

export function isStateForkable(
  node: Pick<SessionStateNode, "captureStatus"> | undefined,
  guard: SessionStateSwitchGuard | undefined,
  busy: boolean,
): boolean {
  return (
    !busy &&
    Boolean(node) &&
    stateSwitchGuardMessageKey(guard) === null &&
    node?.captureStatus === "complete"
  );
}

function classifyFailure(error: unknown):
  | { kind: "conflict"; conflict: SessionStateConflict }
  | { kind: "failed"; message: string; code?: string } {
  const failure = error as Partial<StateSwitchFailure> & { message?: unknown };
  const code = failure?.code ?? failure?.details?.errorCode;
  const message =
    typeof failure?.message === "string" ? failure.message : String(error);
  if (code === "STATE_CONFLICT" && failure.details?.conflict) {
    return { kind: "conflict", conflict: failure.details.conflict };
  }
  return { kind: "failed", message, code };
}

/** Guarded fork action: selected state -> independent session; same drift confirmation. */
export function createStateForkRunner(deps: {
  getList: () => SessionStateList | null;
  perform: (
    sessionId: string,
    stateId: string,
    confirmResourceRestore: boolean,
  ) => Promise<SessionStateForkResult>;
  onRefresh?: () => Promise<void> | void;
}): StateForkRunner {
  let inFlight = false;
  return {
    isForking: () => inFlight,
    async attempt(stateId, confirm = false) {
      if (inFlight) return { kind: "duplicate" };
      const list = deps.getList();
      if (!list) return { kind: "failed", message: "state list is not ready" };
      const guardKey = stateSwitchGuardMessageKey(list.switchGuard);
      if (guardKey) return { kind: "blocked", messageKey: guardKey };
      const target = list.states.find((node) => node.id === stateId);
      if (!target) return { kind: "failed", message: "state not found" };
      if (target.captureStatus !== "complete") return { kind: "incomplete" };
      inFlight = true;
      try {
        const result = await deps.perform(
          list.sessionId,
          stateId,
          confirm === true,
        );
        try {
          await deps.onRefresh?.();
        } catch {
          // Fork already succeeded on the host; the sessions event will refresh.
        }
        return { kind: "forked", result };
      } catch (error) {
        return classifyFailure(error);
      } finally {
        inFlight = false;
      }
    },
  };
}

/**
 * Guarded switch action shared by double-click, Enter, and the explicit
 * toolbar button. Validates guards, incomplete targets, and the current cursor
 * before calling the host, and classifies drift conflicts and cursor races.
 */
export function createStateSwitchRunner(deps: {
  getList: () => SessionStateList | null;
  perform: (
    sessionId: string,
    stateId: string,
    expectedCurrentStateId: string,
    confirmResourceRestore: boolean,
  ) => Promise<SessionStateSwitchResult>;
  /** Reload the list after a switch or a stale-cursor rejection. */
  onRefresh?: () => Promise<void> | void;
}): StateSwitchRunner {
  let inFlight = false;
  return {
    isSwitching: () => inFlight,
    async attempt(stateId, confirm = false) {
      if (inFlight) return { kind: "duplicate" };
      const list = deps.getList();
      if (!list) return { kind: "failed", message: "state list is not ready" };
      const guardKey = stateSwitchGuardMessageKey(list.switchGuard);
      if (guardKey) return { kind: "blocked", messageKey: guardKey };
      const target = list.states.find((node) => node.id === stateId);
      if (!target) return { kind: "failed", message: "state not found" };
      if (target.captureStatus !== "complete") return { kind: "incomplete" };
      if (target.id === list.currentStateId && !confirm) return { kind: "current" };
      const expected = list.currentStateId;
      if (!expected) return { kind: "failed", message: "session has no current state" };
      inFlight = true;
      try {
        const result = await deps.perform(
          list.sessionId,
          stateId,
          expected,
          confirm === true,
        );
        try {
          await deps.onRefresh?.();
        } catch {
          // The switch already succeeded on the host; the event refresh will
          // retry. Never report a saved restore as failed because of a reload.
        }
        return { kind: "switched", result };
      } catch (error) {
        const failure = classifyFailure(error);
        if (failure.kind === "conflict") {
          return failure;
        }
        if (failure.code === "STATE_CURRENT_CHANGED") {
          try {
            await deps.onRefresh?.();
          } catch {
            // Keep the cursor-mismatch outcome; the next refresh retries.
          }
          return { kind: "cursor-changed", message: failure.message };
        }
        return { kind: "failed", message: failure.message };
      } finally {
        inFlight = false;
      }
    },
  };
}
