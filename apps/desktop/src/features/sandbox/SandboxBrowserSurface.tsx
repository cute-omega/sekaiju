import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  SANDBOX_BROWSER_TOOLBAR_HEIGHT,
  type SandboxBrowserState,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import {
  IconChevronLeft,
  IconChevronRight,
  IconRefresh,
  IconGlobe,
} from "../../components/icons";
import "./sandbox.css";

/**
 * Host-owned chrome for one sandbox's shared browser window. The page itself
 * lives in a sibling WebContentsView beneath this toolbar (main positions it
 * using SANDBOX_BROWSER_TOOLBAR_HEIGHT), so the address bar and the agent's
 * Browser tool always see the same page.
 */
export function SandboxBrowserSurface({ sandboxId }: { sandboxId: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<SandboxBrowserState | null>(null);
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    void api
      .getSandboxBrowserState(sandboxId)
      .then((result) => {
        if (!active) return;
        setState(result.state);
        setAddress(result.state?.url ?? "");
      })
      .catch(() => undefined);
    const unsubscribe = api.onSandboxBrowserState((next) => {
      if (!active || next.sandboxId !== sandboxId) return;
      setState(next);
      setError(null);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [sandboxId]);

  useEffect(() => {
    if (state) setAddress(state.url);
  }, [state?.url]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const raw = address.trim();
    if (!raw) return;
    try {
      setError(null);
      const result = await api.navigateSandboxBrowser(sandboxId, raw);
      setState(result.state);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const action = async (kind: "back" | "forward" | "reload") => {
    try {
      const result = await api.sandboxBrowserAction(sandboxId, kind);
      if (result.state) setState(result.state);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const loadError = error ?? state?.loadError ?? null;

  return (
    <div className="sandbox-browser-surface" data-surface="sandbox-browser">
      <header
        className="sandbox-browser-toolbar"
        style={{ height: SANDBOX_BROWSER_TOOLBAR_HEIGHT }}
      >
        <button
          type="button"
          className="sandbox-browser-nav"
          aria-label={t("sandbox.browser.back")}
          title={t("sandbox.browser.back")}
          disabled={!state?.canGoBack}
          onClick={() => void action("back")}
        >
          <IconChevronLeft size={15} />
        </button>
        <button
          type="button"
          className="sandbox-browser-nav"
          aria-label={t("sandbox.browser.forward")}
          title={t("sandbox.browser.forward")}
          disabled={!state?.canGoForward}
          onClick={() => void action("forward")}
        >
          <IconChevronRight size={15} />
        </button>
        <button
          type="button"
          className="sandbox-browser-nav"
          aria-label={t("sandbox.browser.reload")}
          title={t("sandbox.browser.reload")}
          onClick={() => void action("reload")}
        >
          <IconRefresh size={14} />
        </button>
        <form className="sandbox-browser-address" onSubmit={(event) => void submit(event)}>
          <IconGlobe size={14} aria-hidden />
          <input
            ref={inputRef}
            type="text"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            spellCheck={false}
            autoComplete="off"
            aria-label={t("sandbox.browser.address")}
            placeholder={t("sandbox.browser.addressPlaceholder")}
          />
        </form>
        <span className="sandbox-browser-title" title={state?.title || loadError || ""}>
          {loadError
            ? t("sandbox.browser.loadError", { message: loadError })
            : state?.isLoading
              ? t("sandbox.browser.loading")
              : state?.title || t("sandbox.browser.title")}
        </span>
      </header>
      <div className="sandbox-browser-page" aria-hidden />
    </div>
  );
}
