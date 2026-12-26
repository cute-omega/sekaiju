import { IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type BackgroundAgentIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  wake?: () => void;
};

/** Renderer channels for the conversation's resident background agents. */
export function registerBackgroundAgentIpc({
  registrar,
  getHost,
  wake,
}: BackgroundAgentIpcDependencies): void {
  const handle = (
    channel: string,
    fn: (host: HostProcess, ...args: any[]) => Promise<unknown>,
  ) => {
    registrar.handle(channel, async (...args: any[]) => {
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      return fn(host, ...args);
    });
  };
  handle(IPC.invoke.backgroundAgentList, (host, input = {}) =>
    host.call("backgroundAgent.list", input ?? {}),
  );
  handle(IPC.invoke.backgroundAgentCreate, (host, input = {}) =>
    host.call("backgroundAgent.create", input ?? {}),
  );
  handle(IPC.invoke.backgroundAgentUpdate, (host, input = {}) =>
    host.call("backgroundAgent.update", input ?? {}),
  );
  handle(IPC.invoke.backgroundAgentPause, (host, input = {}) =>
    host.call("backgroundAgent.pause", input ?? {}),
  );
  handle(IPC.invoke.backgroundAgentResume, (host, input = {}) =>
    host.call("backgroundAgent.resume", input ?? {}),
  );
  handle(IPC.invoke.backgroundAgentStop, (host, input = {}) =>
    host.call("backgroundAgent.stop", input ?? {}),
  );
  handle(IPC.invoke.backgroundAgentRunNow, async (host, input = {}) => {
    const result = await host.call("backgroundAgent.runNow", input ?? {});
    wake?.();
    return result;
  });
  handle(IPC.invoke.backgroundAgentDelete, (host, input = {}) =>
    host.call("backgroundAgent.delete", input ?? {}),
  );
}
