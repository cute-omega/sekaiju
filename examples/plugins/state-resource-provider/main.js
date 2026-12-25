/**
 * Demo state resource provider.
 *
 * Tracks `notes.json` in the managed session workspace as an immutable
 * content-hash snapshot stored under the host-supplied `storageDir`. The
 * directory snapshot still comes from directory-git; this plugin demonstrates
 * a non-directory resource provider supplying capture/diff/restore callbacks.
 */
const { mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { join } = require("node:path");

const FILE_NAME = "notes.json";
const REF_PATTERN = /^sha256:[0-9a-f]{64}$/;

function snapshotRefFor(content) {
  const hash = createHash("sha256")
    .update(content === null ? "missing" : `present\0${content}`, "utf8")
    .digest("hex");
  return `sha256:${hash}`;
}

function snapshotPath(storageDir, snapshotRef) {
  if (!REF_PATTERN.test(String(snapshotRef ?? ""))) {
    throw new Error(`invalid notes snapshotRef: ${String(snapshotRef)}`);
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

function deltaFor(previous, next) {
  if (previous === next) return {};
  if (previous === null) return { added: [FILE_NAME] };
  if (next === null) return { deleted: [FILE_NAME] };
  return { modified: [FILE_NAME] };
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
      id: "notes",
      capture,
      diff,
      restore,
    });
  },
};
