import { app, BrowserWindow, nativeTheme } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { builtinWindowBackground, IPC } from "@pi-desktop/shared";
import { getModuleDirectory } from "./module-path";
import type { Logger } from "./logger";
import {
  isAllowedStateTreeNavigation,
  normalizeStateTreeSessionId,
  stateTreeWindowUrl,
} from "../shared/state-tree-window-policy";

export type StateTreeWindowDependencies = {
  logger: Pick<Logger, "app">;
};

/**
 * Owns the separate 归元千树 BrowserWindows. One window per session:
 * opening the same session focuses the existing window, session deletion or a
 * project switch closes it, and app quit tears every window down.
 */
export class StateTreeWindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly sessionBySender = new Map<number, string>();
  private readonly logger: Pick<Logger, "app">;

  constructor(deps: StateTreeWindowDependencies) {
    this.logger = deps.logger;
  }

  /** Session bound to one state-tree renderer, or null for every other sender. */
  sessionForSender(senderId: number): string | null {
    return this.sessionBySender.get(senderId) ?? null;
  }

  async open(rawSessionId: unknown): Promise<{ sessionId: string }> {
    const sessionId = normalizeStateTreeSessionId(rawSessionId);
    if (!sessionId) {
      throw Object.assign(new Error("sessionId is required"), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    const existing = this.windows.get(sessionId);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return { sessionId };
    }

    const rendererFile = join(
      getModuleDirectory(import.meta.url),
      "../renderer/state-tree.html",
    );
    const devBase = process.env.ELECTRON_RENDERER_URL;
    const devOrigin = devBase ? new URL(devBase).origin : null;
    const rendererFileUrl = pathToFileURL(rendererFile).toString();
    const window = new BrowserWindow({
      width: 1080,
      height: 760,
      minWidth: 640,
      minHeight: 420,
      title: "归元千树",
      show: false,
      autoHideMenuBar: true,
      backgroundColor: builtinWindowBackground(
        nativeTheme.shouldUseDarkColors ? "dark" : "light",
      ),
      webPreferences: {
        preload: join(
          getModuleDirectory(import.meta.url),
          "../preload/state-tree.cjs",
        ),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        additionalArguments: [`--pi-desktop-locale=${app.getLocale()}`],
      },
    });
    window.setMenu(null);
    // Capture the id while live: reading webContents in the closed handler is
    // a destroyed-object access.
    const senderId = window.webContents.id;
    this.windows.set(sessionId, window);
    this.sessionBySender.set(senderId, sessionId);

    window.on("closed", () => {
      if (this.windows.get(sessionId) === window) this.windows.delete(sessionId);
      this.sessionBySender.delete(senderId);
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event, url) => {
      if (!isAllowedStateTreeNavigation(url, { devOrigin, rendererFileUrl })) {
        event.preventDefault();
      }
    });

    try {
      if (devBase) {
        await window.loadURL(stateTreeWindowUrl(devBase, sessionId));
      } else {
        await window.loadFile(rendererFile, { query: { sessionId } });
      }
      if (!window.isDestroyed()) {
        window.show();
        window.focus();
      }
      return { sessionId };
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      this.windows.delete(sessionId);
      this.sessionBySender.delete(senderId);
      this.logger.app("diagnostics", "warn", "state tree window load failed", {
        data: { sessionId, error: String(error) },
      });
      throw error;
    }
  }

  /** Push the sessions-changed event to every live state-tree window. */
  broadcastSessionsChanged(payload: unknown): void {
    for (const window of this.windows.values()) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
      try {
        window.webContents.send(IPC.event.sessionsChanged, payload);
      } catch {
        // The window is being torn down while the app broadcasts.
      }
    }
  }

  /** Close the window owned by a deleted session, if open. */
  closeSession(rawSessionId: unknown): void {
    const sessionId = normalizeStateTreeSessionId(rawSessionId);
    if (!sessionId) return;
    const window = this.windows.get(sessionId);
    if (!window) return;
    if (!window.isDestroyed()) window.close();
    this.windows.delete(sessionId);
  }

  /** Close every state-tree window (project switch, shutdown). */
  closeAll(): void {
    for (const window of [...this.windows.values()]) {
      if (!window.isDestroyed()) window.close();
    }
    this.windows.clear();
  }

  /** Test/diagnostic access: live windows keyed by session id. */
  sessionIds(): string[] {
    return [...this.windows.keys()];
  }
}
