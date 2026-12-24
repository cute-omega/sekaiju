import type {
  SessionStateList,
  SessionStatePreview,
} from "@pi-desktop/shared";

export type StateTreeBridge = {
  list: (sessionId: string) => Promise<SessionStateList>;
  preview: (sessionId: string, stateId: string) => Promise<SessionStatePreview>;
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
