import type { TFunction } from "i18next";
import type { VoiceError, VoiceState } from "./useVoiceInput";

interface VoiceInputStatusProps {
  t: TFunction;
  state: VoiceState;
  error: VoiceError | null;
}

/** Inline readable status for local voice input and its failures. */
export function VoiceInputStatus({ t, state, error }: VoiceInputStatusProps) {
  if (error) {
    const message =
      error.code === "permission-denied"
        ? t("chat.voicePermissionDenied")
        : error.code === "model-missing"
          ? t("chat.voiceModelMissing")
          : t("chat.voiceFailed", { message: error.detail ?? "" });
    return (
      <div className="composer-voice-status is-error" role="alert">
        {message}
      </div>
    );
  }
  if (state.phase === "preparing" || state.phase === "starting" || state.phase === "listening") {
    return (
      <div className="composer-voice-status" role="status" aria-live="polite">
        {t("chat.voiceListening")}
      </div>
    );
  }
  if (state.phase === "transcribing") {
    return (
      <div className="composer-voice-status" role="status" aria-live="polite">
        {t("chat.voiceTranscribing")}
      </div>
    );
  }
  return null;
}
