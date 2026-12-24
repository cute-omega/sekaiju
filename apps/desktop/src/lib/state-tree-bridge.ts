import type {
  SessionStateConflict,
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

export type StateTreeBridge = {
  list: (sessionId: string) => Promise<SessionStateList>;
  preview: (sessionId: string, stateId: string) => Promise<SessionStatePreview>;
  switch: (
    sessionId: string,
    stateId: string,
    expectedCurrentStateId: string,
    confirmResourceRestore?: boolean,
  ) => Promise<SessionStateSwitchResult>;
  getLanguage: () => Promise<string>;
  onSessionsChanged: (listener: () => void) => () => void;
  platform: NodeJS.Platform;
  locale?: string;
};

declare global {
  interface Window {
    piStateTree?: StateTreeBridge;
  }
}

export function stateTreeBridge(): StateTreeBridge {
  const bridge = window.piStateTree;
  if (!bridge) throw new Error("state tree preload bridge unavailable");
  return bridge;
}
