import type {
  BackgroundAgent,
  BackgroundAgentCreateInput,
  BackgroundAgentTriggerInput,
  BackgroundAgentTriggerKind,
} from "@pi-desktop/shared";
import { api } from "../lib/api";

export type BackgroundAgentAction = "runNow" | "pause" | "resume" | "stop" | "delete";

export type BackgroundAgentDraft = {
  title: string;
  instructions: string;
  triggerKind: BackgroundAgentTriggerKind;
  spec: string;
};

export type BackgroundAgentActionState = Record<BackgroundAgentAction, boolean>;

export const EMPTY_BACKGROUND_AGENT_DRAFT: BackgroundAgentDraft = {
  title: "",
  instructions: "",
  triggerKind: "manual",
  spec: "",
};

export function backgroundAgentActionState(agent: BackgroundAgent): BackgroundAgentActionState {
  return {
    runNow: agent.status === "idle" || agent.status === "paused",
    pause: agent.status === "idle" || agent.status === "running",
    resume: agent.status === "paused",
    stop: agent.status !== "finished",
    delete: agent.status !== "running",
  };
}

export function validateBackgroundAgentDraft(draft: BackgroundAgentDraft): string | null {
  const title = draft.title.trim();
  if (!title) return "backgroundAgent.titleRequired";
  if (title.length > 80) return "backgroundAgent.titleTooLong";
  const instructions = draft.instructions.trim();
  if (!instructions) return "backgroundAgent.instructionsRequired";
  if (instructions.length > 4000) return "backgroundAgent.instructionsTooLong";
  const spec = draft.spec.trim();
  if (draft.triggerKind === "interval") {
    if (!/^\d+$/.test(spec) || Number(spec) < 60) {
      return "backgroundAgent.intervalInvalid";
    }
  }
  if (draft.triggerKind === "cron" && !spec) return "backgroundAgent.cronRequired";
  return null;
}

export function triggerInputFromDraft(draft: BackgroundAgentDraft): BackgroundAgentTriggerInput {
  if (draft.triggerKind === "manual") return { kind: "manual" };
  const spec = draft.spec.trim();
  if (draft.triggerKind === "interval") {
    return { kind: "interval", spec: Number(spec) };
  }
  if (spec.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(spec);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { kind: "cron", spec: parsed as Record<string, unknown> };
      }
    } catch {
      // Host validation reports malformed JSON with a readable error.
    }
  }
  return { kind: "cron", spec };
}

export function buildBackgroundAgentCreateInput(
  sessionId: string,
  draft: BackgroundAgentDraft,
): BackgroundAgentCreateInput {
  return {
    sessionId,
    title: draft.title.trim(),
    instructions: draft.instructions.trim(),
    trigger: triggerInputFromDraft(draft),
  };
}

export function upsertBackgroundAgent(
  agents: readonly BackgroundAgent[],
  agent: BackgroundAgent,
): BackgroundAgent[] {
  const next = agents.some((candidate) => candidate.id === agent.id)
    ? agents.map((candidate) => (candidate.id === agent.id ? agent : candidate))
    : [...agents, agent];
  return [...next].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  );
}

export function removeBackgroundAgent(
  agents: readonly BackgroundAgent[],
  id: string,
): BackgroundAgent[] {
  return agents.filter((candidate) => candidate.id !== id);
}

export async function loadBackgroundAgents(sessionId: string): Promise<BackgroundAgent[]> {
  const result = await api.listBackgroundAgents(sessionId);
  return [...(result.agents ?? [])].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  );
}

export async function createBackgroundAgentFromDraft(
  sessionId: string,
  draft: BackgroundAgentDraft,
): Promise<BackgroundAgent> {
  const result = await api.createBackgroundAgent(
    buildBackgroundAgentCreateInput(sessionId, draft),
  );
  return result.agent;
}

export async function performBackgroundAgentAction(
  agentId: string,
  action: BackgroundAgentAction,
): Promise<BackgroundAgent | null> {
  switch (action) {
    case "runNow":
      return (await api.runBackgroundAgentNow(agentId)).agent;
    case "pause":
      return (await api.pauseBackgroundAgent(agentId)).agent;
    case "resume":
      return (await api.resumeBackgroundAgent(agentId)).agent;
    case "stop":
      return (await api.stopBackgroundAgent(agentId)).agent;
    case "delete":
      await api.deleteBackgroundAgent(agentId);
      return null;
  }
}
