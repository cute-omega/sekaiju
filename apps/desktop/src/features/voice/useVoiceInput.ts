/**
 * React hook managing local voice input state and Composer integration.
 *
 * Transcription stays entirely local through `@pi-desktop/voice-runtime`.
 * Permission is only checked/requested after the user clicks the microphone;
 * mounting the Composer never prompts for microphone access.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { voiceIpc } from "./voice-ipc";

export type VoicePhase =
  | "idle"
  | "preparing"
  | "ready"
  | "starting"
  | "listening"
  | "transcribing"
  | "done"
  | "error"
  | "cancelling";

export interface VoiceState {
  phase: VoicePhase;
  durationSeconds: number;
  volumeLevel: number;
  error?: string;
  result?: {
    text: string;
    speechSeconds: number;
    transcribeSeconds: number;
    language: string;
  };
}

export type VoiceErrorCode = "permission-denied" | "model-missing" | "failed";

export type VoiceError = {
  code: VoiceErrorCode;
  detail?: string;
};

type VoiceSettingsLike = {
  deviceId?: string | null;
  languages?: string[];
  chineseVariant?: string;
  modelId?: string;
};

type VoiceModelLike = {
  id?: string;
  status?: string;
  info?: { id?: string };
};

export type VoiceStartDependencies = {
  checkPermission: () => Promise<string>;
  requestPermission: () => Promise<boolean>;
  getModels: () => Promise<unknown[]>;
  start: (settings?: Record<string, unknown>) => Promise<unknown>;
};

export type VoiceStartResult =
  | { ok: true; modelId: string }
  | { ok: false; error: VoiceError };

/**
 * Resolve microphone permission and a downloaded local model, then start the
 * local recorder. Kept outside React so permission and failure paths are
 * directly testable without a DOM.
 */
export async function startVoiceInput(
  dependencies: VoiceStartDependencies,
  settings?: VoiceSettingsLike | null,
): Promise<VoiceStartResult> {
  try {
    const permission = await dependencies.checkPermission();
    if (permission === "denied") {
      return { ok: false, error: { code: "permission-denied" } };
    }
    if (permission === "undetermined") {
      const granted = await dependencies.requestPermission();
      if (!granted) return { ok: false, error: { code: "permission-denied" } };
    }

    let modelId = settings?.modelId?.trim() ?? "";
    if (!modelId) {
      const models = (await dependencies.getModels()) as VoiceModelLike[];
      const downloaded = Array.isArray(models)
        ? models.find((model) => model?.status === "downloaded" || model?.status === "loaded")
        : undefined;
      modelId = String(downloaded?.info?.id ?? downloaded?.id ?? "").trim();
      if (!modelId) return { ok: false, error: { code: "model-missing" } };
    }

    await dependencies.start({
      enabled: true,
      deviceId: settings?.deviceId ?? null,
      languages: settings?.languages?.length ? settings.languages : ["zh", "en"],
      chineseVariant: settings?.chineseVariant ?? "simplified",
      modelId,
    });
    return { ok: true, modelId };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/not downloaded|no model selected/i.test(detail)) {
      return { ok: false, error: { code: "model-missing", detail } };
    }
    return { ok: false, error: { code: "failed", detail } };
  }
}

const IDLE_STATE: VoiceState = {
  phase: "idle",
  durationSeconds: 0,
  volumeLevel: 0,
};

interface UseVoiceInputOptions {
  /** Called when local transcription completes with the resulting text. */
  onTranscriptionComplete?: (text: string) => void;
  /** Whether local voice input is available on the active surface. */
  enabled?: boolean;
  /** Legacy local voice settings (device/language/model). */
  settings?: VoiceSettingsLike | null;
}

export function useVoiceInput(options: UseVoiceInputOptions = {}) {
  const { onTranscriptionComplete, enabled = false, settings } = options;
  const [state, setState] = useState<VoiceState>(IDLE_STATE);
  const [error, setError] = useState<VoiceError | null>(null);
  const onCompleteRef = useRef(onTranscriptionComplete);
  onCompleteRef.current = onTranscriptionComplete;

  // Listen for state changes from main process. Subscribing does not touch the
  // microphone or request permission.
  useEffect(() => {
    if (!enabled) return;

    const unsubscribe = voiceIpc.onStateChanged((newState) => {
      const next = newState as VoiceState;
      setState(next);

      if (next.phase === "done" && next.result?.text?.trim()) {
        onCompleteRef.current?.(next.result.text.trim());
        setState(IDLE_STATE);
      } else if (next.phase === "error") {
        setError({ code: "failed", detail: next.error });
        setState(IDLE_STATE);
      }
    });

    return unsubscribe;
  }, [enabled]);

  const fail = useCallback((voiceError: VoiceError) => {
    setError(voiceError);
    setState({
      ...IDLE_STATE,
      phase: "error",
      ...(voiceError.detail ? { error: voiceError.detail } : {}),
    });
  }, []);

  const toggle = useCallback(async () => {
    if (!enabled) return;

    if (state.phase === "listening") {
      try {
        await voiceIpc.stop();
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        fail({ code: "failed", detail });
      }
      return;
    }
    if (
      state.phase === "starting" ||
      state.phase === "preparing" ||
      state.phase === "transcribing" ||
      state.phase === "cancelling"
    ) {
      return;
    }

    setError(null);
    setState({ phase: "preparing", durationSeconds: 0, volumeLevel: 0 });
    const result = await startVoiceInput(
      {
        checkPermission: () => voiceIpc.checkPermission(),
        requestPermission: () => voiceIpc.requestPermission(),
        getModels: () => voiceIpc.getModels(),
        start: (voiceSettings) => voiceIpc.start(voiceSettings),
      },
      settings,
    );
    if (!result.ok) {
      fail(result.error);
      return;
    }
    setState((current) =>
      current.phase === "preparing"
        ? { phase: "starting", durationSeconds: 0, volumeLevel: 0 }
        : current,
    );
  }, [enabled, fail, settings, state.phase]);

  const cancel = useCallback(() => {
    if (!enabled) return;
    void voiceIpc.cancel().catch(() => undefined);
    setError(null);
    setState(IDLE_STATE);
  }, [enabled]);

  const isActive =
    state.phase === "preparing" ||
    state.phase === "starting" ||
    state.phase === "listening" ||
    state.phase === "transcribing";

  return { state, error, toggle, cancel, isActive };
}
