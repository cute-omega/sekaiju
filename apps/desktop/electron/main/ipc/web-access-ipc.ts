import { clipboard } from "electron";
import { IPC } from "@pi-desktop/shared";
import type { WebAccessManager } from "../web-access/manager";
import type { IpcRegistrar } from "./types";

export type WebAccessIpcDependencies = {
  registrar: IpcRegistrar;
  webAccess: WebAccessManager;
  writeClipboard?: (text: string) => void;
};

/** Renderer controls for the opt-in state-tree web access server. */
export function registerWebAccessIpc({
  registrar,
  webAccess,
  writeClipboard = (text) => clipboard.writeText(text),
}: WebAccessIpcDependencies): void {
  const handle = registrar.handle.bind(registrar);
  handle(IPC.invoke.webAccessStatus, async () => webAccess.getStatus());
  handle(IPC.invoke.webAccessRotateToken, async () =>
    webAccess.rotateToken(),
  );
  handle(IPC.invoke.webAccessCopyLink, async () => {
    const link = webAccess.getAccessLink();
    if (!link) return { ok: false };
    writeClipboard(link);
    return { ok: true };
  });
  handle(IPC.invoke.webAccessRelayRegenerateCode, async () =>
    webAccess.regeneratePairingCode(),
  );
  handle(IPC.invoke.webAccessRelayRevokeClients, async () =>
    webAccess.revokeRelayClients(),
  );
}
