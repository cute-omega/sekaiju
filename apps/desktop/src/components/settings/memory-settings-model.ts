import type {
  MemoryEntry,
  MemoryKind,
  MemoryScope,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";

export type MemoryGroups = {
  global: MemoryEntry[];
  project: MemoryEntry[];
};

export type NewMemoryDraft = {
  text: string;
  kind: MemoryKind;
  scope: MemoryScope;
  pinned: boolean;
};

export function sortMemoryEntries(entries: readonly MemoryEntry[]): MemoryEntry[] {
  return [...entries].sort(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) ||
      right.updatedAt - left.updatedAt ||
      left.id.localeCompare(right.id),
  );
}

export function memoryGroupsFromEntries(entries: readonly MemoryEntry[]): MemoryGroups {
  return {
    global: sortMemoryEntries(entries.filter((entry) => entry.scope === "global")),
    project: sortMemoryEntries(entries.filter((entry) => entry.scope === "project")),
  };
}

/** Load both Settings memory groups, keeping stale async answers out of state. */
export async function loadMemoryGroups(
  projectPath: string | null,
): Promise<MemoryGroups> {
  const [global, project] = await Promise.all([
    api.listMemory({ scope: "global" }),
    projectPath
      ? api.listMemory({ scope: "project", projectPath })
      : Promise.resolve({ entries: [] as MemoryEntry[] }),
  ]);
  return {
    global: sortMemoryEntries(global.entries ?? []),
    project: sortMemoryEntries(project.entries ?? []),
  };
}

export function upsertMemoryEntry(
  groups: MemoryGroups,
  entry: MemoryEntry,
): MemoryGroups {
  const next = { ...groups };
  if (entry.scope === "global") {
    next.global = sortMemoryEntries([
      ...next.global.filter((candidate) => candidate.id !== entry.id),
      entry,
    ]);
  } else if (entry.scope === "project") {
    next.project = sortMemoryEntries([
      ...next.project.filter((candidate) => candidate.id !== entry.id),
      entry,
    ]);
  }
  return next;
}

export function removeMemoryEntry(
  groups: MemoryGroups,
  id: string,
): MemoryGroups {
  return {
    global: groups.global.filter((entry) => entry.id !== id),
    project: groups.project.filter((entry) => entry.id !== id),
  };
}

export async function addMemoryEntry(
  projectPath: string | null,
  draft: NewMemoryDraft,
): Promise<MemoryEntry> {
  const text = draft.text.trim();
  const scope: MemoryScope =
    draft.scope === "project" && projectPath ? "project" : "global";
  const result = await api.saveMemory({
    text,
    kind: draft.kind,
    scope,
    ...(scope === "project" && projectPath ? { projectPath } : {}),
    ...(draft.pinned ? { pinned: true } : {}),
  });
  return result.entry;
}

export async function editMemoryEntry(
  id: string,
  text: string,
): Promise<MemoryEntry> {
  const result = await api.updateMemory({ id, text: text.trim() });
  return result.entry;
}

export async function setMemoryPinned(
  id: string,
  pinned: boolean,
): Promise<MemoryEntry> {
  const result = await api.updateMemory({ id, pinned });
  return result.entry;
}

export async function deleteMemoryEntry(id: string): Promise<string> {
  await api.deleteMemory(id);
  return id;
}
