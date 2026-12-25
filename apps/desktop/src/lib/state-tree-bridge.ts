import type {
  Result,
  SessionStateConflict,
  SessionStateForkResult,
  SessionStateList,
  SessionStatePreview,
  SessionStateSwitchResult,
} from "@pi-desktop/shared";

export type StateTreeError = Error & {
  code?: string;
  details?: {
    errorCode?: string;
    conflict?: SessionStateConflict;
  };
};

/**
 * The state-tree preload hands back the main process `Result` envelope
 * untouched: Electron copies an exception thrown across the context bridge
 * into a plain Error and drops `code`/`details`, which is exactly the data the
 * switch conflict flow needs. Unwrapping therefore happens here, in the
 * renderer world.
 */
type RawStateTreeBridge = {
  list: (sessionId: string) => Promise<Result<SessionStateList>>;
  preview: (sessionId: string, stateId: string) => Promise<Result<SessionStatePreview>>;
  switch: (
    sessionId: string,
    stateId: string,
    expectedCurrentStateId: string,
    confirmResourceRestore?: boolean,
  ) => Promise<Result<SessionStateSwitchResult>>;
  fork: (
    sessionId: string,
    stateId: string,
    confirmResourceRestore?: boolean,
  ) => Promise<Result<SessionStateForkResult>>;
  getLanguage: () => Promise<string>;
  onSessionsChanged: (listener: () => void) => () => void;
  platform: NodeJS.Platform;
  locale?: string;
};

export type StateTreeBridge = {
  list: (sessionId: string) => Promise<SessionStateList>;
  preview: (sessionId: string, stateId: string) => Promise<SessionStatePreview>;
  switch: (
    sessionId: string,
    stateId: string,
    expectedCurrentStateId: string,
    confirmResourceRestore?: boolean,
  ) => Promise<SessionStateSwitchResult>;
  fork: (
    sessionId: string,
    stateId: string,
    confirmResourceRestore?: boolean,
  ) => Promise<SessionStateForkResult>;
  getLanguage: () => Promise<string>;
  onSessionsChanged: (listener: () => void) => () => void;
  platform: NodeJS.Platform;
  locale?: string;
};

declare global {
  interface Window {
    piStateTree?: RawStateTreeBridge;
  }
}

export function unwrapStateTreeResult<T>(result: Result<T>): T {
  if (!result?.ok) {
    const error = result?.error;
    throw Object.assign(new Error(error?.message ?? "state tree request failed"), {
      code: error?.code,
      details: error?.details,
    }) as StateTreeError;
  }
  return result.data;
}

export function stateTreeBridge(): StateTreeBridge {
  const bridge = window.piStateTree;
  if (!bridge) throw new Error("state tree preload bridge unavailable");
  return {
    list: (sessionId) => bridge.list(sessionId).then(unwrapStateTreeResult),
    preview: (sessionId, stateId) =>
      bridge.preview(sessionId, stateId).then(unwrapStateTreeResult),
    switch: (sessionId, stateId, expectedCurrentStateId, confirmResourceRestore) =>
      bridge
        .switch(sessionId, stateId, expectedCurrentStateId, confirmResourceRestore)
        .then(unwrapStateTreeResult),
    fork: (sessionId, stateId, confirmResourceRestore) =>
      bridge.fork(sessionId, stateId, confirmResourceRestore).then(unwrapStateTreeResult),
    getLanguage: () => bridge.getLanguage(),
    onSessionsChanged: (listener) => bridge.onSessionsChanged(listener),
    platform: bridge.platform,
    locale: bridge.locale,
  };
}
