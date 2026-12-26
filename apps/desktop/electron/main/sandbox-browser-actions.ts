import type { WebContents } from "electron";
import type { SandboxBrowserRequest } from "@pi-desktop/shared";
import { MAX_READ_PAGE_BYTES } from "./sandbox-browser-limits";

export const SANDBOX_READ_PAGE_MAX_BYTES = MAX_READ_PAGE_BYTES;

/** Minimal CDP surface used by the shared browser actions. */
export type BrowserCdpLike = {
  screenshot(
    wc: WebContents,
    input?: { fullPage?: boolean },
  ): Promise<{ mimeType: string; data: string }>;
  evaluate(wc: WebContents, expression: string): Promise<unknown>;
  send(wc: WebContents, method: string, params?: unknown): Promise<unknown>;
};

export class BrowserActionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BrowserActionError";
    this.code = code;
  }
}

/** Normalize an address-bar or navigate-tool URL to http(s), or null. */
export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || /\s/.test(trimmed)) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const hasHostPort =
    /^(?:localhost|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+):\d+(?:[/?#]|$)/i.test(trimmed);
  const withScheme = hasScheme && !hasHostPort ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    if (hasScheme && !/^https?:\/\//i.test(trimmed)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Bound page text to 20KB (UTF-8 safe), adding a marker when cut. */
export function truncatePageText(
  text: string,
  maxBytes = SANDBOX_READ_PAGE_MAX_BYTES,
): { content: string; truncated: boolean } {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) {
    return { content: text, truncated: false };
  }
  const marker = "\n… [truncated]";
  const budget = Math.max(0, maxBytes - encoder.encode(marker).byteLength);
  let end = 0;
  let used = 0;
  for (const char of text) {
    const bytes = encoder.encode(char).byteLength;
    if (used + bytes > budget) break;
    used += bytes;
    end += char.length;
  }
  return { content: `${text.slice(0, end)}${marker}`, truncated: true };
}

function evaluatePayload(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    "truncated" in value &&
    (value as { truncated?: unknown }).truncated === true &&
    "value" in value
  ) {
    return (value as { value?: unknown }).value;
  }
  return value;
}

function throwScriptError(payload: unknown): void {
  if (!payload || typeof payload !== "object" || !("error" in payload)) return;
  const code = (payload as { error?: unknown }).error;
  if (typeof code !== "string") return;
  if (code === "NOT_FOUND") {
    throw new BrowserActionError("NOT_FOUND", "the target element was not found");
  }
  if (code === "INVALID_SELECTOR") {
    throw new BrowserActionError("INVALID_ARGUMENT", "the CSS selector is invalid");
  }
  if (code === "NOT_EDITABLE") {
    throw new BrowserActionError("INVALID_ARGUMENT", "the target element is not editable");
  }
}

function clickScript(input: { selector?: string; text?: string }): string {
  const selector = JSON.stringify(input.selector ?? null);
  const text = JSON.stringify(input.text ?? null);
  return `(() => {
    const selector = ${selector};
    const text = ${text};
    let el = null;
    if (selector !== null) {
      try {
        el = document.querySelector(selector);
      } catch (error) {
        return { error: "INVALID_SELECTOR" };
      }
    } else {
      const needle = String(text ?? "").trim().replace(/\\s+/g, " ").toLowerCase();
      const candidates = Array.from(document.querySelectorAll(
        'a,button,[role="button"],[role="link"],input[type="submit"],input[type="button"],[role="tab"],[role="menuitem"],summary,label'
      ));
      const labelOf = (node) => String(
        node.innerText || node.value || node.getAttribute("aria-label") || node.getAttribute("title") || ""
      ).trim().replace(/\\s+/g, " ").toLowerCase();
      el = candidates.find((node) => labelOf(node) === needle)
        || candidates.find((node) => labelOf(node).includes(needle));
    }
    if (!el) return { error: "NOT_FOUND" };
    el.scrollIntoView({ block: "center", inline: "center" });
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      el.click();
      return { clicked: true };
    }
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`;
}

function focusFieldScript(selector: string): string {
  return `(() => {
    let el = null;
    try {
      el = document.querySelector(${JSON.stringify(selector)});
    } catch (error) {
      return { error: "INVALID_SELECTOR" };
    }
    if (!el) return { error: "NOT_FOUND" };
    const editable = ("value" in el) || el.isContentEditable === true;
    if (!editable) return { error: "NOT_EDITABLE" };
    el.scrollIntoView({ block: "center", inline: "center" });
    el.focus();
    if ("value" in el) {
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      el.textContent = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return { ok: true };
  })()`;
}

const PAGE_EXPRESSIONS: Record<"text" | "links" | "dom", string> = {
  text: `(() => document.body ? document.body.innerText : "")()`,
  links: `(() => Array.from(document.querySelectorAll("a[href]")).map((a) => {
    const label = String(a.innerText || a.getAttribute("aria-label") || "").trim().replace(/\\s+/g, " ");
    return label ? label + "\\t" + a.href : a.href;
  }).join("\\n"))()`,
  dom: `(() => document.documentElement ? document.documentElement.outerHTML : "")()`,
};

const NAMED_KEYS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  insert: { key: "Insert", code: "Insert", vk: 45 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
};

function keyDescriptor(combo: string): {
  modifiers: number;
  key: string;
  code: string;
  vk: number;
  text?: string;
} {
  const parts = combo.split("+").map((part) => part.trim().toLowerCase()).filter(Boolean);
  let modifiers = 0;
  const keyName = parts.at(-1) ?? "";
  for (const modifier of parts.slice(0, -1)) {
    if (modifier === "alt") modifiers |= 1;
    else if (modifier === "ctrl") modifiers |= 2;
    else if (modifier === "meta") modifiers |= 4;
    else if (modifier === "shift") modifiers |= 8;
  }
  const named = NAMED_KEYS[keyName];
  if (named) {
    return {
      modifiers,
      key: named.key,
      code: named.code,
      vk: named.vk,
      ...(named.text && !(modifiers & (2 | 4)) ? { text: named.text } : {}),
    };
  }
  const fn = /^f([1-9]|1[0-9]|2[0-4])$/.exec(keyName);
  if (fn) {
    const number = Number(fn[1]);
    return { modifiers, key: `F${number}`, code: `F${number}`, vk: 111 + number };
  }
  const char = keyName.slice(0, 1);
  const upper = char.toUpperCase();
  const printable = /^[a-z0-9]$/.test(char)
    ? modifiers & 8
      ? upper
      : char
    : char;
  const code = /^[a-z]$/.test(char)
    ? `Key${upper}`
    : /^[0-9]$/.test(char)
      ? `Digit${char}`
      : "";
  return {
    modifiers,
    key: printable,
    code,
    vk: upper.charCodeAt(0),
    ...(!(modifiers & (2 | 4 | 1)) ? { text: printable } : {}),
  };
}

async function clickAction(
  cdp: BrowserCdpLike,
  wc: WebContents,
  input: { selector?: string; text?: string },
): Promise<{ url: string; title: string }> {
  const payload = evaluatePayload(await cdp.evaluate(wc, clickScript(input)));
  throwScriptError(payload);
  const record =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  if (typeof record.x === "number" && typeof record.y === "number") {
    await cdp.send(wc, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: record.x,
      y: record.y,
      button: "left",
      clickCount: 1,
    });
    await cdp.send(wc, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: record.x,
      y: record.y,
      button: "left",
      clickCount: 1,
    });
  }
  return { url: wc.getURL(), title: wc.getTitle() };
}

async function typeAction(
  cdp: BrowserCdpLike,
  wc: WebContents,
  selector: string,
  text: string,
): Promise<{ url: string; title: string }> {
  const payload = evaluatePayload(await cdp.evaluate(wc, focusFieldScript(selector)));
  throwScriptError(payload);
  await cdp.send(wc, "Input.insertText", { text });
  return { url: wc.getURL(), title: wc.getTitle() };
}

async function keyAction(
  cdp: BrowserCdpLike,
  wc: WebContents,
  combo: string,
): Promise<{ url: string; title: string }> {
  const descriptor = keyDescriptor(combo);
  const base = {
    modifiers: descriptor.modifiers,
    key: descriptor.key,
    code: descriptor.code,
    windowsVirtualKeyCode: descriptor.vk,
    nativeVirtualKeyCode: descriptor.vk,
  };
  await cdp.send(wc, "Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    ...(descriptor.text ? { text: descriptor.text } : {}),
  });
  await cdp.send(wc, "Input.dispatchKeyEvent", {
    type: "keyUp",
    ...base,
  });
  return { url: wc.getURL(), title: wc.getTitle() };
}

/** Execute one validated Browser request against the shared page. */
export async function performBrowserAction(
  cdp: BrowserCdpLike,
  wc: WebContents,
  request: SandboxBrowserRequest,
): Promise<unknown> {
  switch (request.action) {
    case "navigate": {
      const target = normalizeBrowserUrl(request.url);
      if (!target) {
        throw new BrowserActionError("INVALID_ARGUMENT", "URL must be http or https");
      }
      await wc.loadURL(target);
      return { url: wc.getURL() || target, title: wc.getTitle() };
    }
    case "back": {
      if (wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack();
      return { url: wc.getURL(), title: wc.getTitle() };
    }
    case "forward": {
      if (wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward();
      return { url: wc.getURL(), title: wc.getTitle() };
    }
    case "reload": {
      wc.reload();
      return { url: wc.getURL(), title: wc.getTitle() };
    }
    case "screenshot": {
      const shot = await cdp.screenshot(wc);
      return {
        data: shot.data,
        mimeType: shot.mimeType,
        url: wc.getURL(),
        title: wc.getTitle(),
      };
    }
    case "click":
      return clickAction(cdp, wc, {
        ...(request.selector !== undefined ? { selector: request.selector } : {}),
        ...(request.text !== undefined ? { text: request.text } : {}),
      });
    case "type":
      return typeAction(cdp, wc, request.selector, request.text);
    case "key":
      return keyAction(cdp, wc, request.combo);
    case "read_page": {
      const raw = evaluatePayload(await cdp.evaluate(wc, PAGE_EXPRESSIONS[request.format]));
      const text = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
      const { content, truncated } = truncatePageText(text);
      return { content, truncated, url: wc.getURL(), title: wc.getTitle() };
    }
  }
}
