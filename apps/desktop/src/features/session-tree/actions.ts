import type { SessionSummary, SessionTree } from "@pi-desktop/shared";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import type { SessionTreeLayoutNode } from "./layout";

type TreeSession = Pick<SessionSummary, "id" | "source" | "capabilities">;

/**
 * Whether the current session may rewrite its live transcript from the tree.
 * Remote sessions and sessions without edit permission stay read-only.
 */
export function sessionTreeMutationAccess(
  sessionId: string,
  session: TreeSession | undefined,
  tree: SessionTree | null,
): { readOnly: boolean; canSwitch: boolean; canFork: boolean } {
  const target: TreeSession = session ?? { id: sessionId };
  const readOnly = isRemoteSession(target) || !sessionAllows(target, "canEditMessages");
  return {
    readOnly,
    canSwitch: Boolean(tree && !tree.running && !readOnly),
    canFork: !readOnly,
  };
}

/**
 * Only live transcript rows can anchor a fork. Branch heads carry a family
 * id, and archived variant rows carry their own message id outside the live
 * transcript; both are read-only.
 */
export function sessionTreeForkAnchor(node: SessionTreeLayoutNode | null): string | null {
  if (!node || node.kind !== "message" || node.branch || node.messageId) return null;
  return node.id;
}

/** Wait for the dialog to unmount, then put keyboard focus back in the composer. */
export function focusComposerInput(): void {
  if (typeof document === "undefined" || typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus({ preventScroll: true });
  });
}
