import { existsSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow, screen } from "electron";
import { IPC } from "@pi-desktop/shared";
import { getModuleDirectory } from "../module-path";
import {
  ComputerOverlayController,
  type OverlayRect,
  type OverlayWindowLike,
} from "./overlay";

export function resolveCuaOverlayHtmlPath(
  moduleUrl: string = import.meta.url,
): string | null {
  const moduleDirectory = getModuleDirectory(moduleUrl);
  const candidates = [
    join(process.resourcesPath || "", "cua", "overlay.html"),
    join(moduleDirectory, "../../../resources/cua/overlay.html"),
    join(moduleDirectory, "../../../../apps/desktop/resources/cua/overlay.html"),
    join(moduleDirectory, "../../resources/cua/overlay.html"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function createOverlayWindow(
  bounds: OverlayRect,
  log?: (message: string, data?: unknown) => void,
): OverlayWindowLike | null {
  const htmlPath = resolveCuaOverlayHtmlPath();
  if (!htmlPath) {
    log?.("CUA overlay page was not found");
    return null;
  }
  const window = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    acceptFirstMouse: false,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: join(
        getModuleDirectory(import.meta.url),
        "../preload/overlay.cjs",
      ),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });
  window.setMenu(null);
  window.setIgnoreMouseEvents(true);
  window.setAlwaysOnTop(true, "screen-saver");
  if (process.platform === "darwin") {
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());

  let loaded = false;
  let destroyed = false;
  let pending: { payload: unknown } | null = null;
  const flush = () => {
    if (!loaded || destroyed || window.isDestroyed() || !pending) return;
    const { payload } = pending;
    pending = null;
    try {
      window.webContents.send(IPC.event.computerOverlay, payload);
    } catch {
      // Overlay renderer may be tearing down.
    }
  };
  window.webContents.on("did-finish-load", () => {
    loaded = true;
    flush();
  });
  window.on("closed", () => {
    destroyed = true;
  });
  void window.loadFile(htmlPath).catch((error) => {
    log?.("CUA overlay page failed to load", String(error));
  });

  return {
    isDestroyed: () => destroyed || window.isDestroyed(),
    setBounds: (next) => {
      if (!window.isDestroyed()) {
        window.setBounds({
          x: next.x,
          y: next.y,
          width: next.width,
          height: next.height,
        });
      }
    },
    showInactive: () => {
      if (!window.isDestroyed()) window.showInactive();
    },
    hide: () => {
      if (!window.isDestroyed()) window.hide();
    },
    destroy: () => {
      if (!window.isDestroyed()) window.destroy();
    },
    webContents: {
      send(channel, payload) {
        if (destroyed || window.isDestroyed()) return;
        if (!loaded) {
          pending = { payload };
          return;
        }
        try {
          window.webContents.send(channel, payload);
        } catch {
          // Overlay renderer may be tearing down.
        }
      },
    },
  };
}

export function createElectronComputerOverlay(options: {
  onAnnotation?: (annotation: {
    x: number;
    y: number;
    kind: string;
    label?: string;
  }) => void;
  log?: (message: string, data?: unknown) => void;
} = {}): ComputerOverlayController {
  return new ComputerOverlayController({
    channel: IPC.event.computerOverlay,
    getDisplays: () =>
      screen.getAllDisplays().map((display) => display.bounds),
    createWindow: (bounds) => createOverlayWindow(bounds, options.log),
    onAnnotation: options.onAnnotation,
  });
}
