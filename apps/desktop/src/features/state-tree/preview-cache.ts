import type { SessionStatePreview } from "@pi-desktop/shared";

export type StatePreviewEntry =
  | { status: "loading" }
  | { status: "ready"; preview: SessionStatePreview }
  | { status: "error"; message: string };

export type StatePreviewCache = {
  peek: (stateId: string) => StatePreviewEntry | undefined;
  ensure: (stateId: string) => Promise<SessionStatePreview | null>;
  retry: (stateId: string) => Promise<SessionStatePreview | null>;
  invalidate: (stateId?: string) => void;
  reset: () => void;
  subscribe: (listener: () => void) => () => void;
};

/**
 * Lazy, cached `session.states.preview` loader.
 *
 * - loads once per state id and shares an in-flight request;
 * - survives background session refreshes because states are immutable;
 * - bumps a per-key revision on `invalidate`/`reset`, so a late response from
 *   an invalidated request is discarded instead of overwriting current data.
 */
export function createStatePreviewCache(
  load: (stateId: string) => Promise<SessionStatePreview>,
): StatePreviewCache {
  let globalRevision = 0;
  const keyRevisions = new Map<string, number>();
  const entries = new Map<string, StatePreviewEntry>();
  const pending = new Map<string, Promise<SessionStatePreview | null>>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const tokenFor = (stateId: string) =>
    `${globalRevision}:${keyRevisions.get(stateId) ?? 0}`;

  const ensure = (stateId: string): Promise<SessionStatePreview | null> => {
    if (!stateId) return Promise.resolve(null);
    const existing = entries.get(stateId);
    if (existing?.status === "ready") return Promise.resolve(existing.preview);
    if (existing?.status === "loading") {
      return pending.get(stateId) ?? Promise.resolve(null);
    }
    if (existing?.status === "error") return Promise.resolve(null);

    const token = tokenFor(stateId);
    entries.set(stateId, { status: "loading" });
    notify();
    let request: Promise<SessionStatePreview | null> | null = null;
    request = (async () => {
      try {
        const preview = await load(stateId);
        if (token !== tokenFor(stateId)) return null;
        entries.set(stateId, { status: "ready", preview });
        return preview;
      } catch (error) {
        if (token !== tokenFor(stateId)) return null;
        entries.set(stateId, {
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      } finally {
        if (request && pending.get(stateId) === request) pending.delete(stateId);
        notify();
      }
    })();
    pending.set(stateId, request);
    return request;
  };

  const invalidate = (stateId?: string) => {
    if (stateId === undefined) {
      globalRevision += 1;
      entries.clear();
      pending.clear();
      notify();
      return;
    }
    keyRevisions.set(stateId, (keyRevisions.get(stateId) ?? 0) + 1);
    entries.delete(stateId);
    pending.delete(stateId);
    notify();
  };

  const reset = () => invalidate();
  const retry = (stateId: string) => {
    invalidate(stateId);
    return ensure(stateId);
  };

  return {
    peek: (stateId) => entries.get(stateId),
    ensure,
    retry,
    invalidate,
    reset,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
