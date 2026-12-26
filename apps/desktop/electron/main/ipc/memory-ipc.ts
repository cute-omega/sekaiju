import { IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type MemoryIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
};

/** Renderer channels for the Settings long-term memory card. */
export function registerMemoryIpc({
  registrar,
  getHost,
}: MemoryIpcDependencies): void {
  let host: HostProcess | null = null;
  const handle = (
    channel: string,
    fn: (current: HostProcess, ...args: any[]) => Promise<unknown>,
  ) => {
    registrar.handle(channel, async (...args: any[]) => {
      host = getHost();
      if (!host) throw new Error("host unavailable");
      return fn(host, ...args);
    });
  };
  handle(IPC.invoke.memoryList, (current, input = {}) =>
    current.call("memory.list", input ?? {}),
  );
  handle(IPC.invoke.memorySave, (current, input = {}) =>
    current.call("memory.save", input ?? {}),
  );
  handle(IPC.invoke.memoryUpdate, (current, input = {}) =>
    current.call("memory.update", input ?? {}),
  );
  handle(IPC.invoke.memoryDelete, (current, input = {}) =>
    current.call("memory.delete", input ?? {}),
  );
}
