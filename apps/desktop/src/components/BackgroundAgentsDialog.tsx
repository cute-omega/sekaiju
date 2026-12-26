import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BackgroundAgent, BackgroundAgentStatus } from "@pi-desktop/shared";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import {
  EMPTY_BACKGROUND_AGENT_DRAFT,
  backgroundAgentActionState,
  createBackgroundAgentFromDraft,
  loadBackgroundAgents,
  performBackgroundAgentAction,
  removeBackgroundAgent,
  upsertBackgroundAgent,
  validateBackgroundAgentDraft,
  type BackgroundAgentAction,
  type BackgroundAgentDraft,
} from "./background-agents-model";
import {
  Badge,
  Button,
  Input,
  OverlayBackdrop,
  Textarea,
  TooltipButton,
} from "./ui";
import { IconBot, IconClose, IconPause, IconPlay, IconPlus, IconSquare, IconTrash } from "./icons";
import "../styles/background-agents.css";

const POLL_MS = 8_000;

const STATUS_KEY: Record<BackgroundAgentStatus, string> = {
  idle: "backgroundAgent.statusIdle",
  running: "backgroundAgent.statusRunning",
  paused: "backgroundAgent.statusPaused",
  finished: "backgroundAgent.statusFinished",
};

const STATUS_TONE: Record<BackgroundAgentStatus, "neutral" | "success" | "warning"> = {
  idle: "neutral",
  running: "warning",
  paused: "neutral",
  finished: "success",
};

function formatMoment(value: string | null | undefined, locale: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

/** Conversation-scoped resident background agent manager. */
export function BackgroundAgentsDialog({
  sessionId,
  sessionTitle,
  onClose,
}: {
  sessionId: string;
  sessionTitle?: string;
  onClose: () => void;
}) {
  useBlockingOverlay();
  const { t, i18n } = useTranslation();
  const [agents, setAgents] = useState<BackgroundAgent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<BackgroundAgentDraft>(EMPTY_BACKGROUND_AGENT_DRAFT);
  const mounted = useRef(true);
  const revision = useRef(0);

  const refresh = useCallback(
    async (quiet = false) => {
      const request = ++revision.current;
      if (!quiet) setLoading(true);
      try {
        const next = await loadBackgroundAgents(sessionId);
        if (!mounted.current || request !== revision.current) return;
        setAgents(next);
        setError(null);
        setLoaded(true);
      } catch {
        if (!mounted.current || request !== revision.current) return;
        if (!quiet) setError(t("backgroundAgent.loadError"));
      } finally {
        if (mounted.current && request === revision.current) setLoading(false);
      }
    },
    [sessionId, t],
  );

  useEffect(() => {
    mounted.current = true;
    setAgents([]);
    setLoaded(false);
    setDraft(EMPTY_BACKGROUND_AGENT_DRAFT);
    void refresh();
    const timer = setInterval(() => void refresh(true), POLL_MS);
    return () => {
      mounted.current = false;
      revision.current += 1;
      clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !creating && !busyId) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busyId, creating, onClose]);

  const create = async () => {
    const invalid = validateBackgroundAgentDraft(draft);
    if (invalid) {
      setError(t(invalid));
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const created = await createBackgroundAgentFromDraft(sessionId, draft);
      if (!mounted.current) return;
      setAgents((current) => upsertBackgroundAgent(current, created));
      setDraft(EMPTY_BACKGROUND_AGENT_DRAFT);
      setLoaded(true);
    } catch (failure) {
      if (mounted.current) {
        setError(failure instanceof Error && failure.message ? failure.message : t("backgroundAgent.saveError"));
      }
    } finally {
      if (mounted.current) setCreating(false);
    }
  };

  const runAction = async (agent: BackgroundAgent, action: BackgroundAgentAction) => {
    if (busyId) return;
    setBusyId(agent.id);
    setError(null);
    try {
      const updated = await performBackgroundAgentAction(agent.id, action);
      if (!mounted.current) return;
      setAgents((current) =>
        updated ? upsertBackgroundAgent(current, updated) : removeBackgroundAgent(current, agent.id),
      );
    } catch (failure) {
      if (mounted.current) {
        setError(failure instanceof Error && failure.message ? failure.message : t("backgroundAgent.actionError"));
      }
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  const locale = i18n.resolvedLanguage ?? i18n.language;

  const renderAgent = (agent: BackgroundAgent) => {
    const actions = backgroundAgentActionState(agent);
    const busy = busyId === agent.id || creating;
    const lastRun = formatMoment(agent.lastRunAt, locale);
    const nextRun = formatMoment(agent.nextRunAt, locale);
    const triggerLabel =
      agent.triggerKind === "manual"
        ? t("backgroundAgent.triggerManual")
        : agent.triggerKind === "interval"
          ? `${t("backgroundAgent.triggerInterval")} · ${agent.triggerSpec ?? ""}s`
          : `${t("backgroundAgent.triggerCron")} · ${agent.triggerSpec ?? ""}`;
    return (
      <li
        key={agent.id}
        className={`background-agent-row is-${agent.status}`}
        data-background-agent-id={agent.id}
        data-status={agent.status}
      >
        <div className="background-agent-row-head">
          <strong className="background-agent-title">{agent.title}</strong>
          <Badge tone={STATUS_TONE[agent.status]}>{t(STATUS_KEY[agent.status])}</Badge>
          <span className="background-agent-runs">
            {t("backgroundAgent.runCount", { count: agent.runCount })}
          </span>
        </div>
        <p className="background-agent-instructions">{agent.instructions}</p>
        <dl className="background-agent-meta">
          <div>
            <dt>{t("backgroundAgent.triggerLabel")}</dt>
            <dd>{triggerLabel}</dd>
          </div>
          <div>
            <dt>{t("backgroundAgent.lastRun")}</dt>
            <dd>{lastRun ?? t("backgroundAgent.never")}</dd>
          </div>
          <div>
            <dt>{t("backgroundAgent.nextRun")}</dt>
            <dd>{nextRun ?? t("backgroundAgent.never")}</dd>
          </div>
        </dl>
        {agent.lastError ? (
          <p className="background-agent-error" role="status">
            <span>{t("backgroundAgent.lastError")}: </span>
            {agent.lastError}
          </p>
        ) : null}
        {agent.lastReport ? (
          <div className="background-agent-report">
            <span>{t("backgroundAgent.lastReport")}</span>
            <p>{agent.lastReport}</p>
          </div>
        ) : null}
        <div className="background-agent-actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !actions.runNow}
            onClick={() => void runAction(agent, "runNow")}
          >
            <IconPlay size={13} aria-hidden />
            {t("backgroundAgent.runNow")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !actions.pause}
            onClick={() => void runAction(agent, "pause")}
          >
            <IconPause size={13} aria-hidden />
            {t("backgroundAgent.pause")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !actions.resume}
            onClick={() => void runAction(agent, "resume")}
          >
            <IconPlay size={13} aria-hidden />
            {t("backgroundAgent.resume")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !actions.stop}
            onClick={() => void runAction(agent, "stop")}
          >
            <IconSquare size={13} aria-hidden />
            {t("backgroundAgent.stop")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !actions.delete}
            onClick={() => void runAction(agent, "delete")}
          >
            <IconTrash size={13} aria-hidden />
            {t("backgroundAgent.delete")}
          </Button>
        </div>
      </li>
    );
  };

  return (
    <OverlayBackdrop
      className="overlay background-agents-overlay"
      role="presentation"
      onClick={() => {
        if (!creating && !busyId) onClose();
      }}
    >
      <div
        className="dialog background-agents-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="background-agents-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="background-agents-dialog-head">
          <div>
            <h3 id="background-agents-dialog-title" className="background-agents-dialog-title">
              <IconBot size={17} aria-hidden />
              {t("backgroundAgent.dialogTitle")}
            </h3>
            <div className="background-agents-dialog-session">
              {sessionTitle ? `${sessionTitle} · ` : ""}
              {t("backgroundAgent.description")}
            </div>
          </div>
          <TooltipButton
            type="button"
            className="background-agents-close"
            tooltip={t("backgroundAgent.close")}
            ariaLabel={t("backgroundAgent.close")}
            disabled={creating || Boolean(busyId)}
            onClick={onClose}
          >
            <IconClose size={16} />
          </TooltipButton>
        </div>

        {error ? (
          <p className="background-agents-error" role="alert">
            {error}
          </p>
        ) : null}

        <section className="background-agents-new" aria-labelledby="background-agents-new-title">
          <h4 id="background-agents-new-title">{t("backgroundAgent.newTitle")}</h4>
          <Input
            value={draft.title}
            maxLength={80}
            placeholder={t("backgroundAgent.titlePlaceholder")}
            aria-label={t("backgroundAgent.title")}
            disabled={creating}
            onChange={(event) =>
              setDraft((current) => ({ ...current, title: event.target.value }))
            }
          />
          <Textarea
            rows={2}
            maxLength={4000}
            placeholder={t("backgroundAgent.instructionsPlaceholder")}
            aria-label={t("backgroundAgent.instructions")}
            disabled={creating}
            value={draft.instructions}
            onChange={(event) =>
              setDraft((current) => ({ ...current, instructions: event.target.value }))
            }
          />
          <div className="background-agents-trigger-options" role="group" aria-label={t("backgroundAgent.trigger")}>
            {(["manual", "interval", "cron"] as const).map((kind) => (
              <Button
                key={kind}
                type="button"
                size="sm"
                variant={draft.triggerKind === kind ? "primary" : "secondary"}
                aria-pressed={draft.triggerKind === kind}
                disabled={creating}
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    triggerKind: kind,
                    spec: kind === "manual" ? "" : current.spec,
                  }))
                }
              >
                {kind === "manual"
                  ? t("backgroundAgent.triggerManual")
                  : kind === "interval"
                    ? t("backgroundAgent.triggerInterval")
                    : t("backgroundAgent.triggerCron")}
              </Button>
            ))}
          </div>
          {draft.triggerKind !== "manual" ? (
            <Input
              value={draft.spec}
              placeholder={
                draft.triggerKind === "interval"
                  ? t("backgroundAgent.intervalPlaceholder")
                  : t("backgroundAgent.cronPlaceholder")
              }
              aria-label={t("backgroundAgent.spec")}
              disabled={creating}
              onChange={(event) =>
                setDraft((current) => ({ ...current, spec: event.target.value }))
              }
            />
          ) : null}
          <div className="background-agents-new-actions">
            <Button
              type="button"
              variant="primary"
              disabled={creating}
              onClick={() => void create()}
            >
              <IconPlus size={14} aria-hidden />
              {t("backgroundAgent.create")}
            </Button>
          </div>
        </section>

        <div className="background-agents-list-wrap">
          {loading && !loaded ? (
            <p className="background-agents-empty" role="status">
              {t("backgroundAgent.loading")}
            </p>
          ) : agents.length === 0 ? (
            <p className="background-agents-empty" role="status">
              {t("backgroundAgent.empty")}
            </p>
          ) : (
            <ul className="background-agents-list">{agents.map(renderAgent)}</ul>
          )}
        </div>
      </div>
    </OverlayBackdrop>
  );
}
