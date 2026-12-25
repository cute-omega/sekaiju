import { IPC } from "@pi-desktop/shared";
import type { ComputerUseManager } from "../computer-use/manager";
import type { IpcRegistrar } from "./types";

export type ComputerUseIpcDependencies = {
  registrar: IpcRegistrar;
  computerUse: Pick<ComputerUseManager, "getStatus">;
};

/** Renderer status for the General settings computer-use card. */
export function registerComputerUseIpc({
  registrar,
  computerUse,
}: ComputerUseIpcDependencies): void {
  registrar.handle(IPC.invoke.computerUseStatus, async () =>
    computerUse.getStatus(),
  );
}
