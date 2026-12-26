import { contextBridge, ipcRenderer } from "electron";

/**
 * Channel literal duplicated on purpose: this sandboxed preload must bundle
 * standalone without importing workspace modules. The channel is pinned to
 * `IPC.event.computerOverlay` by the overlay tests.
 */
const OVERLAY_CHANNEL = "pi-desktop/computer-overlay/event";

type OverlayPayload = {
  x: number;
  y: number;
  kind: string;
  label?: string;
  ttlMs: number;
};

contextBridge.exposeInMainWorld("piComputerOverlay", {
  onEvent(listener: (payload: OverlayPayload | null) => void) {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: OverlayPayload | null,
    ) => listener(payload);
    ipcRenderer.on(OVERLAY_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(OVERLAY_CHANNEL, wrapped);
  },
});
