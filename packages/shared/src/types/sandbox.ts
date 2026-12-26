/**
 * Shared sandbox workspaces (stage 13): a host-owned filesystem root plus a
 * dedicated persistent browser window/profile. This is not a VM or process
 * isolation boundary.
 */

/** Persistent Electron session partition shared by sandbox browser windows. */
export const SANDBOX_BROWSER_PARTITION = "persist:sandbox-browser";
/** Height of the host-rendered address bar above the page WebContentsView. */
export const SANDBOX_BROWSER_TOOLBAR_HEIGHT = 52;

export type Sandbox = {
  id: string;
  name: string;
  rootPath: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
};

export type SandboxResourceDelta = {
  added: string[];
  modified: string[];
  deleted: string[];
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
  truncated: boolean;
};

export type SandboxResetResult = {
  sandbox: Sandbox;
  delta: SandboxResourceDelta;
};

export type SandboxBrowserState = {
  sandboxId: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  loadError?: string;
};

export type SandboxBrowserAction = "back" | "forward" | "reload";

export type SandboxBrowserRequest =
  | { action: "navigate"; url: string }
  | { action: "back" }
  | { action: "forward" }
  | { action: "reload" }
  | { action: "screenshot" }
  | { action: "click"; selector?: string; text?: string }
  | { action: "type"; selector: string; text: string }
  | { action: "key"; combo: string }
  | { action: "read_page"; format: "text" | "links" | "dom" };
