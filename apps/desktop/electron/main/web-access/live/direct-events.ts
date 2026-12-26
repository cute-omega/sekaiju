import type { WebAccessLiveEvent } from "@pi-desktop/shared";

type TimerHandle = ReturnType<typeof setTimeout>;

type QueuedEvent = {
  event: WebAccessLiveEvent;
  resolve: () => void;
};

type Waiter = {
  resolve: (event: WebAccessLiveEvent | null) => void;
  timer: TimerHandle | null;
};

type ConnectionState = {
  queue: QueuedEvent[];
  waiter: Waiter | null;
};

export type DirectLiveEventChannelOptions = {
  setTimer?: (handler: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
};

/**
 * Latest-only delivery channel for the same-origin HTTP transport. The browser
 * polls `GET /api/live/events`, so `send()` resolves only once the event is
 * consumed (or the subscription is cancelled); the live service uses that
 * promise to drop stale frames instead of building a backlog.
 */
export class DirectLiveEventChannel {
  private readonly connections = new Map<string, ConnectionState>();
  private readonly setTimer: (
    handler: () => void,
    ms: number,
  ) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;

  constructor(options: DirectLiveEventChannelOptions = {}) {
    this.setTimer =
      options.setTimer ??
      ((handler, ms) => {
        const timer = setTimeout(handler, ms);
        timer.unref?.();
        return timer;
      });
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  private state(connectionId: string): ConnectionState {
    let current = this.connections.get(connectionId);
    if (!current) {
      current = { queue: [], waiter: null };
      this.connections.set(connectionId, current);
    }
    return current;
  }

  private cleanupIfIdle(connectionId: string, state: ConnectionState): void {
    if (state.queue.length === 0 && !state.waiter) {
      this.connections.delete(connectionId);
    }
  }

  send(connectionId: string, event: WebAccessLiveEvent): Promise<void> {
    const state = this.state(connectionId);
    return new Promise<void>((resolve) => {
      const waiter = state.waiter;
      if (waiter) {
        state.waiter = null;
        if (waiter.timer !== null) this.clearTimer(waiter.timer);
        resolve();
        waiter.resolve(event);
        return;
      }
      state.queue.push({ event, resolve });
    });
  }

  poll(
    connectionId: string,
    waitMs: number,
  ): Promise<WebAccessLiveEvent | null> {
    const state = this.state(connectionId);
    if (state.queue.length > 0) {
      const next = state.queue.shift()!;
      next.resolve();
      this.cleanupIfIdle(connectionId, state);
      return Promise.resolve(next.event);
    }
    if (state.waiter) {
      if (state.waiter.timer !== null) this.clearTimer(state.waiter.timer);
      state.waiter.resolve(null);
      state.waiter = null;
    }
    return new Promise<WebAccessLiveEvent | null>((resolve) => {
      const waiter: Waiter = { resolve, timer: null };
      const timeout = Math.max(0, Math.min(5_000, Math.round(waitMs)));
      if (timeout > 0) {
        waiter.timer = this.setTimer(() => {
          if (state.waiter !== waiter) return;
          state.waiter = null;
          waiter.timer = null;
          waiter.resolve(null);
          this.cleanupIfIdle(connectionId, state);
        }, timeout);
      }
      state.waiter = waiter;
      if (timeout === 0) {
        state.waiter = null;
        waiter.resolve(null);
        this.cleanupIfIdle(connectionId, state);
      }
    });
  }

  cancel(connectionId: string, streamId?: string): void {
    const state = this.connections.get(connectionId);
    if (!state) return;
    if (streamId === undefined) {
      for (const queued of state.queue.splice(0)) queued.resolve();
      const waiter = state.waiter;
      state.waiter = null;
      if (waiter) {
        if (waiter.timer !== null) this.clearTimer(waiter.timer);
        waiter.resolve(null);
      }
      this.connections.delete(connectionId);
      return;
    }
    const kept: QueuedEvent[] = [];
    for (const queued of state.queue) {
      if (
        queued.event.type === "live.frame" &&
        queued.event.streamId === streamId
      ) {
        queued.resolve();
      } else {
        kept.push(queued);
      }
    }
    state.queue = kept;
    this.cleanupIfIdle(connectionId, state);
  }

  cancelAll(): void {
    for (const connectionId of [...this.connections.keys()]) {
      this.cancel(connectionId);
    }
  }
}
