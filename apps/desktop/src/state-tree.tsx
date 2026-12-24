import React from "react";
import ReactDOM from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import {
  flattenCatalog,
  resolveLocale,
} from "@pi-desktop/i18n/locale-info";
import { en } from "@pi-desktop/i18n/locales/en";
import { loadRendererCatalog } from "./lib/renderer-catalogs";
import { StateTreeWindow } from "./features/state-tree/StateTreeWindow";
import "./styles/state-tree.css";

const params = new URLSearchParams(window.location.search);
const sessionId = params.get("sessionId");

async function initializeI18n(): Promise<void> {
  const bridge = window.piStateTree;
  let setting = "auto";
  try {
    setting = (await bridge?.getLanguage()) ?? "auto";
  } catch {
    setting = "auto";
  }
  const requested = setting && setting !== "auto" ? setting : bridge?.locale;
  const locale = resolveLocale(requested ?? navigator.language);
  const catalog = await loadRendererCatalog(locale);
  await i18n.use(initReactI18next).init({
    lng: locale,
    fallbackLng: "en",
    resources: {
      en: { translation: flattenCatalog(en as unknown as Record<string, unknown>) },
      [locale]: {
        translation: flattenCatalog(catalog as unknown as Record<string, unknown>),
      },
    },
    interpolation: { escapeValue: false },
  });
  document.documentElement.lang = locale;
  const prefersLight =
    window.matchMedia?.("(prefers-color-scheme: light)").matches ?? false;
  document.documentElement.dataset.theme = prefersLight ? "light" : "dark";
  document.documentElement.dataset.surface = "state-tree";
}

async function start(): Promise<void> {
  try {
    await initializeI18n();
  } catch (error) {
    console.error("State tree renderer language failed to load", error);
  }
  const root = document.getElementById("root");
  if (!root) throw new Error("root element missing");
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <StateTreeWindow sessionId={sessionId} />
    </React.StrictMode>,
  );
}

void start();
