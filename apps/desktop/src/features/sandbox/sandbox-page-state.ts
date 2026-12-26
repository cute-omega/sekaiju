import type { Sandbox, SandboxResetResult } from "@pi-desktop/shared";

/** Renderer-side state helpers for the sandboxes page. */
export function nextSandboxName(
  draft: string,
  count: number,
  defaultTemplate: string,
): string {
  const trimmed = draft.trim();
  if (trimmed) return trimmed;
  return defaultTemplate.replace("{{count}}", String(count));
}

export function addSandbox(list: Sandbox[], sandbox: Sandbox): Sandbox[] {
  if (list.some((item) => item.id === sandbox.id)) {
    return list.map((item) => (item.id === sandbox.id ? sandbox : item));
  }
  return [sandbox, ...list];
}

export function replaceSandbox(list: Sandbox[], sandbox: Sandbox): Sandbox[] {
  return list.map((item) => (item.id === sandbox.id ? sandbox : item));
}

export function applyResetResult(
  list: Sandbox[],
  result: SandboxResetResult,
): Sandbox[] {
  return replaceSandbox(list, result.sandbox);
}

export function sandboxSections(list: Sandbox[]): {
  active: Sandbox[];
  archived: Sandbox[];
} {
  return {
    active: list.filter((sandbox) => !sandbox.archivedAt),
    archived: list.filter((sandbox) => Boolean(sandbox.archivedAt)),
  };
}
