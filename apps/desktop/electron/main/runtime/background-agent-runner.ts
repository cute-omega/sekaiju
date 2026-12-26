import { IPC, type AgentEventEnvelope } from "@pi-desktop/shared";
import { SCHEDULED_POLL_MS } from "./scheduled-runner";

type Host = {
  call<T>(method: string, params?: Record<string, unknown>): Promise<T>;
};
type Invoke = (channel: string, args: readonly unknown[]) => Promise<unknown>;

type ActiveRun = {
  agentId: string;
  sessionId: string;
  reportText?: string;
  finished: boolean;
};

function errorCode(error: unknown): string {
  const candidate = error as { errorCode?: unknown; code?: unknown } | null;
  if (typeof candidate?.errorCode === "string" && candidate.errorCode) return candidate.errorCode;
  if (typeof candidate?.code === "string" && candidate.code) return candidate.code;
  return "BACKGROUND_DISPATCH_FAILED";
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2000);
}

export type BackgroundAgentRunnerOptions = {
  getHost: () => Host | null;
  invoke: Invoke;
  report: (error: unknown) => void;
  onReportQueued?: (sessionId: string) => Promise<void>;
};

/**
 * Same 30-second beat as the scheduled-task runner: poll due resident
 * background agents, start their turn through the normal `agentPrompt` path
 * (so permissions and persistence are unchanged), and finalize with the final
 * assistant text when the turn's own terminal event arrives.
 */
export function createBackgroundAgentRunner({
  getHost,
  invoke,
  report,
  onReportQueued,
}: BackgroundAgentRunnerOptions) {
  const active = new Map<string, ActiveRun>();
  const local = new Set<string>();
  let stopped = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function finalize(
    state: ActiveRun,
    status: "completed" | "error",
    code: string | undefined,
  ): Promise<void> {
    const host = getHost();
    active.delete(state.sessionId);
    if (!host) return;
    try {
      const result = await host.call<{
        queued?: boolean;
        agent?: { sessionId?: string };
      }>("backgroundAgent.finishRun", {
        id: state.agentId,
        status,
        ...(code ? { errorCode: code } : {}),
        ...(state.reportText !== undefined ? { reportText: state.reportText } : {}),
      });
      if (result?.queued && result.agent?.sessionId) {
        await onReportQueued?.(result.agent.sessionId);
      }
    } catch (error) {
      report(error);
    }
  }

  const handleEvent = (envelope: AgentEventEnvelope) => {
    const state = active.get(envelope.sessionId);
    if (!state || state.finished) return;
    const event = envelope.event;
    if (
      event.type === "message_end" &&
      event.message.role === "assistant" &&
      !envelope.parentToolCallId
    ) {
      state.reportText = event.message.content ?? "";
      return;
    }
    if (event.type === "error") {
      state.finished = true;
      void finalize(state, "error", event.error.code);
      return;
    }
    if (event.type === "agent_end") {
      state.finished = true;
      void finalize(state, "completed", undefined);
    }
  };

  async function runOne(host: Host, id: string): Promise<void> {
    const begun = await host.call<{
      agent: { id: string };
      sessionId: string;
      prompt: string;
    }>("backgroundAgent.beginRun", { id });
    const state: ActiveRun = {
      agentId: id,
      sessionId: begun.sessionId,
      finished: false,
    };
    active.set(begun.sessionId, state);
    try {
      await invoke(IPC.invoke.agentPrompt, [
        { sessionId: begun.sessionId, content: begun.prompt },
      ]);
    } catch (error) {
      if (active.get(begun.sessionId) === state) active.delete(begun.sessionId);
      const message = errorMessage(error);
      try {
        const failed = await host.call<{
          queued?: boolean;
          agent?: { sessionId?: string };
        }>("backgroundAgent.failRun", {
          id,
          errorCode: errorCode(error),
          error: message,
        });
        if (failed?.queued && failed.agent?.sessionId) {
          await onReportQueued?.(failed.agent.sessionId);
        }
      } catch (persistenceError) {
        report(
          new AggregateError(
            [error, persistenceError],
            "background agent dispatch and failure recording both failed",
          ),
        );
      }
    }
  }

  async function tick(): Promise<void> {
    if (stopped || polling) return;
    const host = getHost();
    if (!host) return;
    polling = true;
    try {
      const { ids } = await host.call<{ ids?: string[] }>("backgroundAgent.due", {});
      for (const id of ids ?? []) {
        if (stopped || getHost() !== host) break;
        if (local.has(id)) continue;
        local.add(id);
        void (async () => {
          try {
            await runOne(host, id);
          } catch (error) {
            report(error);
          } finally {
            local.delete(id);
          }
        })();
      }
    } catch (error) {
      report(error);
    } finally {
      polling = false;
    }
  }

  return {
    handleEvent,
    tick,
    wake() {
      void tick();
    },
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => void tick(), SCHEDULED_POLL_MS);
      timer.unref();
      void tick();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

export type BackgroundAgentRunner = ReturnType<typeof createBackgroundAgentRunner>;
