/**
 * Demo state resource provider: workspace environment variables.
 *
 * Tracks the `.env` file in the managed session workspace as an immutable,
 * content-hash snapshot stored under the host-supplied `storageDir`. The
 * directory snapshot still comes from directory-git; this plugin adds a
 * non-directory resource (variable assignments) on top.
 *
 * Deliberately reports variable *names* only: `delta` lists added / modified /
 * deleted keys and never a value, so previews and conflict prompts stay safe
 * to show. Restoring writes the snapshot's original bytes back.
 */
const { mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { join, dirname } = require("node:path");

const FILE_NAME = ".env";
const REF_PATTERN = /^sha256:[0-9a-f]{64}$/;
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_DELTA_KEYS = 200;

function snapshotRefFor(content) {
  const hash = createHash("sha256")
    .update(content === null ? "missing" : `present\0${content}`, "utf8")
    .digest("hex");
  return `sha256:${hash}`;
}

function snapshotPath(storageDir, snapshotRef) {
  if (!REF_PATTERN.test(String(snapshotRef ?? ""))) {
    throw new Error(`invalid env snapshotRef: ${String(snapshotRef)}`);
  }
  return join(storageDir, `${snapshotRef.slice("sha256:".length)}.json`);
}

async function readLive(workspacePath) {
  try {
    return await readFile(join(workspacePath, FILE_NAME), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeSnapshot(storageDir, snapshotRef, content) {
  await mkdir(storageDir, { recursive: true });
  await writeFile(
    snapshotPath(storageDir, snapshotRef),
    JSON.stringify(content === null ? { exists: false } : { exists: true, content }),
    "utf8",
  );
}

async function readSnapshot(storageDir, snapshotRef) {
  const raw = await readFile(snapshotPath(storageDir, snapshotRef), "utf8");
  const parsed = JSON.parse(raw);
  return parsed.exists === true ? String(parsed.content ?? "") : null;
}

/** Parse a .env file into a key -> raw-value map. Unparseable lines are ignored. */
function parseEnv(content) {
  const entries = new Map();
  if (content === null) return entries;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!KEY_PATTERN.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    entries.set(key, value);
  }
  return entries;
}

function boundedKeys(keys) {
  const sorted = keys.sort();
  if (sorted.length <= MAX_DELTA_KEYS) return { keys: sorted, truncated: false };
  return { keys: sorted.slice(0, MAX_DELTA_KEYS), truncated: true };
}

/** Compare two .env contents by variable name; values are never reported. */
function deltaFor(previousContent, nextContent) {
  const previous = parseEnv(previousContent);
  const next = parseEnv(nextContent);
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [key, value] of next) {
    if (!previous.has(key)) added.push(key);
    else if (previous.get(key) !== value) modified.push(key);
  }
  for (const key of previous.keys()) {
    if (!next.has(key)) deleted.push(key);
  }
  const a = boundedKeys(added);
  const m = boundedKeys(modified);
  const d = boundedKeys(deleted);
  const delta = { added: a.keys, modified: m.keys, deleted: d.keys };
  if (a.truncated || m.truncated || d.truncated) delta.truncated = true;
  return delta;
}

async function capture(input) {
  const live = await readLive(input.workspacePath);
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
  const changed = hasParent && parent !== live;
  return {
    managed: true,
    changed,
    snapshotRef,
    delta: hasParent ? deltaFor(parent, live) : {},
    unmanaged: { entries: [], truncated: false },
  };
}

async function diff(input) {
  const live = await readLive(input.workspacePath);
  const target = await readSnapshot(input.storageDir, input.targetSnapshotRef);
  const changed = live !== target;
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
  const path = join(input.workspacePath, FILE_NAME);
  if (target === null) {
    await rm(path, { force: true });
  } else {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, target, "utf8");
  }
  return {
    managed: true,
    changed: false,
    snapshotRef: input.targetSnapshotRef,
    delta: {},
    unmanaged: { entries: [], truncated: false },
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
