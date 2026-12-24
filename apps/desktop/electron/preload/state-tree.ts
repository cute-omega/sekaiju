import { contextBridge, ipcRenderer } from "electron";
import {
  IPC,
  type Result,
  type SessionStateList,
  type SessionStatePreview,
  type SessionStateSwitchResult,
} from "@pi-desktop/shared";

const LOCALE_ARGUMENT_PREFIX = "--pi-desktop-locale=";

function readOsLocale(): string | undefined {
  return process.argv
    .find((argument) => argument.startsWith(LOCALE_ARGUMENT_PREFIX))
    ?.slice(LOCALE_ARGUMENT_PREFIX.length);
}

async function call<T>(channel: string, payload: unknown): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, payload)) as Result<T>;
  if (!result?.ok) {
    const error = result?.error;
    throw Object.assign(new Error(error?.message ?? "state tree request failed"), {
      code: error?.code,
      details: error?.details,
    });
  }
  return result.data;
}

/**
 * Minimal preload for the separate 归元千树 window. It deliberately exposes
 * only the three read-only state-tree operations and the language read; no
 * generic invoke/channels or app-store/plugin bridge is reachable here.
 */
const api = {
  list: (sessionId: string) =>
    call<SessionStateList>(IPC.invoke.sessionStatesList, { sessionId }),
  preview: (sessionId: string, stateId: string) =>
    call<SessionStatePreview>(IPC.invoke.sessionStatesPreview, { sessionId, stateId }),
  switch: (
    sessionId: string,
    stateId: string,
    expectedCurrentStateId: string,
    confirmResourceRestore = false,
  ) =>
    call<SessionStateSwitchResult>(IPC.invoke.sessionStatesSwitch, {
      sessionId,
      stateId,
      expectedCurrentStateId,
      confirmResourceRestore: confirmResourceRestore === true,
    }),
  getLanguage: async (): Promise<string> => {
    const result = await call<{ language?: string }>(IPC.invoke.stateTreeGetLanguage, {});
    return typeof result?.language === "string" ? result.language : "auto";
  },
  onSessionsChanged: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on(IPC.event.sessionsChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.event.sessionsChanged, wrapped);
  },
  platform: process.platform,
  locale: readOsLocale(),
};

contextBridge.exposeInMainWorld("piStateTree", api);

export type StateTreePreloadApi = typeof api;
