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

module.exports = {
  async onLoad() {
    await pi.stateResources.registerProvider({
      id: "env",
      capture,
      diff,
      restore,
    });
  },
};
