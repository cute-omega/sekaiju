/**
 * Demo state resource provider: session environment overlay.
 *
 * The host stores a per-session overlay owned by this provider and applies it
 * to Bash child environments. This plugin snapshots the overlay entries from
 * `input.environment`, reports drift using variable names only, and returns
 * the target snapshot's entries on restore so the host replaces this provider's
 * overlay in one transaction. It never reads or writes a workspace `.env` file.
 */
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { join } = require("node:path");

const REF_PATTERN = /^sha256:[0-9a-f]{64}$/;
const MAX_DELTA_NAMES = 200;

function normalizeEntries(entries) {
  const map = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.name !== "string" || !entry.name) continue;
    map.set(entry.name, entry.value === null ? null : String(entry.value));
  }
  return map;
}

/** Canonical JSON: entries sorted by variable name, values may be string or null. */
function sortedEntries(map) {
  return [...map.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => ({ name, value: map.get(name) }));
}

function canonicalJson(map) {
  return JSON.stringify(sortedEntries(map));
}

function snapshotRefFor(map) {
  const hash = createHash("sha256").update(canonicalJson(map), "utf8").digest("hex");
  return `sha256:${hash}`;
}

function snapshotPath(storageDir, snapshotRef) {
  if (!REF_PATTERN.test(String(snapshotRef ?? ""))) {
    throw new Error(`invalid environment snapshotRef: ${String(snapshotRef)}`);
  }
  return join(storageDir, `${snapshotRef.slice("sha256:".length)}.json`);
}

async function writeSnapshot(storageDir, snapshotRef, map) {
  await mkdir(storageDir, { recursive: true });
  await writeFile(snapshotPath(storageDir, snapshotRef), canonicalJson(map), "utf8");
}

async function readSnapshot(storageDir, snapshotRef) {
  const raw = await readFile(snapshotPath(storageDir, snapshotRef), "utf8");
  const parsed = JSON.parse(raw);
  return normalizeEntries(parsed);
}

function boundedNames(names) {
  const sorted = [...names].sort();
  if (sorted.length <= MAX_DELTA_NAMES) return { names: sorted, truncated: false };
  return { names: sorted.slice(0, MAX_DELTA_NAMES), truncated: true };
}

/** Compare overlay entries by variable name; values and null semantics never leave delta. */
function deltaFor(previous, next) {
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [name, value] of next) {
    if (!previous.has(name)) added.push(name);
    else if (previous.get(name) !== value) modified.push(name);
  }
  for (const name of previous.keys()) {
    if (!next.has(name)) deleted.push(name);
  }
  const a = boundedNames(added);
  const m = boundedNames(modified);
  const d = boundedNames(deleted);
  const delta = { added: a.names, modified: m.names, deleted: d.names };
  if (a.truncated || m.truncated || d.truncated) delta.truncated = true;
  return delta;
}

async function capture(input) {
  const live = normalizeEntries(input.environment);
  const snapshotRef = snapshotRefFor(live);
  await writeSnapshot(input.storageDir, snapshotRef, live);
  let parent = null;
  let hasParent = false;
  if (input.parentSnapshotRef) {
    try {
      parent = await readSnapshot(input.storageDir, input.parentSnapshotRef);
      hasParent = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const changed = hasParent && canonicalJson(parent) !== canonicalJson(live);
  return {
    managed: true,
    changed,
    snapshotRef,
    delta: hasParent && changed ? deltaFor(parent, live) : {},
    unmanaged: { entries: [], truncated: false },
  };
}

async function diff(input) {
  const live = normalizeEntries(input.environment);
  const target = await readSnapshot(input.storageDir, input.targetSnapshotRef);
  const changed = canonicalJson(live) !== canonicalJson(target);
  return {
    managed: true,
    changed,
    snapshotRef: input.targetSnapshotRef,
    delta: changed ? deltaFor(target, live) : {},
    unmanaged: { entries: [], truncated: false },
  };
}

async function restore(input) {
  const target = await readSnapshot(input.storageDir, input.targetSnapshotRef);
  return {
    managed: true,
    changed: false,
    snapshotRef: input.targetSnapshotRef,
    environment: sortedEntries(target),
  };
}

const PROVIDER_ID = "env";

function isZhLocale(locale) {
  return String(locale ?? "").toLowerCase().startsWith("zh");
}

async function sessionEnvironmentEntries() {
  return pi.stateResources.getEnvironment(PROVIDER_ID);
}

function sortedOverlayMap(entries) {
  const map = new Map();
  for (const entry of entries) map.set(entry.name, entry.value);
  return map;
}

async function writeOverlayMap(map) {
  const entries = [...map.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => ({ name, value: map.get(name) }));
  await pi.stateResources.setEnvironment(PROVIDER_ID, entries);
  return entries.map((entry) => entry.name);
}

async function onLoad() {
  await pi.stateResources.registerProvider({
    id: PROVIDER_ID,
    capture,
    diff,
    restore,
  });

  const locale = await pi.app.getLocale().catch(() => "en");
  const zh = isZhLocale(locale);

  await pi.commands.register({
    id: "env.clear",
    title: zh ? "会话环境：清空覆盖层" : "Session environment: Clear overlay",
    keywords: ["env", "environment", "clear", "环境"],
    category: zh ? "会话环境" : "Session environment",
    run: async () => {
      try {
        await pi.stateResources.setEnvironment(PROVIDER_ID, []);
        await pi.ui.showToast(zh ? "已清空本插件的会话环境覆盖层" : "Session environment overlay cleared");
      } catch (error) {
        await pi.ui.showToast(String(error?.message ?? error), "error");
      }
    },
  });

  await pi.commands.register({
    id: "env.show",
    title: zh ? "会话环境：查看覆盖层" : "Session environment: Show overlay",
    keywords: ["env", "environment", "show", "list", "环境"],
    category: zh ? "会话环境" : "Session environment",
    run: async () => {
      try {
        const entries = await sessionEnvironmentEntries();
        if (entries.length === 0) {
          await pi.ui.showToast(zh ? "会话环境覆盖层为空" : "Session environment overlay is empty");
          return;
        }
        const names = entries.map((entry) => entry.name).join(", ");
        await pi.ui.showToast(names);
      } catch (error) {
        await pi.ui.showToast(String(error?.message ?? error), "error");
      }
    },
  });

  await pi.agent.registerTool({
    name: "session_env",
    description:
      "List, set, or unset variables in this plugin's session environment overlay. list never returns values; set/unset return variable names.",
    risk: "medium",
    planSafeActions: ["list"],
    schema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "set", "unset"],
          description: "Overlay action to perform",
        },
        name: {
          type: "string",
          description: "Variable name for set/unset",
        },
        value: {
          type: "string",
          description: "Variable value for set (use unset to remove)",
        },
      },
      required: ["action"],
    },
    execute: async (args, ctx) => {
      const sessionId = typeof ctx?.sessionId === "string" ? ctx.sessionId.trim() : "";
      if (!sessionId) {
        return {
          ok: false,
          error: "session_env requires an active session (missing sessionId)",
        };
      }
      const action = String(args?.action ?? "");
      const current = await sessionEnvironmentEntries();
      const map = sortedOverlayMap(current);
      if (action === "list") {
        return {
          ok: true,
          action,
          entries: [...map.keys()]
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
            .map((name) => ({
              name,
              status: map.get(name) === null ? "unset" : "set",
            })),
        };
      }
      if (action === "set") {
        const name = typeof args?.name === "string" ? args.name.trim() : "";
        if (!name) {
          return { ok: false, error: "session_env set requires name" };
        }
        if (typeof args?.value !== "string") {
          return { ok: false, error: "session_env set requires a string value" };
        }
        map.set(name, args.value);
        const names = await writeOverlayMap(map);
        return { ok: true, action, names };
      }
      if (action === "unset") {
        const name = typeof args?.name === "string" ? args.name.trim() : "";
        if (!name) {
          return { ok: false, error: "session_env unset requires name" };
        }
        map.set(name, null);
        const names = await writeOverlayMap(map);
        return { ok: true, action, names };
      }
      return {
        ok: false,
        error: "session_env action must be list, set, or unset",
      };
    },
  });
}

async function onUnload() {
  await pi.agent.unregisterTool("session_env");
  await pi.commands.unregister("env.clear");
  await pi.commands.unregister("env.show");
  await pi.stateResources.unregisterProvider(PROVIDER_ID);
}

module.exports = {
  onLoad,
  onUnload,
};
