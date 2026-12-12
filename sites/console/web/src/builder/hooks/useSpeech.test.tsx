// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSpeech, type SpeechState } from "./useSpeech";
import { VoiceSettings } from "../components/VoiceSettings";
import { MemoryRouter } from "react-router-dom";
import { speechChunks, stripForSpeech } from "../lib/speech-options";
import type { KokoroState } from "../lib/kokoro-client";
const localFactory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../lib/kokoro-client", () => ({ createKokoroClient: localFactory.create }));
let localState: KokoroState;
let localBusy = false;
let localChanged: ((state: KokoroState) => void) | undefined;
const emitLocal = (state: KokoroState) => { localState = state; localChanged?.(state); };
const localVoices = [{ id: "af_heart", name: "Heart", language: "American English" }, { id: "bf_emma", name: "Emma", language: "British English" }];
const localLoad = vi.fn();
const localSynthesize = vi.fn();
const localCancel = vi.fn();
const localDispose = vi.fn();

class Utterance {
  text: string;
  volume = 1;
  lang = "";
  rate = 1;
  voice: unknown;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) { this.text = text; }
}
class Source {
  buffer: unknown;
  onended: (() => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}
class AudioOutput {
  static instances: AudioOutput[] = [];
  static blockResume = false;
  state = "suspended";
  destination = {};
  sources: Source[] = [];
  resume = vi.fn(async () => { if (AudioOutput.blockResume) return new Promise<void>(() => {}); this.state = "running"; });
  suspend = vi.fn(async () => { this.state = "suspended"; });
  close = vi.fn(async () => { this.state = "closed"; });
  decodeAudioData = vi.fn(async (_bytes: ArrayBuffer) => ({ duration: 1 }));
  createBuffer = vi.fn((_channels: number, _length: number, _rate: number) => ({ copyToChannel: vi.fn() }));
  createBufferSource = vi.fn(() => { const source = new Source(); this.sources.push(source); return source; });
  constructor() { AudioOutput.instances.push(this); }
}
const native = { getVoices: vi.fn(() => [] as SpeechSynthesisVoice[]), addEventListener: vi.fn(), removeEventListener: vi.fn(), speak: vi.fn(), cancel: vi.fn() };
let root: Root;
let container: HTMLDivElement;
let speech: SpeechState;
const flush = () => act(async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); });
function Hook({ account = "one", project = "project", controls = false }: { account?: string; project?: string; controls?: boolean }) {
  speech = useSpeech(account, project);
  return controls ? <MemoryRouter><VoiceSettings speech={speech} compact /></MemoryRouter> : null;
}
function session(token = "token-one", id = "one") { localStorage.setItem("fas:session", JSON.stringify({ token, user: { id } })); }
const speechCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/v1/voice/speech"));
const cancelCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/v1/voice/speech/cancel"));
const jsonBody = (call: Parameters<typeof fetch>) => JSON.parse(String(call[1]?.body));
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const audioResponse = () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "Content-Type": "audio/wav" } });
async function apiMode() { act(() => speech.setMode("api")); await flush(); }
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear(); session();
  localState = { status: "idle", device: null, progress: null, voices: [] }; localBusy = false; localChanged = undefined;
  localLoad.mockReset().mockImplementation(async (device) => {
    localBusy = true; emitLocal({ status: "loading", device, progress: 0, voices: [] });
    localBusy = false; emitLocal({ status: "ready", device, progress: 1, voices: localVoices });
    return { device, voices: localVoices };
  });
  localSynthesize.mockReset().mockImplementation(async () => ({ audio: new Float32Array([0.1, -0.1]), sampleRate: 24000 }));
  localCancel.mockReset().mockImplementation(() => { if (localBusy) { localBusy = false; emitLocal({ status: "idle", device: null, progress: null, voices: [] }); } });
  localDispose.mockReset().mockImplementation(() => { localBusy = false; emitLocal({ status: "idle", device: null, progress: null, voices: [] }); });
  localFactory.create.mockReset().mockImplementation(({ onState }) => {
    localChanged = onState;
    return { get state() { return localState; }, get ready() { return localState.status === "ready"; }, get busy() { return localBusy; }, load: localLoad, synthesize: localSynthesize, cancel: localCancel, dispose: localDispose };
  });
  vi.stubGlobal("Worker", class {});
  Object.defineProperty(navigator, "gpu", { configurable: true, value: {} });
  AudioOutput.instances = [];
  AudioOutput.blockResume = false;
  Object.defineProperty(window, "AudioContext", { configurable: true, value: AudioOutput });
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: native });
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
  vi.stubGlobal("fetch", vi.fn(async () => audioResponse()));
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<Hook />));
});
afterEach(async () => {
  act(() => root.unmount());
  await flush(); container.remove();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  native.speak.mockClear(); native.cancel.mockClear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("selectable VibeCode speech", () => {
  it("defaults to browser voice and preserves independent account-scoped API preferences", async () => {
    expect(speech.mode).toBe("browser");
    await apiMode(); act(() => speech.setApiVoice("coral")); await flush();
    expect(localStorage.getItem("fas_voice_mode:one")).toBe("api");
    await act(async () => root.render(<Hook account="two" />));
    expect(speech.mode).toBe("browser"); expect(speech.apiVoice).toBe("marin");
    await act(async () => root.render(<Hook />));
    expect(speech.mode).toBe("api"); expect(speech.apiVoice).toBe("coral");
  });
  it("uses native speech without requesting paid audio and ignores stale completion callbacks", async () => {
    act(() => speech.speak("first", "A browser reply."));
    const first = native.speak.mock.calls.at(-1)![0] as Utterance;
    const oldEnd = first.onend!;
    act(() => speech.speak("second", "Another reply."));
    oldEnd(); await flush();
    expect(speech.speakingId).toBe("second");
    expect(fetch).not.toHaveBeenCalled();
    act(() => speech.cancel()); expect(speech.speakingId).toBeNull();
  });
  it.each(["absent", "present_undefined", "partial_polyfill"])("plays API audio with native speech %s", async (availability) => {
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: availability === "partial_polyfill" ? { speak: vi.fn() } : undefined });
    if (availability === "absent") delete (window as unknown as Record<string, unknown>).speechSynthesis;
    await apiMode();
    expect(speech.browserSupported).toBe(false); expect(speech.supported).toBe(true);
    act(() => speech.speak("api", "Hello API voice.")); await flush();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/v1/voice/speech"), expect.objectContaining({
      headers: { Authorization: "Bearer token-one", "Content-Type": "application/json" },
    }));
    expect(jsonBody(speechCalls()[0])).toEqual({ text: "Hello API voice.", voice: "marin", requestId: expect.stringMatching(requestIdPattern) });
    const output = AudioOutput.instances[0];
    expect(output.sources[0].start).toHaveBeenCalledOnce();
    act(() => output.sources[0].onended?.()); await flush();
    expect(speech.speakingId).toBeNull(); expect(output.suspend).toHaveBeenCalled();
  });
  it.each(["stop", "mode", "project", "account", "disable", "unmount", "pagehide"])("explicitly cancels pending generation on %s and never plays a late response", async (change) => {
    let finish!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url) => String(url).endsWith("/cancel") ? Promise.resolve(new Response(null, { status: 204 })) : new Promise<Response>((resolve) => { finish = resolve; })));
    await apiMode(); act(() => speech.speak("pending", "Pending voice.")); await flush();
    const request = speechCalls()[0];
    const requestId = jsonBody(request).requestId;
    const signal = (request[1] as RequestInit).signal!;
    if (change === "stop") act(() => speech.cancel());
    else if (change === "pagehide") act(() => window.dispatchEvent(new Event("pagehide")));
    else if (change === "mode") act(() => speech.setMode("browser"));
    else if (change === "project") await act(async () => root.render(<Hook project="other" />));
    else if (change === "account") { session("token-two", "two"); await act(async () => root.render(<Hook account="two" />)); }
    else if (change === "disable") act(() => speech.setEnabled(false));
    else { act(() => root.unmount()); root = createRoot(container); }
    expect(signal.aborted).toBe(true);
    expect(cancelCalls()).toHaveLength(1);
    const cancel = cancelCalls()[0];
    expect(jsonBody(cancel)).toEqual({ requestId });
    expect(cancel[1]).toMatchObject({ headers: { Authorization: "Bearer token-one", "Content-Type": "application/json" }, keepalive: true });
    expect(cancel[1]?.signal).not.toBe(signal);
    expect(cancel[1]?.signal?.aborted).toBe(false);
    finish(audioResponse()); await flush();
    act(() => speech.cancel());
    expect(cancelCalls()).toHaveLength(1);
    expect(AudioOutput.instances[0].sources).toHaveLength(0);
  });
  it("bounds explicit cancellation when the cancel network request stalls", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    await apiMode(); act(() => speech.speak("pending", "Pending voice.")); await flush();
    act(() => speech.cancel());
    const signal = cancelCalls()[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(signal?.aborted).toBe(true);
    expect(cancelCalls()).toHaveLength(1);
    expect(speech.error).toBeNull();
  });
  it("cancels an unresolved request after a network failure without retrying speech", async () => {
    vi.stubGlobal("fetch", vi.fn((url) => String(url).endsWith("/cancel") ? Promise.resolve(new Response(null, { status: 204 })) : Promise.reject(new TypeError("Network failed"))));
    await apiMode(); act(() => speech.speak("failed", "No provider text in cancellation.")); await flush();
    expect(speechCalls()).toHaveLength(1); expect(cancelCalls()).toHaveLength(1);
    expect(jsonBody(cancelCalls()[0])).toEqual({ requestId: jsonBody(speechCalls()[0]).requestId });
    expect(speech.error).toBe("Voice playback failed. Try again.");
  });
  it("does not start stale decoded audio or stop a newer message", async () => {
    await apiMode();
    let decode!: (value: { duration: number }) => void;
    act(() => speech.speak("old", "Old reply."));
    const output = AudioOutput.instances[0];
    output.decodeAudioData.mockImplementationOnce(() => new Promise((resolve) => { decode = resolve; }));
    await flush();
    act(() => speech.speak("new", "New reply.")); await flush();
    expect(output.sources).toHaveLength(1);
    decode({ duration: 1 }); await flush();
    expect(output.sources).toHaveLength(1); expect(speech.speakingId).toBe("new");
    expect(cancelCalls()).toHaveLength(0); // Both buffered responses finished generation before decoding.
  });
  it("waits for playback readiness and bounds a blocked resume before paid requests", async () => {
    vi.useFakeTimers(); await apiMode();
    AudioOutput.blockResume = true;
    act(() => speech.speak("blocked", "Do not bill this."));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(fetch).not.toHaveBeenCalled(); expect(speech.error).toContain("Tap Preview voice");
    expect(speech.speakingId).toBeNull();
  });
  it("retains an actionable missing-key error without automatic retries or browser fallback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "no_key", message: "private provider detail" }, { status: 409 })));
    await apiMode(); act(() => speech.speak("key", "Read this.")); await flush();
    expect(speech.error).toContain("OpenAI API key"); expect(speech.error).not.toContain("private provider");
    expect(fetch).toHaveBeenCalledOnce(); expect(native.speak).not.toHaveBeenCalled();
  });
  it.each([
    [429, "rate_limited", "Daily voice usage limit reached. It resets at 00:00 UTC.", "40000", "00:00 UTC"],
    [429, "voice_busy", "Another voice request is already running.", "5", "Try again in 5 seconds"],
    [504, "speech_timeout", "Voice generation timed out. Try a shorter reply.", null, "Try a shorter reply"],
  ] as const)("shows the bounded actionable %s/%s message without retrying", async (status, error, message, retryAfter, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error, message }, { status, headers: retryAfter ? { "Retry-After": retryAfter } : {} })));
    await apiMode(); act(() => speech.speak("error", "Read this.")); await flush();
    expect(speech.error).toContain(expected); expect(fetch).toHaveBeenCalledOnce();
    expect(speech.speakingId).toBeNull();
  });
  it("does not render unrecognized or HTML-like server detail", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "speech_failed", message: "<html>private upstream detail</html>" }, { status: 502 })));
    await apiMode(); act(() => speech.speak("error", "Read this.")); await flush();
    expect(speech.error).not.toContain("private upstream"); expect(speech.error).not.toContain("<html>");
  });
  it("generates the next bounded segment only after the previous audio ends", async () => {
    await apiMode();
    const text = "A sentence with several words. ".repeat(50);
    act(() => speech.speak("chunks", text)); await flush();
    expect(fetch).toHaveBeenCalledOnce();
    const output = AudioOutput.instances[0];
    act(() => output.sources[0].onended?.()); await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(jsonBody(speechCalls()[0]).requestId).not.toBe(jsonBody(speechCalls()[1]).requestId);
    act(() => speech.cancel()); await flush();
    expect(output.sources[1].stop).toHaveBeenCalledOnce(); expect(fetch).toHaveBeenCalledTimes(2);
    expect(cancelCalls()).toHaveLength(0);
  });
  it("rejects oversized paid playback before starting audio or calling the API", async () => {
    await apiMode(); act(() => speech.speak("long", "a".repeat(4001))); await flush();
    expect(speech.error).toContain("too long"); expect(fetch).not.toHaveBeenCalled();
    expect(AudioOutput.instances[0].sources).toHaveLength(0);
  });
  it("chooses API mode in settings, explicitly opts into auto-read and exposes key failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "no_key" }, { status: 409 })));
    await act(async () => root.render(<Hook controls />));
    const mode = container.querySelector<HTMLSelectElement>('[aria-label="Voice mode"]')!;
    act(() => { mode.value = "api"; mode.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(speech.mode).toBe("api");
    expect(container.textContent).toContain("Voice usage is billed by the provider");
    expect(fetch).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(speech.enabled && speech.autoSpeak).toBe(true);
    act(() => [...container.querySelectorAll("button")].find((button) => button.textContent === "Preview voice")!.click());
    await flush();
    expect(fetch).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("OpenAI API key");
    expect(container.querySelector('a[href="/profile"]')).not.toBeNull();
  });
});

describe("opt-in local Kokoro speech", () => {
  async function localMode() { act(() => speech.setMode("kokoro")); await flush(); }
  async function readyLocal() { await localMode(); await act(async () => { await speech.loadKokoro(); }); }
  it("restores local preferences without downloading and requires explicit loading", async () => {
    localStorage.setItem("fas_voice_mode:two", "kokoro");
    localStorage.setItem("fas_kokoro_device:two", "wasm");
    localStorage.setItem("fas_kokoro_voice:two", "bf_emma");
    await act(async () => root.render(<Hook account="two" controls />));
    expect(speech.mode).toBe("kokoro"); expect(speech.kokoroDevice).toBe("wasm"); expect(speech.kokoroVoice).toBe("bf_emma");
    act(() => { speech.setEnabled(true); speech.setAutoSpeak(true); }); await flush();
    expect(localFactory.create).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(speech.supported).toBe(false);
    act(() => speech.speak("not-ready", "Must not download implicitly.")); await flush();
    expect(localFactory.create).not.toHaveBeenCalled(); expect(speech.error).toContain("Load the local voice model");
    await act(async () => { await speech.loadKokoro(); });
    expect(localLoad).toHaveBeenCalledWith("wasm"); expect(speech.supported).toBe(true);
    expect(speech.kokoroVoice).toBe("bf_emma"); expect(fetch).not.toHaveBeenCalled();
  });
  it("shows explicit download progress and stops loading without a late error", async () => {
    let loaded!: (value: { device: string; voices: typeof localVoices }) => void;
    localLoad.mockImplementation((device) => {
      localBusy = true; emitLocal({ status: "loading", device, progress: 0.4, voices: [] });
      return new Promise((resolve) => { loaded = resolve; });
    });
    await act(async () => root.render(<Hook controls />)); await localMode();
    let pending!: Promise<void>;
    act(() => { pending = speech.loadKokoro(); }); await flush();
    expect(container.querySelector('progress')?.value).toBe(0.4);
    const stop = [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop voice")!;
    expect(stop.disabled).toBe(false); act(() => stop.click()); await flush();
    expect(speech.kokoro.status).toBe("idle"); expect(speech.error).toBeNull();
    loaded({ device: "webgpu", voices: localVoices }); await act(async () => { await pending; });
    expect(speech.kokoro.status).toBe("idle"); expect(speech.error).toBeNull();
  });
  it("plays bounded PCM chunks locally, exposes first-audio time and keeps the loaded model warm", async () => {
    await readyLocal();
    const beforeDispose = localDispose.mock.calls.length;
    const text = "A clear sentence with words. ".repeat(26).trim();
    act(() => speech.speak("local", text)); await flush();
    expect(localSynthesize).toHaveBeenCalledTimes(2); // One next chunk is prepared during playback.
    expect(localSynthesize.mock.calls[0][0].length).toBeLessThanOrEqual(220);
    const output = AudioOutput.instances[0];
    expect(output.createBuffer).toHaveBeenCalledWith(1, 2, 24000);
    expect(output.sources[0].start).toHaveBeenCalledOnce();
    expect(speech.kokoroFirstAudioMs).toBeGreaterThanOrEqual(0);
    let played = 0;
    while (speech.speakingId) {
      const source = output.sources[played++];
      act(() => source.onended?.()); await flush();
    }
    expect(localSynthesize.mock.calls.every(([chunk]) => chunk.length <= 300)).toBe(true);
    expect(localSynthesize.mock.calls.map(([chunk]) => chunk).join(" ")).toBe(text);
    expect(localLoad).toHaveBeenCalledOnce(); expect(localDispose).toHaveBeenCalledTimes(beforeDispose);
    expect(speech.kokoro.status).toBe("ready"); expect(fetch).not.toHaveBeenCalled();
  });
  it("prepares only the next local chunk during playback and cannot play it after Stop", async () => {
    await readyLocal();
    let generated!: (value: { audio: Float32Array; sampleRate: number }) => void;
    localSynthesize.mockImplementationOnce(async () => ({ audio: new Float32Array([0.2]), sampleRate: 24000 }))
      .mockImplementation(() => { localBusy = true; return new Promise((resolve) => { generated = resolve; }); });
    act(() => speech.speak("prefetch", "A sentence for local narration. ".repeat(15))); await flush();
    const output = AudioOutput.instances[0];
    expect(output.sources).toHaveLength(1); expect(output.sources[0].start).toHaveBeenCalledOnce();
    expect(localSynthesize).toHaveBeenCalledTimes(2);
    act(() => speech.cancel()); await flush();
    expect(output.sources[0].stop).toHaveBeenCalledOnce(); expect(localBusy).toBe(false);
    generated({ audio: new Float32Array([0.1]), sampleRate: 24000 }); await flush();
    expect(output.sources).toHaveLength(1); expect(localSynthesize).toHaveBeenCalledTimes(2);
    expect(speech.speakingId).toBeNull(); expect(fetch).not.toHaveBeenCalled();
  });
  it("handles prefetched synthesis failure after the current audio finishes", async () => {
    await readyLocal();
    localSynthesize.mockImplementationOnce(async () => ({ audio: new Float32Array([0.2]), sampleRate: 24000 }))
      .mockImplementation(async () => { throw new Error("failed local inference"); });
    act(() => speech.speak("prefetch-failed", "A sentence for local narration. ".repeat(15))); await flush();
    expect(speech.error).toBeNull();
    const output = AudioOutput.instances[0]; act(() => output.sources[0].onended?.()); await flush();
    expect(speech.error).toContain("Voice playback failed"); expect(speech.speakingId).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["stop", "mode", "project", "account"])("ignores late local PCM after %s", async (change) => {
    await readyLocal();
    let generated!: (value: { audio: Float32Array; sampleRate: number }) => void;
    localSynthesize.mockImplementation(() => { localBusy = true; return new Promise((resolve) => { generated = resolve; }); });
    act(() => speech.speak("stale", "Do not play late.")); await flush();
    if (change === "stop") act(() => speech.cancel());
    else if (change === "mode") act(() => speech.setMode("browser"));
    else if (change === "project") await act(async () => root.render(<Hook project="elsewhere" />));
    else { session("token-two", "two"); await act(async () => root.render(<Hook account="two" />)); }
    generated({ audio: new Float32Array([0.2]), sampleRate: 24000 }); await flush();
    expect(AudioOutput.instances[0].sources).toHaveLength(0);
    expect(speech.speakingId).toBeNull(); expect(fetch).not.toHaveBeenCalled();
    expect(localCancel).toHaveBeenCalled();
    if (change === "account" || change === "mode") expect(localDispose).toHaveBeenCalled();
  });
  it("checks local audio readiness before starting inference", async () => {
    await readyLocal(); vi.useFakeTimers(); AudioOutput.blockResume = true;
    act(() => speech.speak("blocked-local", "Do not use local compute yet."));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(localSynthesize).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(speech.error).toContain("Tap Preview voice"); expect(speech.kokoro.status).toBe("ready");
  });
  it("changes device explicitly, preserves voice preference and offers recoverable errors without API fallback", async () => {
    await readyLocal(); act(() => speech.setKokoroVoice("bf_emma")); await flush();
    expect(localStorage.getItem("fas_kokoro_voice:one")).toBe("bf_emma");
    act(() => speech.setKokoroDevice("wasm")); await flush();
    expect(speech.kokoro.status).toBe("idle"); expect(localLoad).toHaveBeenCalledOnce();
    expect(localStorage.getItem("fas_kokoro_device:one")).toBe("wasm");
    localLoad.mockImplementation(async () => { emitLocal({ status: "error", device: "wasm", progress: null, voices: [] }); throw new Error("runtime failure"); });
    await act(async () => { await speech.loadKokoro(); });
    expect(speech.error).toContain("could not load"); expect(fetch).not.toHaveBeenCalled(); expect(native.speak).not.toHaveBeenCalled();
  });
});

describe("speech text preparation", () => {
  it("omits code and preserves readable markdown labels", () => {
    expect(stripForSpeech("# **Ready**\n```js\nsecretCode()\n```\n[Open app](https://example.com)"))
      .toBe("Ready . code block. Open app");
  });
  it("bounds segments without breaking surrogate pairs or losing text", () => {
    const text = "Hello 😀 voice. ".repeat(260).trim();
    const chunks = speechChunks(text);
    expect(chunks[0].length).toBeLessThanOrEqual(220);
    expect(chunks.every((chunk) => chunk.length <= 1000 && !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
    expect(chunks.join(" ")).toBe(text);
  });
});
