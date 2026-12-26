/** Host-owned resident background agents (schema v31). */

export type BackgroundAgentStatus = "idle" | "running" | "paused" | "finished";
export type BackgroundAgentTriggerKind = "manual" | "interval" | "cron";

/** Accepted trigger input. `spec` is seconds for interval, or a cron
 * expression / schedule object (or its JSON string) for cron. */
export type BackgroundAgentTriggerInput = {
  kind: BackgroundAgentTriggerKind;
  spec?: string | number | Record<string, unknown> | null;
};

export type BackgroundAgent = {
  id: string;
  sessionId: string;
  internalSessionId: string;
  title: string;
  instructions: string;
  triggerKind: BackgroundAgentTriggerKind;
  triggerSpec?: string | null;
  status: BackgroundAgentStatus;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  lastError?: string | null;
  lastReport?: string | null;
  runCount: number;
};

export type BackgroundAgentCreateInput = {
  sessionId: string;
  title: string;
  instructions: string;
  trigger: BackgroundAgentTriggerInput;
};

export type BackgroundAgentUpdateInput = {
  id: string;
  title?: string;
  instructions?: string;
  trigger?: BackgroundAgentTriggerInput;
};
