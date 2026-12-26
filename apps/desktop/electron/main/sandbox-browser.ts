import { app, BrowserWindow, WebContentsView, nativeTheme } from "electron";
import { join } from "node:path";
import type {
  SandboxBrowserAction,
  SandboxBrowserRequest,
  SandboxBrowserState,
} from "@pi-desktop/shared";
import {
  IPC,
  SANDBOX_BROWSER_PARTITION,
  SANDBOX_BROWSER_TOOLBAR_HEIGHT,
  builtinWindowBackground,
} from "@pi-desktop/shared";
import { appDisplayName } from "@pi-desktop/i18n";
import { getModuleDirectory } from "./module-path";
import { BrowserCdp } from "./browser-cdp";
import {
  performBrowserAction,
  normalizeBrowserUrl,
} from "./sandbox-browser-actions";
import type { Logger } from "./logger";

export type SandboxBrowserHostRequest = {
  requestId: string;
  sessionId?: string;
  toolCallId?: string;
  sandboxId: string;
  request: SandboxBrowserRequest;
};

export type SandboxBrowserResolvePayload =
  | { ok: true; result: unknown }
  | { ok: false; errorCode: string; error: string };

type BrowserEntry = {
  sandboxId: string;
  name: string;
  window: BrowserWindow;
  view: WebContentsView;
  cdp: BrowserCdp;
  state: SandboxBrowserState;
  loadError?: string;
  closed: boolean;
};

export type SandboxBrowserManagerDependencies = {
  logger?: Pick<Logger, "app">;
};

function emptyState(sandboxId: string): SandboxBrowserState {
  return {
    sandboxId,
    url: "",
    title: "",
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
  };
}

function actionErrorMessage(error: unknown): { code: string; message: string } {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const code =
    typeof candidate?.code === "string" && candidate.code ? candidate.code : "TOOL_FAILED";
  const message =
    typeof candidate?.message === "string" && candidate.message
      ? candidate.message
      : "browser action failed";
  return { code, message };
}

/**
 * Owns one persistent-profile shared BrowserWindow per sandbox. The user's
 * address bar and the agent's Browser tool operate the same page WebContents.
 */
export class SandboxBrowserManager {
  private readonly entries = new Map<string, BrowserEntry>();
  private readonly abortedKeys = new Set<string>();
  private readonly logger?: Pick<Logger, "app">;

  constructor(deps: SandboxBrowserManagerDependencies = {}) {
    this.logger = deps.logger;
  }

  getState(sandboxId: string): SandboxBrowserState | null {
    const entry = this.entries.get(sandboxId);
    if (!entry || entry.window.isDestroyed()) return null;
    return { ...entry.state };
  }

  async open(sandboxId: string, name?: string): Promise<SandboxBrowserState> {
    const entry = await this.ensureWindow(sandboxId, name);
    if (!entry.window.isDestroyed()) {
      if (entry.window.isMinimized()) entry.window.restore();
      entry.window.show();
      entry.window.focus();
    }
    return { ...entry.state };
  }

  async navigate(sandboxId: string, rawUrl: string, name?: string): Promise<SandboxBrowserState> {
    const target = normalizeBrowserUrl(rawUrl);
    if (!target) {
      throw Object.assign(new Error("URL must be http or https"), { errorCode: "INVALID_ARGUMENT" });
    }
    const entry = await this.ensureWindow(sandboxId, name);
    await this.loadUrl(entry, target);
    return { ...entry.state };
  }

  action(sandboxId: string, action: SandboxBrowserAction): SandboxBrowserState | null {
    const entry = this.entries.get(sandboxId);
    if (!entry || entry.window.isDestroyed() || entry.view.webContents.isDestroyed()) {
      return null;
    }
    const wc = entry.view.webContents;
    if (action === "back") {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    } else if (action === "forward") {
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    } else if (action === "reload") {
      wc.reload();
    }
    this.publishState(entry);
    return { ...entry.state };
  }

  closeSandbox(sandboxId: string): void {
    const entry = this.entries.get(sandboxId);
    if (!entry) return;
    this.entries.delete(sandboxId);
    entry.closed = true;
    const wc = entry.view.webContents;
    if (!wc.isDestroyed()) entry.cdp.detach(wc);
    if (!entry.window.isDestroyed()) entry.window.close();
  }

  disposeAll(): void {
    for (const sandboxId of [...this.entries.keys()]) {
      this.closeSandbox(sandboxId);
    }
    this.abortedKeys.clear();
  }

  /** Host notification bridge for the agent Browser tool. */
  async handleHostRequest(
    query: SandboxBrowserHostRequest,
    resolve: (payload: SandboxBrowserResolvePayload) => Promise<void>,
  ): Promise<void> {
    const key = `${query.sessionId ?? ""}:${query.toolCallId ?? ""}`;
    const action = query.request?.action ?? "unknown";
    try {
      // Host-core aborts by dropping the request first, then notifying us;
      // answering an aborted request would be an unknown-id warning.
      if (this.abortedKeys.delete(key)) return;
      const entry = await this.ensureWindow(query.sandboxId);
      if (this.abortedKeys.delete(key)) return;
      const result = await performBrowserAction(entry.cdp, entry.view.webContents, query.request);
      if (this.abortedKeys.delete(key)) return;
      this.publishState(entry);
      this.logger?.app("runtime", "info", "sandbox browser action completed", {
        data: { sandboxId: query.sandboxId, action, ok: true },
      });
      await resolve({ ok: true, result: result ?? null });
    } catch (error) {
      if (this.abortedKeys.delete(key)) return;
      const normalized = actionErrorMessage(error);
      this.logger?.app("runtime", "info", "sandbox browser action failed", {
        data: { sandboxId: query.sandboxId, action, code: normalized.code },
      });
      await resolve({
        ok: false,
        errorCode: normalized.code,
        error: normalized.message,
      });
    } finally {
      this.abortedKeys.delete(key);
    }
  }

  abortHostRequest(query: { sessionId?: string; toolCallId?: string }): void {
    if (!query.sessionId || !query.toolCallId) return;
    this.abortedKeys.add(`${query.sessionId}:${query.toolCallId}`);
  }

  private async loadUrl(entry: BrowserEntry, target: string): Promise<void> {
    const wc = entry.view.webContents;
    entry.loadError = undefined;
    this.publishState(entry);
    try {
      await wc.loadURL(target);
      entry.loadError = undefined;
    } catch (error) {
      entry.loadError = actionErrorMessage(error).message;
      this.publishState(entry);
      throw Object.assign(new Error(entry.loadError), {
        code: "TOOL_FAILED",
        errorCode: "TOOL_FAILED",
      });
    }
    this.publishState(entry);
  }

  private publishState(entry: BrowserEntry): void {
    if (entry.closed || entry.window.isDestroyed()) return;
    const wc = entry.view.webContents;
    if (wc.isDestroyed()) return;
    const state: SandboxBrowserState = {
      sandboxId: entry.sandboxId,
      url: wc.getURL(),
      title: wc.getTitle(),
      isLoading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      ...(entry.loadError ? { loadError: entry.loadError } : {}),
    };
    entry.state = state;
    if (!entry.window.webContents.isDestroyed()) {
      entry.window.webContents.send(IPC.event.sandboxBrowserState, state);
    }
  }

  private layout(entry: BrowserEntry): void {
    if (entry.window.isDestroyed()) return;
    const [width, height] = entry.window.getContentSize();
    entry.view.setBounds({
      x: 0,
      y: SANDBOX_BROWSER_TOOLBAR_HEIGHT,
      width: Math.max(0, width),
      height: Math.max(0, height - SANDBOX_BROWSER_TOOLBAR_HEIGHT),
    });
  }

  private async ensureWindow(sandboxId: string, name?: string): Promise<BrowserEntry> {
    const id = sandboxId.trim();
    if (!id) {
      throw Object.assign(new Error("sandboxId required"), { errorCode: "INVALID_ARGUMENT" });
    }
    const existing = this.entries.get(id);
    if (existing && !existing.window.isDestroyed()) {
      if (name?.trim() && name.trim() !== existing.name) {
        existing.name = name.trim();
        existing.window.setTitle(`${appDisplayName(app.getLocale())} — ${existing.name}`);
      }
      return existing;
    }
    if (existing) this.entries.delete(id);

    const titleName = name?.trim() || "Browser";
    const window = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 720,
      minHeight: 480,
      title: `${appDisplayName(app.getLocale())} — ${titleName}`,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: builtinWindowBackground(
        nativeTheme.shouldUseDarkColors ? "dark" : "light",
      ),
      webPreferences: {
        preload: join(getModuleDirectory(import.meta.url), "../preload/index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        // Shared persistent profile: `persist:sandbox-browser` (cookies kept).
        partition: SANDBOX_BROWSER_PARTITION,
        additionalArguments: [`--pi-desktop-locale=${app.getLocale()}`],
      },
    });
    window.setMenu(null);

    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: SANDBOX_BROWSER_PARTITION, // persist:sandbox-browser
      },
    });
    const initial = emptyState(id);
    const entry: BrowserEntry = {
      sandboxId: id,
      name: titleName,
      window,
      view,
      cdp: new BrowserCdp(),
      state: initial,
      closed: false,
    };
    this.entries.set(id, entry);
    window.contentView.addChildView(view);
    this.layout(entry);

    window.on("resize", () => this.layout(entry));
    window.on("closed", () => {
      entry.closed = true;
      try {
        const wc = entry.view.webContents;
        if (!wc.isDestroyed()) entry.cdp.detach(wc);
      } catch {
        // The child view can already be gone when the window closed first.
      }
      if (this.entries.get(id) === entry) this.entries.delete(id);
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event, url) => {
      const devOrigin = process.env.ELECTRON_RENDERER_URL;
      if (devOrigin && url.startsWith(devOrigin)) return;
      event.preventDefault();
    });

    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      const target = normalizeBrowserUrl(url);
      if (target) void wc.loadURL(target).catch(() => undefined);
      return { action: "deny" };
    });
    wc.on("will-navigate", (event, url) => {
      if (!normalizeBrowserUrl(url)) event.preventDefault();
    });
    wc.session.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false);
    });
    wc.on("did-start-loading", () => {
      entry.loadError = undefined;
      this.publishState(entry);
    });
    wc.on("did-stop-loading", () => this.publishState(entry));
    wc.on("did-navigate", () => {
      entry.loadError = undefined;
      this.publishState(entry);
    });
    wc.on("did-navigate-in-page", () => this.publishState(entry));
    wc.on("page-title-updated", () => this.publishState(entry));
    wc.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
        if (isMainFrame === false || errorCode === -3) return;
        entry.loadError = errorDescription || "load failed";
        this.publishState(entry);
      },
    );

    const rendererFile = join(getModuleDirectory(import.meta.url), "../renderer/index.html");
    try {
      if (process.env.ELECTRON_RENDERER_URL) {
        const url = new URL(process.env.ELECTRON_RENDERER_URL);
        url.searchParams.set("surface", "sandbox-browser");
        url.searchParams.set("sandboxId", id);
        await window.loadURL(url.toString());
      } else {
        await window.loadFile(rendererFile, {
          query: { surface: "sandbox-browser", sandboxId: id },
        });
      }
      if (!entry.closed && !window.isDestroyed()) {
        window.showInactive();
        this.publishState(entry);
      }
      return entry;
    } catch (error) {
      this.entries.delete(id);
      entry.closed = true;
      if (!wc.isDestroyed()) entry.cdp.detach(wc);
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }
}
