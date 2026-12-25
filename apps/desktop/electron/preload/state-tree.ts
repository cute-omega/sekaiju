import { contextBridge, ipcRenderer } from "electron";
import type {
  Result,
  SessionStateForkResult,
  SessionStateList,
  SessionStatePreview,
  SessionStateSwitchResult,
} from "@pi-desktop/shared";

const LOCALE_ARGUMENT_PREFIX = "--pi-desktop-locale=";

/**
 * Channel names are duplicated here on purpose. A sandboxed preload may not
 * `require` anything but `electron`, so every preload entry must bundle
 * standalone; importing the shared protocol module would make Rollup emit a
 * chunk shared with the main-window preload and break this window's preload.
 * `state-tree-window.test.mjs` pins these literals to the shared protocol.
 */
const CHANNELS = {
  list: "pi-desktop/session/states/list",
  preview: "pi-desktop/session/states/preview",
  switch: "pi-desktop/session/states/switch",
  fork: "pi-desktop/session/states/fork",
  getLanguage: "pi-desktop/state-tree/getLanguage",
  sessionsChanged: "pi-desktop/session/event/changed",
} as const;

function readOsLocale(): string | undefined {
  return process.argv
    .find((argument) => argument.startsWith(LOCALE_ARGUMENT_PREFIX))
    ?.slice(LOCALE_ARGUMENT_PREFIX.length);
}

/**
 * Minimal preload for the separate 归元千树 window. It deliberately exposes
 * only the four state-tree operations and the language read; no generic
 * invoke/channels or app-store/plugin bridge is reachable here.
 *
 * The four operations return the main-process `Result` envelope as-is
 * instead of throwing: Electron flattens errors thrown across the context
 * bridge into a plain Error (no `code`, no `details`), and the switch dialog
 * needs the conflict payload. The renderer unwraps the envelope in
 * `src/lib/state-tree-bridge.ts`.
 */
const api = {
  list: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.list, { sessionId }) as Promise<Result<SessionStateList>>,
  preview: (sessionId: string, stateId: string) =>
    ipcRenderer.invoke(CHANNELS.preview, {
      sessionId,
      stateId,
    }) as Promise<Result<SessionStatePreview>>,
  switch: (
    sessionId: string,
    stateId: string,
    expectedCurrentStateId: string,
    confirmResourceRestore = false,
  ) =>
    ipcRenderer.invoke(CHANNELS.switch, {
      sessionId,
      stateId,
      expectedCurrentStateId,
      confirmResourceRestore: confirmResourceRestore === true,
    }) as Promise<Result<SessionStateSwitchResult>>,
  fork: (sessionId: string, stateId: string, confirmResourceRestore = false) =>
    ipcRenderer.invoke(CHANNELS.fork, {
      sessionId,
      stateId,
      confirmResourceRestore: confirmResourceRestore === true,
    }) as Promise<Result<SessionStateForkResult>>,
  getLanguage: async (): Promise<string> => {
    const result = (await ipcRenderer.invoke(CHANNELS.getLanguage, {})) as Result<{
      language?: string;
    }>;
    return result?.ok && typeof result.data?.language === "string"
      ? result.data.language
      : "auto";
  },
  onSessionsChanged: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on(CHANNELS.sessionsChanged, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.sessionsChanged, wrapped);
  },
  platform: process.platform,
  locale: readOsLocale(),
};

contextBridge.exposeInMainWorld("piStateTree", api);

export type StateTreePreloadApi = typeof api;
