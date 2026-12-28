import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LegacyImportScope, LegacyImportStatus } from "@pi-desktop/shared";
import { Button, Checkbox, OverlayBackdrop, portalOverlay } from "../../components/ui";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

/** Renderer event used by the Settings section to reopen the wizard. */
export const LEGACY_IMPORT_OPEN_EVENT = "sekaiju:open-legacy-import";
/** Renderer event used to refresh the Settings section after a wizard decision. */
export const LEGACY_IMPORT_DECIDED_EVENT = "sekaiju:legacy-import-decided";

export function formatLegacyImportTime(value: string | null, language: string): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(language);
}

export type LegacyImportDialogViewProps = {
  status: LegacyImportStatus;
  selected: LegacyImportScope;
  busy: boolean;
  restarting: boolean;
  error: string | null;
  notice: string | null;
  onToggle: (key: keyof LegacyImportScope, checked: boolean) => void;
  onImport: () => void;
  onSkip: () => void;
};

/** Presentational modal body; kept separate so the choices can be rendered in tests. */
export function LegacyImportDialogView({
  status,
  selected,
  busy,
  restarting,
  error,
  notice,
  onToggle,
  onImport,
  onSkip,
}: LegacyImportDialogViewProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(busy || restarting);
  busyRef.current = busy || restarting;
  useBlockingOverlay();

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    requestAnimationFrame(() => dialogRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busyRef.current) onSkip();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled])",
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [onSkip]);

  const hasSelection = selected.legacyDataDir || selected.piConfig;
  const dialog = (
    <OverlayBackdrop
      className="overlay project-instructions-dialog-overlay legacy-import-overlay"
      role="presentation"
    >
      <div
        ref={dialogRef}
        className="dialog project-instructions-dialog legacy-import-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="legacy-import-title"
        aria-describedby="legacy-import-description"
        tabIndex={-1}
      >
        <div className="legacy-import-head">
          <h2 id="legacy-import-title" className="project-instructions-dialog-title">
            {t("settings.legacyImport.title")}
          </h2>
          <p id="legacy-import-description" className="legacy-import-description">
            {t("settings.legacyImport.description")}
          </p>
        </div>

        <div className="legacy-import-options" role="group" aria-label={t("settings.legacyImport.title")}>
          {status.legacyDataExists && status.legacyDataDir ? (
            <div className="legacy-import-option">
              <Checkbox
                checked={selected.legacyDataDir}
                disabled={busy || restarting}
                onChange={(event) => onToggle("legacyDataDir", event.target.checked)}
                label={t("settings.legacyImport.legacyDataDirLabel", { path: status.legacyDataDir })}
              />
              <p className="legacy-import-option-desc">
                {t("settings.legacyImport.legacyDataDirDesc", { destination: status.dataDir })}
              </p>
            </div>
          ) : null}
          {status.piConfigExists ? (
            <div className="legacy-import-option">
              <Checkbox
                checked={selected.piConfig}
                disabled={busy || restarting}
                onChange={(event) => onToggle("piConfig", event.target.checked)}
                label={t("settings.legacyImport.piConfigLabel")}
              />
              <p className="legacy-import-option-desc">
                {t("settings.legacyImport.piConfigDesc")}
              </p>
            </div>
          ) : null}
        </div>

        {notice ? <p className="settings-storage-message" role="status">{notice}</p> : null}
        {error ? <p className="settings-storage-message error" role="alert">{error}</p> : null}

        <div className="legacy-import-actions">
          <Button
            type="button"
            variant="secondary"
            disabled={busy || restarting}
            onClick={onSkip}
          >
            {t("settings.legacyImport.skip")}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || restarting || !hasSelection}
            onClick={onImport}
          >
            {restarting
              ? t("settings.legacyImport.restarting")
              : busy
                ? t("settings.legacyImport.importing")
                : t("settings.legacyImport.importSelected")}
          </Button>
        </div>
      </div>
    </OverlayBackdrop>
  );
  return typeof document === "undefined" ? dialog : portalOverlay(dialog);
}

/** First-launch and reopenable configuration import wizard. */
export function LegacyImportWizard() {
  const { t, i18n } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [status, setStatus] = useState<LegacyImportStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<LegacyImportScope>({
    legacyDataDir: false,
    piConfig: false,
  });
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const language = i18n.resolvedLanguage ?? i18n.language ?? "en";

  const load = useCallback(async (forceOpen: boolean) => {
    try {
      const next = await api.getLegacyImportStatus();
      setStatus(next);
      if (forceOpen || next.shouldPrompt) {
        setSelected({
          legacyDataDir: next.legacyDataExists,
          piConfig: next.piConfigExists,
        });
        setError(null);
        setNotice(null);
        setRestarting(false);
        setBusy(false);
        setOpen(true);
      }
    } catch (cause) {
      if (forceOpen) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }, []);

  useEffect(() => {
    void load(false);
    const openWizard = () => { void load(true); };
    window.addEventListener(LEGACY_IMPORT_OPEN_EVENT, openWizard);
    return () => window.removeEventListener(LEGACY_IMPORT_OPEN_EVENT, openWizard);
  }, [load]);

  const close = (decided: boolean) => {
    setOpen(false);
    setBusy(false);
    setRestarting(false);
    if (decided) window.dispatchEvent(new Event(LEGACY_IMPORT_DECIDED_EVENT));
  };

  const toggle = (key: keyof LegacyImportScope, checked: boolean) => {
    setSelected((previous) => ({ ...previous, [key]: checked }));
  };

  const skip = async () => {
    if (busy || restarting) return;
    setBusy(true);
    setError(null);
    try {
      await api.skipLegacyImport();
      close(true);
    } catch (cause) {
      setError(t("settings.legacyImport.skipFailed", {
        error: cause instanceof Error ? cause.message : String(cause),
      }));
      setBusy(false);
    }
  };

  const importSelected = async () => {
    if (busy || restarting || (!selected.legacyDataDir && !selected.piConfig)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.applyLegacyImport({ scope: selected });
      if (result.restarting) {
        setNotice(result.migration?.status === "destination-exists"
          ? t("settings.legacyImport.destinationExists")
          : t("settings.legacyImport.restarting"));
        setRestarting(true);
        return;
      }
      if (result.migration?.status === "failed" || result.piImport?.status === "failed") {
        const detail = result.migration?.error ?? result.piImport?.error ?? "";
        setError(result.migration?.status === "failed"
          ? t("settings.legacyImport.migrationFailed", { error: detail })
          : t("settings.legacyImport.importFailed", { error: detail }));
        setBusy(false);
        return;
      }
      if (result.piImport) {
        showToast(t("settings.legacyImport.importDone", {
          count: result.piImport.files,
          time: formatLegacyImportTime(result.piImport.importedAt, language),
        }), { variant: "success" });
      }
      close(true);
    } catch (cause) {
      setError(t("settings.legacyImport.importFailed", {
        error: cause instanceof Error ? cause.message : String(cause),
      }));
      setBusy(false);
    }
  };

  if (!open || !status) return null;
  return (
    <LegacyImportDialogView
      status={status}
      selected={selected}
      busy={busy}
      restarting={restarting}
      error={error}
      notice={notice}
      onToggle={toggle}
      onImport={() => void importSelected()}
      onSkip={() => void skip()}
    />
  );
}
