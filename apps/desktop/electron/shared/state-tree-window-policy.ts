/** Pure validation/navigation policy for the separate 归元千树 window. */

export const STATE_TREE_SURFACE = "state-tree";
export const STATE_TREE_HTML_FILE = "state-tree.html";
export const MAX_STATE_TREE_SESSION_ID_LENGTH = 512;

/** Validate a session id before it reaches a window URL or IPC handler. */
export function normalizeStateTreeSessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_STATE_TREE_SESSION_ID_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/** Session-tree windows are only allowed to navigate within the app page. */
export function isAllowedStateTreeNavigation(
  url: string,
  options: { devOrigin?: string | null; rendererFileUrl?: string | null } = {},
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (options.devOrigin) {
    try {
      return parsed.origin === new URL(options.devOrigin).origin;
    } catch {
      return false;
    }
  }
  if (options.rendererFileUrl && parsed.protocol === "file:") {
    try {
      return parsed.pathname === new URL(options.rendererFileUrl).pathname;
    } catch {
      return false;
    }
  }
  return false;
}

/** Build the renderer route for one session's state-tree window. */
export function stateTreeWindowUrl(
  baseUrl: string,
  sessionId: string,
  surface = STATE_TREE_SURFACE,
): string {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${STATE_TREE_HTML_FILE}`;
  url.search = "";
  url.searchParams.set("surface", surface);
  url.searchParams.set("sessionId", sessionId);
  return url.toString();
}
