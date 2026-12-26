import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

async function loadVoiceModules() {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const voice = await server.ssrLoadModule("/src/features/voice/useVoiceInput.ts");
  const { VoiceMicButton } = await server.ssrLoadModule("/src/features/voice/VoiceMicButton.tsx");
  const { VoiceInputStatus } = await server.ssrLoadModule("/src/features/voice/VoiceInputStatus.tsx");
  return { server, voice, VoiceMicButton, VoiceInputStatus };
}

test("local voice start checks permission only on click and selects a downloaded model", async () => {
  const { server, voice } = await loadVoiceModules();
  try {
    const calls = [];
    const result = await voice.startVoiceInput({
      checkPermission: async () => { calls.push("check"); return "granted"; },
      requestPermission: async () => { calls.push("request"); return true; },
      getModels: async () => {
        calls.push("models");
        return [
          { id: "whisper-small", status: "not-downloaded" },
          { id: "whisper-large-v3-turbo", status: "downloaded" },
        ];
      },
      start: async (settings) => { calls.push(["start", settings]); },
    }, undefined);
    assert.deepEqual(result, { ok: true, modelId: "whisper-large-v3-turbo" });
    assert.deepEqual(calls.map((entry) => Array.isArray(entry) ? entry[0] : entry), ["check", "models", "start"]);
    const startedWith = calls.find((entry) => Array.isArray(entry))[1];
    assert.equal(startedWith.modelId, "whisper-large-v3-turbo");
    assert.equal(startedWith.enabled, true);
    assert.deepEqual(startedWith.languages, ["zh", "en"]);
  } finally {
    await server.close();
  }
});

test("local voice reports permission and missing-model failures without starting", async () => {
  const { server, voice } = await loadVoiceModules();
  try {
    let started = false;
    const base = {
      getModels: async () => [],
      start: async () => { started = true; },
    };
    const denied = await voice.startVoiceInput({
      ...base,
      checkPermission: async () => "denied",
      requestPermission: async () => { throw new Error("must not request after denial"); },
    });
    assert.deepEqual(denied, { ok: false, error: { code: "permission-denied" } });

    let requested = 0;
    const refused = await voice.startVoiceInput({
      ...base,
      checkPermission: async () => "undetermined",
      requestPermission: async () => { requested += 1; return false; },
    });
    assert.equal(requested, 1);
    assert.deepEqual(refused, { ok: false, error: { code: "permission-denied" } });

    const missing = await voice.startVoiceInput({
      ...base,
      checkPermission: async () => "granted",
      requestPermission: async () => true,
    });
    assert.deepEqual(missing, { ok: false, error: { code: "model-missing" } });

    const failed = await voice.startVoiceInput({
      ...base,
      checkPermission: async () => "granted",
      requestPermission: async () => true,
      getModels: async () => [{ id: "whisper-small", status: "downloaded" }],
      start: async () => { throw new Error("microphone unavailable"); },
    }, undefined);
    assert.deepEqual(failed, { ok: false, error: { code: "failed", detail: "microphone unavailable" } });
    assert.equal(started, false);
  } finally {
    await server.close();
  }
});

test("microphone button and status surface listening and readable failures", async () => {
  const { server, VoiceMicButton, VoiceInputStatus } = await loadVoiceModules();
  try {
    const t = (key, options) => options?.message ? `${key}:${options.message}` : key;
    const button = renderToStaticMarkup(createElement(VoiceMicButton, {
      t,
      phase: "listening",
      disabled: false,
      onToggle: () => {},
      onCancel: () => {},
    }));
    assert.match(button, /voice-mic-button/);
    assert.match(button, /is-active/);
    assert.match(button, /aria-pressed="true"/);
    assert.match(button, /aria-label="chat\.voiceStop"/);

    const listening = renderToStaticMarkup(createElement(VoiceInputStatus, {
      t,
      state: { phase: "listening", durationSeconds: 1, volumeLevel: 0.2 },
      error: null,
    }));
    assert.match(listening, /chat\.voiceListening/);

    const denied = renderToStaticMarkup(createElement(VoiceInputStatus, {
      t,
      state: { phase: "idle", durationSeconds: 0, volumeLevel: 0 },
      error: { code: "permission-denied" },
    }));
    assert.match(denied, /role="alert"/);
    assert.match(denied, /chat\.voicePermissionDenied/);

    const failed = renderToStaticMarkup(createElement(VoiceInputStatus, {
      t,
      state: { phase: "error", durationSeconds: 0, volumeLevel: 0 },
      error: { code: "failed", detail: "no microphone" },
    }));
    assert.match(failed, /chat\.voiceFailed:no microphone/);
  } finally {
    await server.close();
  }
});

test("mounting the voice hook never requests permission before the first click", async () => {
  const hookSource = await readFile(
    new URL("../src/features/voice/useVoiceInput.ts", import.meta.url),
    "utf8",
  );
  const effectStart = hookSource.indexOf("useEffect(() => {");
  const effectEnd = hookSource.indexOf("}, [enabled]);", effectStart);
  assert.ok(effectStart >= 0 && effectEnd > effectStart);
  const effectBody = hookSource.slice(effectStart, effectEnd);
  assert.match(effectBody, /onStateChanged/);
  assert.doesNotMatch(effectBody, /checkPermission|requestPermission|voiceIpc\.start/);

  const composerSource = await readFile(
    new URL("../src/components/Composer.tsx", import.meta.url),
    "utf8",
  );
  const voiceStart = composerSource.indexOf("const voiceInput = useVoiceInput");
  assert.ok(voiceStart >= 0);
  const voiceBlock = composerSource.slice(voiceStart, voiceStart + 900);
  assert.match(voiceBlock, /onTranscriptionComplete/);
  assert.match(voiceBlock, /sendPrompt\(/);
});
