import { EventEmitter } from "node:events";

export const createdViews = [];

class FakeWebContents extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.destroyed = false;
    this.loadedUrls = [];
    this.sent = [];
    this.windowOpenHandler = null;
  }

  isDestroyed() {
    return this.destroyed;
  }

  loadURL(url) {
    this.loadedUrls.push(url);
    queueMicrotask(() => {
      if (!this.destroyed) this.emit("did-finish-load");
    });
    return Promise.resolve();
  }

  send(channel, payload) {
    this.sent.push([channel, payload]);
  }

  setWindowOpenHandler(handler) {
    this.windowOpenHandler = handler;
  }

  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("destroyed");
  }
}

export class WebContentsView {
  constructor(options) {
    this.options = options;
    this.webContents = new FakeWebContents(createdViews.length + 1);
    this.bounds = null;
    createdViews.push(this);
  }

  setBounds(bounds) {
    this.bounds = bounds;
  }
}

const sessions = new Map();
export const session = {
  fromPartition(partition) {
    if (!sessions.has(partition)) sessions.set(partition, { partition });
    return sessions.get(partition);
  },
};

export const shell = {
  openExternal: async () => undefined,
};

export function resetElectronViewStub() {
  createdViews.length = 0;
  sessions.clear();
}
