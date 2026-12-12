import { Toolbar } from "./Toolbar";
import type { Agent } from "../../hooks/useAgent";
﻿import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { SettingsPanel } from "./SettingsPanel";
import type { StudioSettings } from "./types";
import type { SpeechState } from "../../hooks/useSpeech";

const noop = () => {};
const settings: StudioSettings = {
  provider: "openai", model: "", temperature: 0.7,
  setProvider: noop, setModel: noop, setTemperature: noop,
  keyReady: false, keyStatus: { color: "var(--warning)", label: "No key — add one" },
  voice: {
    enabled: false, supported: true, browserSupported: true, apiSupported: true,
    kokoroSupported: true, kokoroGpuSupported: true, kokoro: { status: "idle", device: null, progress: null, voices: [] }, kokoroDevice: "webgpu", kokoroVoice: "af_heart", kokoroFirstAudioMs: null,
    loadKokoro: async () => {}, setKokoroDevice: () => {}, setKokoroVoice: () => {},
    mode: "browser", apiVoice: "marin", speakingId: null, loading: false, error: null,
    autoSpeak: false, voices: [], voiceURI: null,
    setMode: noop, setApiVoice: noop, setEnabled: noop, setAutoSpeak: noop, setVoiceURI: noop, speak: noop, cancel: noop,
  } as SpeechState,
};

describe("SettingsPanel", () => {
  it.each([false, true])("shows voice settings and explicit auto-speak=%s", (enabled) => {
    const voice = { ...settings.voice, enabled, autoSpeak: enabled };
    const html = renderToStaticMarkup(<MemoryRouter><SettingsPanel {...settings} voice={voice} /></MemoryRouter>);
    expect(html).toContain('aria-label="Voice mode"');
    expect(html).toContain('Browser voice · no API key');
    expect(html).toContain('API voice · billed usage');
    expect(html).toContain('href="/profile"');
    expect(html.includes('checked=""')).toBe(enabled);
    expect(html).toContain("text-warning");
  });
  it("keeps the mode selector available when browser speech is unavailable", () => {
    const voice = { ...settings.voice, browserSupported: false, supported: false };
    const html = renderToStaticMarkup(<MemoryRouter><SettingsPanel {...settings} voice={voice} keyReady keyStatus={{ color: "var(--success)", label: "Key in vault" }} /></MemoryRouter>);
    expect(html).toContain('aria-label="Voice mode"');
    expect(html).toContain("Browser speech is unavailable");
    expect(html).toContain("Key in vault");
  });
  it("explains API usage independently of the coding provider", () => {
    const voice = { ...settings.voice, mode: "api" as const };
    const html = renderToStaticMarkup(<MemoryRouter><SettingsPanel {...settings} provider="anthropic" voice={voice} /></MemoryRouter>);
    expect(html).toContain("sends reply text to OpenAI");
    expect(html).toContain("uses your OpenAI vault key");
    expect(html).toContain("Manage voice key");
    expect(html).toContain('aria-label="API voice"');
  });
});

describe("Toolbar", () => {
  it.each([false, true])("reflects settings open=%s and the key status", (settingsOpen) => {
    const agent = { projects: [], tokensIn: 10, tokensOut: 20 } as unknown as Agent;
    const html = renderToStaticMarkup(<MemoryRouter><Toolbar agent={agent} settings={settings}
      settingsOpen={settingsOpen} setSettingsOpen={noop} onBackToConsole={noop}
      onPickProject={noop} onCreateProject={noop} onOpenApp={noop} /></MemoryRouter>);
    expect(html).toContain('aria-expanded="' + settingsOpen + '"');
    expect(html).toContain(settingsOpen ? "bg-(--accent-soft) border-accent" : "bg-transparent border-line");
    expect(html).toContain("Select project");
    expect(html).toContain("text-warning");
    expect(html.includes("Temp 0.3")).toBe(settingsOpen);
  });
});
