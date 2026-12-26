import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Sandbox } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { portalToBody } from "../lib/portal-visibility";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useAppStore } from "../stores/app-store";
import { Button, Input, OverlayBackdrop, Panel, cx } from "../components/ui";
import {
  addSandbox,
  applyResetResult,
  nextSandboxName,
  replaceSandbox,
  sandboxSections,
} from "../features/sandbox/sandbox-page-state";
import {
  IconArchive,
  IconChevronRight,
  IconGlobe,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSnapshot,
} from "../components/icons";

function formatCreatedAt(value: string, locale: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  try {
    return parsed.toLocaleString(locale || undefined);
  } catch {
    return value;
  }
}

function SandboxDialog({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  useBlockingOverlay();
  const dialog = (
    <OverlayBackdrop
      className="overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          const cancel = (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>(
            "[data-dialog-cancel]",
          );
          cancel?.click();
        }
      }}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        <h2 className="sandbox-dialog-title">{title}</h2>
        {description ? <p className="sandbox-confirm-body">{description}</p> : null}
        {children}
      </div>
    </OverlayBackdrop>
  );
  return typeof document === "undefined" ? dialog : portalToBody(dialog);
}

/**
 * Sandbox workspaces page: create, open a session, open the shared browser,
 * rename, reset (two-step confirmation), and archive.
 */
export function SandboxesPage() {
  const { t, i18n } = useTranslation();
  const refreshSessions = useAppStore((s) => s.refreshSessions);
  const selectSession = useAppStore((s) => s.selectSession);
  const [sandboxes, setSandboxes] = useState<Sandbox[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [busySandboxId, setBusySandboxId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<Sandbox | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [resetTarget, setResetTarget] = useState<Sandbox | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const createInputRef = useRef<HTMLInputElement | null>(null);
  const locale = i18n.resolvedLanguage ?? i18n.language;

  const reportError = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.listSandboxes();
      setSandboxes(result.sandboxes);
      setError(null);
    } catch (cause) {
      reportError(cause);
    } finally {
      setLoading(false);
    }
  }, [reportError]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      const result = await api.createSandbox(
        nextSandboxName(
          name,
          sandboxes.length + 1,
          t("sandbox.defaultName", { count: sandboxes.length + 1 }),
        ),
      );
      setSandboxes((current) => addSandbox(current, result.sandbox));
      setName("");
      setError(null);
      createInputRef.current?.focus();
    } catch (cause) {
      reportError(cause);
    } finally {
      setCreating(false);
    }
  };

  const openSession = async (sandbox: Sandbox) => {
    if (busySandboxId) return;
    setBusySandboxId(sandbox.id);
    try {
      const result = await api.openSandboxSession({ sandboxId: sandbox.id });
      await refreshSessions();
      await selectSession(result.session.id);
    } catch (cause) {
      reportError(cause);
    } finally {
      setBusySandboxId(null);
    }
  };

  const openBrowser = async (sandbox: Sandbox) => {
    if (busySandboxId) return;
    setBusySandboxId(sandbox.id);
    try {
      await api.openSandboxBrowser(sandbox.id, sandbox.name);
      setError(null);
    } catch (cause) {
      reportError(cause);
    } finally {
      setBusySandboxId(null);
    }
  };

  const archive = async (sandbox: Sandbox) => {
    if (busySandboxId) return;
    setBusySandboxId(sandbox.id);
    try {
      const result = await api.archiveSandbox(sandbox.id);
      setSandboxes((current) => replaceSandbox(current, result.sandbox));
      if (resetTarget?.id === sandbox.id) setResetTarget(null);
      if (renameTarget?.id === sandbox.id) setRenameTarget(null);
      setError(null);
    } catch (cause) {
      reportError(cause);
    } finally {
      setBusySandboxId(null);
    }
  };

  const openRename = (sandbox: Sandbox) => {
    setRenameDraft(sandbox.name);
    setRenameTarget(sandbox);
  };

  const submitRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renameTarget || renaming) return;
    const nextName = renameDraft.trim();
    if (!nextName) return;
    setRenaming(true);
    try {
      const result = await api.renameSandbox(renameTarget.id, nextName);
      setSandboxes((current) => replaceSandbox(current, result.sandbox));
      setRenameTarget(null);
      setError(null);
    } catch (cause) {
      reportError(cause);
    } finally {
      setRenaming(false);
    }
  };

  const submitReset = async () => {
    if (!resetTarget || resetting) return;
    setResetting(true);
    try {
      const result = await api.resetSandbox(resetTarget.id, true);
      setSandboxes((current) => applyResetResult(current, result));
      setResetTarget(null);
      setError(null);
    } catch (cause) {
      reportError(cause);
    } finally {
      setResetting(false);
    }
  };

  const { active: activeSandboxes, archived: archivedSandboxes } =
    sandboxSections(sandboxes);

  const renderRow = (sandbox: Sandbox) => {
    const archived = Boolean(sandbox.archivedAt);
    const busy = busySandboxId === sandbox.id;
    return (
      <div
        key={sandbox.id}
        className={cx("sandbox-row", archived && "is-archived")}
        data-sandbox-row={sandbox.id}
        data-archived={archived ? "true" : undefined}
      >
        <span className="sandbox-row-icon" aria-hidden>
          <IconGlobe size={16} />
        </span>
        <div className="sandbox-row-body">
          <div className="sandbox-row-title">
            <span>{sandbox.name}</span>
            {archived ? (
              <span className="sandbox-row-badge">{t("sandbox.archived")}</span>
            ) : null}
          </div>
          <div className="sandbox-row-meta">
            {t("sandbox.createdAt", {
              time: formatCreatedAt(sandbox.createdAt, locale),
            })}
          </div>
        </div>
        <div className="sandbox-row-actions">
          {!archived ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="primary"
                data-action="sandbox-open-session"
                disabled={busy || Boolean(busySandboxId)}
                onClick={() => void openSession(sandbox)}
              >
                {t("sandbox.openSession")}
                <IconChevronRight size={13} />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-action="sandbox-open-browser"
                disabled={busy || Boolean(busySandboxId)}
                onClick={() => void openBrowser(sandbox)}
              >
                <IconGlobe size={13} />
                {t("sandbox.openBrowser")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-action="sandbox-rename"
                disabled={busy || Boolean(busySandboxId)}
                onClick={() => openRename(sandbox)}
              >
                <IconPencil size={13} />
                {t("sandbox.rename")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-action="sandbox-reset"
                disabled={busy || Boolean(busySandboxId)}
                onClick={() => setResetTarget(sandbox)}
              >
                <IconSnapshot size={13} />
                {t("sandbox.reset")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-action="sandbox-archive"
                disabled={busy || Boolean(busySandboxId)}
                onClick={() => void archive(sandbox)}
              >
                <IconArchive size={13} />
                {t("sandbox.archive")}
              </Button>
            </>
          ) : (
            <span className="sandbox-row-meta">{t("sandbox.archivedHint")}</span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="route-scroll">
      <div className="page-frame sandboxes-frame">
        <div className="page-header">
          <div>
            <h1 className="page-title">{t("sandbox.title")}</h1>
            <p className="dest-row-meta">{t("sandbox.description")}</p>
          </div>
        </div>

        <form className="sandbox-create" onSubmit={(event) => void create(event)}>
          <Input
            ref={createInputRef}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={80}
            placeholder={t("sandbox.createPlaceholder")}
            aria-label={t("sandbox.createPlaceholder")}
          />
          <Button type="submit" variant="primary" disabled={creating}>
            <IconPlus size={14} />
            {creating ? t("sandbox.creating") : t("sandbox.create")}
          </Button>
        </form>

        {error ? (
          <Panel className="sandbox-error">
            <p role="alert">{error}</p>
            <Button type="button" size="sm" onClick={() => void reload()}>
              <IconRefresh size={13} />
              {t("sandbox.retry")}
            </Button>
          </Panel>
        ) : null}

        {loading ? (
          <p role="status">{t("common.loading")}</p>
        ) : sandboxes.length === 0 ? (
          <Panel className="page-card page-empty">
            <h2>{t("sandbox.emptyTitle")}</h2>
            <p className="dest-row-meta">{t("sandbox.emptyBody")}</p>
          </Panel>
        ) : (
          <>
            <div className="sandbox-list">
              {activeSandboxes.map(renderRow)}
            </div>
            {archivedSandboxes.length > 0 ? (
              <>
                <h2 className="dest-section-label">{t("sandbox.archivedSection")}</h2>
                <div className="sandbox-list">
                  {archivedSandboxes.map(renderRow)}
                </div>
              </>
            ) : null}
          </>
        )}

        {renameTarget ? (
          <SandboxDialog
            title={t("sandbox.renameTitle")}
            description={t("sandbox.renameDescription")}
          >
            <form onSubmit={(event) => void submitRename(event)}>
              <label className="sandbox-confirm-body" htmlFor="sandbox-rename-input">
                {t("sandbox.renameLabel")}
              </label>
              <Input
                id="sandbox-rename-input"
                className="sandbox-dialog-input"
                value={renameDraft}
                maxLength={80}
                autoFocus
                disabled={renaming}
                onChange={(event) => setRenameDraft(event.target.value)}
              />
              <div className="session-rename-dialog-actions">
                <Button
                  type="button"
                  variant="ghost"
                  data-dialog-cancel
                  disabled={renaming}
                  onClick={() => setRenameTarget(null)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={renaming || !renameDraft.trim()}
                >
                  {renaming ? t("sandbox.renameSaving") : t("sandbox.renameSave")}
                </Button>
              </div>
            </form>
          </SandboxDialog>
        ) : null}

        {resetTarget ? (
          <SandboxDialog
            title={t("sandbox.resetTitle")}
            description={t("sandbox.resetConfirm", { name: resetTarget.name })}
          >
            <p className="sandbox-confirm-body">{t("sandbox.resetWarning")}</p>
            <div className="session-rename-dialog-actions">
              <Button
                type="button"
                variant="ghost"
                data-dialog-cancel
                disabled={resetting}
                onClick={() => setResetTarget(null)}
              >
                {t("sandbox.resetCancel")}
              </Button>
              <Button
                type="button"
                variant="primary"
                data-action="sandbox-reset-confirm"
                disabled={resetting}
                onClick={() => void submitReset()}
              >
                {resetting ? t("sandbox.resetting") : t("sandbox.resetAction")}
              </Button>
            </div>
          </SandboxDialog>
        ) : null}
      </div>
    </div>
  );
}
