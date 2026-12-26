import type { AgentEventEnvelope } from "@pi-desktop/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";

/** Mutable process handles shared by the runtime adapters and lifecycle code. */
export type RuntimeState = {
  host: HostProcess | null;
  sidecar: AgentSidecar | null;
  agentHostBridge: AgentHostBridge | null;
  /** Background runner receives events for hidden `bg-` internal sessions. */
  onBackgroundAgentEvent?: (envelope: AgentEventEnvelope) => void;
  /** Host asks the runner to poll now (immediate run or tool action). */
  wakeBackgroundAgents?: () => void;
};
