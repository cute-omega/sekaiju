import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  MEMORY_KINDS,
  normalizeMemorySettings,
  type AppSettings,
  type MemoryEntry,
  type MemoryKind,
  type MemoryScope,
} from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import {
  Badge,
  Button,
  Checkbox,
  SegmentedControl,
  SettingsToggle,
  Textarea,
} from "../ui";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import {
  addMemoryEntry,
  deleteMemoryEntry,
  editMemoryEntry,
  loadMemoryGroups,
  removeMemoryEntry,
  setMemoryPinned,
  upsertMemoryEntry,
  type MemoryGroups,
  type NewMemoryDraft,
} from "./memory-settings-model";

const EMPTY_GROUPS: MemoryGroups = { global: [], project: [] };

function sourceLabelKey(source: string | null): string {
  if (source === "agent") return "settings.memory.sourceAgent";
  if (source === "user") return "settings.memory.sourceUser";
  return "settings.memory.sourceUnknown";
}

export function MemorySettingsSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const projectPath = useAppStore((state) => state.workspace?.path ?? null);
  const saved = normalizeMemorySettings(settings.memory);
  const [groups, setGroups] = useState<MemoryGroups>(EMPTY_GROUPS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [draft, setDraft] = useState<NewMemoryDraft>({
    text: "",
    kind: "fact",
    scope: "global",
    pinned: false,
  });
  const mounted = useRef(true);
  const requestGeneration = useRef(0);
  const operationGeneration = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestGeneration.current += 1;
      operationGeneration.current += 1;
    };
  }, []);

  useEffect(() => {
    setDraft((current) => ({
      ...current,
      scope: projectPath ? "project" : "global",
    }));
  }, [projectPath]);

  const refresh = useCallback(async () => {
    const generation = ++requestGeneration.current;
    setLoading(true);
    setError(null);
    try {
      const next = await loadMemoryGroups(projectPath);
      if (!mounted.current || generation !== requestGeneration.current) return;
      setGroups(next);
    } catch {
      if (mounted.current && generation === requestGeneration.current) {
        setError(t("settings.memory.loadError"));
      }
    } finally {
      if (mounted.current && generation === requestGeneration.current) {
        setLoading(false);
      }
    }
  }, [projectPath, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runOperation = async (
    key: string,
    operation: () => Promise<void>,
    errorKey: string,
  ) => {
    const generation = ++operationGeneration.current;
    setBusyKey(key);
    setError(null);
    try {
      await operation();
    } catch {
      if (mounted.current && generation === operationGeneration.current) {
        setError(t(errorKey));
      }
    } finally {
      if (mounted.current && generation === operationGeneration.current) {
        setBusyKey(null);
      }
    }
  };

  const toggleEnabled = async () => {
    setError(null);
    try {
      await saveSettings({ memory: { enabled: !saved.enabled } });
    } catch {
      setError(t("settings.memory.saveError"));
    }
  };

  const beginEdit = (entry: MemoryEntry) => {
    setEditing({ id: entry.id, text: entry.text });
    setError(null);
  };

  const saveEdit = (entry: MemoryEntry) => {
    const text = editing?.text.trim() ?? "";
    if (!text) {
      setError(t("settings.memory.textRequired"));
      return;
    }
    void runOperation(
      `edit:${entry.id}`,
      async () => {
        const updated = await editMemoryEntry(entry.id, text);
        if (!mounted.current) return;
        setGroups((current) => upsertMemoryEntry(current, updated));
        setEditing(null);
      },
      "settings.memory.updateError",
    );
  };

  const removeEntry = (entry: MemoryEntry) => {
    void runOperation(
      `delete:${entry.id}`,
      async () => {
        const id = await deleteMemoryEntry(entry.id);
        if (!mounted.current) return;
        setGroups((current) => removeMemoryEntry(current, id));
        if (editing?.id === id) setEditing(null);
      },
      "settings.memory.deleteError",
    );
  };

  const togglePin = (entry: MemoryEntry) => {
    void runOperation(
      `pin:${entry.id}`,
      async () => {
        const updated = await setMemoryPinned(entry.id, !entry.pinned);
        if (!mounted.current) return;
        setGroups((current) => upsertMemoryEntry(current, updated));
      },
      "settings.memory.updateError",
    );
  };

  const addEntry = () => {
    const text = draft.text.trim();
    if (!text) {
      setError(t("settings.memory.textRequired"));
      return;
    }
    void runOperation(
      "new",
      async () => {
        const entry = await addMemoryEntry(projectPath, draft);
        if (!mounted.current) return;
        setGroups((current) => upsertMemoryEntry(current, entry));
        setDraft((current) => ({ ...current, text: "", pinned: false }));
      },
      "settings.memory.saveError",
    );
  };

  const formatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.resolvedLanguage ?? undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }),
    [i18n.resolvedLanguage],
  );

  const renderEntry = (entry: MemoryEntry) => {
    const isEditing = editing?.id === entry.id;
    const busy = busyKey === `edit:${entry.id}` || busyKey === `delete:${entry.id}` || busyKey === `pin:${entry.id}`;
    return (
      <li key={entry.id} className="settings-memory-entry" data-memory-id={entry.id}>
        <div className="settings-memory-entry-head">
          <Badge>{t(`settings.memory.kinds.${entry.kind}`)}</Badge>
          {entry.pinned ? <Badge tone="success">{t("settings.memory.pinned")}</Badge> : null}
          <span className="settings-memory-meta">
            {t(sourceLabelKey(entry.source))} · {formatter.format(new Date(entry.updatedAt))}
          </span>
        </div>
        {isEditing ? (
          <Textarea
            className="settings-memory-edit-input"
            rows={2}
            maxLength={2000}
            aria-label={t("settings.memory.edit")}
            value={editing.text}
            disabled={busy}
            onChange={(event) =>
              setEditing({ id: entry.id, text: event.target.value })
            }
          />
        ) : (
          <p className="settings-memory-entry-text">{entry.text}</p>
        )}
        <div className="settings-memory-entry-actions">
          {isEditing ? (
            <>
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => saveEdit(entry)}
              >
                {t("settings.memory.save")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setEditing(null)}
              >
                {t("settings.memory.cancel")}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => togglePin(entry)}
              >
                {t(entry.pinned ? "settings.memory.unpin" : "settings.memory.pin")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => beginEdit(entry)}
              >
                {t("settings.memory.edit")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => removeEntry(entry)}
              >
                {t("settings.memory.delete")}
              </Button>
            </>
          )}
        </div>
      </li>
    );
  };

  const renderGroup = (
    scope: "global" | "project",
    entries: readonly MemoryEntry[],
  ) => (
    <div className="settings-memory-group" data-memory-group={scope}>
      <h4 className="settings-memory-group-title">
        {t(scope === "global" ? "settings.memory.globalGroup" : "settings.memory.projectGroup")}
      </h4>
      {scope === "project" && !projectPath ? (
        <p className="settings-memory-empty" role="status">{t("settings.memory.noProject")}</p>
      ) : loading ? (
        <p className="settings-memory-empty" role="status">{t("settings.memory.loading")}</p>
      ) : entries.length === 0 ? (
        <p className="settings-memory-empty" role="status">
          {t(scope === "global" ? "settings.memory.emptyGlobal" : "settings.memory.emptyProject")}
        </p>
      ) : (
        <ul className="settings-memory-list">
          {entries.map(renderEntry)}
        </ul>
      )}
    </div>
  );

  const scopeOptions: Array<{ value: MemoryScope; label: string }> = [
    { value: "global", label: t("settings.memory.scopeGlobal") },
    ...(projectPath
      ? [{ value: "project" as const, label: t("settings.memory.scopeProject") }]
      : []),
  ];

  return (
    <SettingsCard
      title={t("settings.memory.title")}
      description={t("settings.memory.description")}
    >
      <SettingsRow
        title={t("settings.memory.enable")}
        description={t("settings.memory.enableDesc")}
      >
        <SettingsToggle
          checked={saved.enabled}
          label={t("settings.memory.enable")}
          onChange={() => void toggleEnabled()}
        />
      </SettingsRow>
      {error ? <p className="settings-memory-error" role="alert">{error}</p> : null}
      <div className="settings-memory-groups">
        {renderGroup("global", groups.global)}
        {renderGroup("project", groups.project)}
      </div>
      <div className="settings-memory-add">
        <h4 className="settings-memory-group-title">{t("settings.memory.newTitle")}</h4>
        <div className="settings-memory-add-controls">
          <SegmentedControl
            value={draft.scope}
            onChange={(value) => setDraft((current) => ({ ...current, scope: value }))}
            options={scopeOptions}
            label={t("settings.memory.scope")}
          />
          <SettingsMenuSelect
            value={draft.kind}
            onChange={(value) => setDraft((current) => ({ ...current, kind: value as MemoryKind }))}
            options={MEMORY_KINDS.map((kind) => ({
              id: kind,
              label: t(`settings.memory.kinds.${kind}`),
            }))}
            label={t("settings.memory.kind")}
          />
          <Checkbox
            label={t("settings.memory.pinned")}
            checked={draft.pinned}
            onChange={(event) => setDraft((current) => ({ ...current, pinned: event.target.checked }))}
          />
        </div>
        <Textarea
          rows={2}
          maxLength={2000}
          placeholder={t("settings.memory.newPlaceholder")}
          aria-label={t("settings.memory.newPlaceholder")}
          value={draft.text}
          onChange={(event) => setDraft((current) => ({ ...current, text: event.target.value }))}
        />
        <div className="settings-memory-add-actions">
          <Button
            variant="primary"
            size="sm"
            disabled={busyKey === "new"}
            onClick={() => addEntry()}
          >
            {t("settings.memory.add")}
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}
