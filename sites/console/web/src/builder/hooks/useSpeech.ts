import { useCallback, useEffect, useRef, useState } from "react";
import { API_URL, authHeaders, getSession } from "../lib/api";
import { API_VOICES, DEFAULT_API_VOICE, MAX_API_SPEECH_CHARACTERS, MAX_API_SPEECH_CHUNKS, speechChunks, stripForSpeech, type ApiVoice, type SpeechMode } from "../lib/speech-options";

const ENABLED_KEY = "fas_voice_enabled";
const VOICE_KEY = "fas_voice_uri";
const AUTOSPEAK_KEY = "fas_voice_autospeak";
const modeKey = (account: string | null) => `fas_voice_mode:${account ?? "signed-out"}`;
const apiVoiceKey = (account: string | null) => `fas_api_voice:${account ?? "signed-out"}`;
const stored = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const persist = (key: string, value: string | null) => { try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* Preferences still work without storage. */ } };
const currentToken = () => { try { return getSession()?.token ?? null; } catch { return null; } };

export function isSpeechSupported(): boolean {
  if (typeof window === "undefined") return false;
  const synth = window.speechSynthesis;
  return typeof synth?.speak === "function" && typeof synth.cancel === "function" && typeof synth.getVoices === "function" && typeof window.SpeechSynthesisUtterance === "function";
}
function audioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  const Constructor = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return typeof Constructor === "function" ? Constructor : undefined;
}
function apiVoice(account: string | null): ApiVoice {
  const value = stored(apiVoiceKey(account));
  return API_VOICES.includes(value as ApiVoice) ? value as ApiVoice : DEFAULT_API_VOICE;
}
interface Playback {
  id: string;
  token: string | null;
  account: string | null;
  scope: string | null;
  abort: AbortController;
  requestId?: string;
  source?: AudioBufferSourceNode;
  utterance?: SpeechSynthesisUtterance;
  finish?: () => void;
}
export interface SpeechState {
  enabled: boolean;
  supported: boolean;
  browserSupported: boolean;
  apiSupported: boolean;
  mode: SpeechMode;
  apiVoice: ApiVoice;
  speakingId: string | null;
  loading: boolean;
  error: string | null;
  autoSpeak: boolean;
  voices: SpeechSynthesisVoice[];
  voiceURI: string | null;
  setMode: (mode: SpeechMode) => void;
  setApiVoice: (voice: string) => void;
  setEnabled: (v: boolean) => void;
  setAutoSpeak: (v: boolean) => void;
  setVoiceURI: (uri: string | null) => void;
  speak: (id: string, text: string) => void;
  cancel: () => void;
}
class PlaybackError extends Error {}

/** HTTP/1 cancellation can be a half-close. Tell the owned backend request to stop too. */
function cancelApiRequest(run: Playback | null) {
  const requestId = run?.requestId;
  if (!requestId || !run?.token) return;
  delete run.requestId; // Stop, lifecycle cleanup and a late fetch rejection cancel at most once.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    void fetch(`${API_URL}/v1/voice/speech/cancel`, {
      method: "POST", headers: authHeaders(run.token), body: JSON.stringify({ requestId }),
      signal: controller.signal, keepalive: true,
    }).catch(() => {}).finally(() => clearTimeout(timer));
  } catch { clearTimeout(timer); }
}

function speechError(code: unknown, status: number, message: unknown, retryAfter: string | null): string {
  if (status === 401) return "Sign in again to use API voice.";
  if (code === "no_key") return "Add an OpenAI API key to your vault in Profile to use API voice.";
  if (code === "key_rejected") return "OpenAI rejected your voice key. Update it in your Profile vault.";
  const known = ["voice_busy", "rate_limited", "speech_timeout", "aborted", "invalid_request", "request_too_large", "speech_unavailable", "speech_failed", "speech_too_long"];
  if (typeof code === "string" && known.includes(code) && typeof message === "string" && message.trim() && message.length <= 240 && !/[<>\u0000-\u001f\u007f]/.test(message)) {
    const seconds = Number(retryAfter);
    const retry = status === 429 && retryAfter && Number.isInteger(seconds) && seconds > 0 && seconds <= 86_400 && !/resets/i.test(message)
      ? ` Try again in ${seconds} seconds.` : "";
    return message.trim() + retry;
  }
  if (status === 429 || code === "rate_limited") return "API voice is busy or its usage limit was reached. Wait before trying again.";
  return "API voice could not be generated. Try again or choose browser voice.";
}

export function useSpeech(accountId: string | null = null, scopeId: string | null = null): SpeechState {
  const browserSupported = isSpeechSupported();
  const apiSupported = !!audioContextConstructor();
  const [mode, setModeState] = useState<SpeechMode>(() => stored(modeKey(accountId)) === "api" ? "api" : "browser");
  const [chosenApiVoice, setApiVoiceState] = useState<ApiVoice>(() => apiVoice(accountId));
  const [enabled, setEnabledState] = useState(() => stored(ENABLED_KEY) === "1");
  const [autoSpeak, setAutoSpeakState] = useState(() => stored(AUTOSPEAK_KEY) === "1");
  const [voiceURI, setVoiceURIState] = useState<string | null>(() => stored(VOICE_KEY));
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const playback = useRef<Playback | null>(null);
  const context = useRef<AudioContext | null>(null);
  const mounted = useRef(true);
  const account = useRef(accountId);
  account.current = accountId;
  const scope = useRef(scopeId);
  scope.current = scopeId;

  const cancel = useCallback(() => {
    const previous = playback.current;
    playback.current = null;
    previous?.abort.abort();
    cancelApiRequest(previous);
    if (previous?.utterance) { previous.utterance.onend = null; previous.utterance.onerror = null; }
    if (isSpeechSupported()) window.speechSynthesis.cancel();
    if (previous?.source) { previous.source.onended = null; try { previous.source.stop(); } catch { /* Already stopped. */ } previous.source.disconnect(); }
    previous?.finish?.();
    if (context.current?.state === "running") void context.current.suspend().catch(() => {});
    if (mounted.current) { setSpeakingId(null); setLoading(false); }
  }, []);

  useEffect(() => {
    mounted.current = true;
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      mounted.current = false;
      cancel();
      const audio = context.current;
      context.current = null;
      if (audio) void audio.close().catch(() => {});
    };
  }, [cancel]);
  useEffect(() => {
    cancel(); setError(null);
    setModeState(stored(modeKey(accountId)) === "api" ? "api" : "browser");
    setApiVoiceState(apiVoice(accountId));
  }, [accountId, cancel]);
  useEffect(() => { cancel(); setError(null); }, [scopeId, cancel]);
  useEffect(() => {
    if (!browserSupported) return;
    const synth = window.speechSynthesis;
    const load = () => setVoices(synth.getVoices());
    load();
    if (typeof synth.addEventListener === "function") synth.addEventListener("voiceschanged", load);
    return () => { if (typeof synth.removeEventListener === "function") synth.removeEventListener("voiceschanged", load); };
  }, [browserSupported]);

  const primeApi = useCallback(() => {
    const Constructor = audioContextConstructor();
    if (!Constructor) return;
    try {
      const audio = context.current ?? new Constructor();
      context.current = audio;
      void audio.resume().then(() => {
        if (!playback.current && context.current === audio) return audio.suspend();
      }).catch(() => {});
    } catch { /* Playback reports an actionable readiness error before charging. */ }
  }, []);
  const setMode = useCallback((value: SpeechMode) => {
    cancel(); setError(null); setModeState(value); persist(modeKey(account.current), value);
    if (value === "api") primeApi();
  }, [cancel, primeApi]);
  const setApiVoice = useCallback((value: string) => {
    if (!API_VOICES.includes(value as ApiVoice)) return;
    cancel(); setError(null); setApiVoiceState(value as ApiVoice); persist(apiVoiceKey(account.current), value);
  }, [cancel]);
  const setEnabled = useCallback((value: boolean) => {
    setEnabledState(value); persist(ENABLED_KEY, value ? "1" : "0");
    if (!value) { cancel(); setError(null); }
    if (value && mode === "api") primeApi();
    else if (value && isSpeechSupported()) {
      try { const silent = new SpeechSynthesisUtterance(" "); silent.volume = 0; window.speechSynthesis.speak(silent); } catch { /* A later Play can retry. */ }
    }
  }, [mode, cancel, primeApi]);
  const setAutoSpeak = useCallback((value: boolean) => { setAutoSpeakState(value); persist(AUTOSPEAK_KEY, value ? "1" : "0"); }, []);
  const setVoiceURI = useCallback((uri: string | null) => {
    cancel(); setError(null); setVoiceURIState(uri); persist(VOICE_KEY, uri);
  }, [cancel]);

  const speak = useCallback((id: string, text: string) => {
    if (playback.current?.id === id) { cancel(); return; }
    cancel(); setError(null);
    const clean = stripForSpeech(text);
    if (!clean) return;
    const token = currentToken();
    if (mode === "api" && !token) { setError("Sign in to use API voice."); return; }
    const Constructor = audioContextConstructor();
    if (mode === "api" && !Constructor) { setError("API audio playback is unavailable in this browser."); return; }
    if (mode === "browser" && !isSpeechSupported()) { setError("Browser voice is unavailable. Choose API voice or another browser."); return; }
    const chunks = speechChunks(clean);
    if (mode === "api" && (clean.length > MAX_API_SPEECH_CHARACTERS || chunks.length > MAX_API_SPEECH_CHUNKS)) {
      setError("This reply is too long for API voice. Choose a shorter message (up to 4,000 characters)."); return;
    }
    const run: Playback = { id, token, account: account.current, scope: scope.current, abort: new AbortController() };
    playback.current = run;
    setSpeakingId(id); setLoading(mode === "api");
    const current = () => {
      if (!mounted.current || playback.current !== run) return false;
      if (run.account !== account.current || run.scope !== scope.current || currentToken() !== run.token) { cancel(); return false; }
      return true;
    };
    const execute = async () => {
      if (mode === "api") {
        const audio = context.current ?? new Constructor!();
        context.current = audio;
        // A new page may need a Play tap. Check output before spending API usage.
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => finish(new PlaybackError("Tap Preview voice or a message's speaker button to enable audio in this page.")), 2000);
          const aborted = () => finish(new PlaybackError("Playback stopped."));
          const finish = (failure?: Error) => {
            clearTimeout(timer); run.abort.signal.removeEventListener("abort", aborted);
            if (failure) reject(failure); else resolve();
          };
          run.abort.signal.addEventListener("abort", aborted, { once: true });
          audio.resume().then(() => {
            if (!current() && !playback.current && audio.state === "running") void audio.suspend().catch(() => {});
            if (audio.state === "running") finish(); else finish(new PlaybackError("Tap Preview voice or a message's speaker button to enable audio in this page."));
          }, () => finish(new PlaybackError("Tap Preview voice or a message's speaker button to enable audio in this page.")));
        });
        for (const chunk of chunks) {
          if (!current()) return;
          setLoading(true);
          const requestId = crypto.randomUUID();
          run.requestId = requestId;
          const response = await fetch(`${API_URL}/v1/voice/speech`, {
            method: "POST", headers: authHeaders(token), body: JSON.stringify({ text: chunk, voice: chosenApiVoice, requestId }), signal: run.abort.signal,
          });
          // This endpoint buffers generation before sending headers. A response,
          // including an error response, means no provider generation is pending.
          if (run.requestId === requestId) delete run.requestId;
          if (!current()) { void response.body?.cancel().catch(() => {}); return; }
          if (!response.ok) {
            const body = await response.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
            throw new PlaybackError(speechError(body?.error, response.status, body?.message, response.headers.get("Retry-After")));
          }
          if (!/^audio\/(?:wav|wave|x-wav|mpeg)(?:;|$)/i.test(response.headers.get("Content-Type") ?? "")) throw new PlaybackError("API voice returned an unsupported audio response.");
          const bytes = await response.arrayBuffer();
          if (!current()) return;
          if (!bytes.byteLength || bytes.byteLength > 10 * 1024 * 1024) throw new PlaybackError("API voice returned an invalid audio response.");
          const buffer = await audio.decodeAudioData(bytes);
          if (!current()) return;
          const source = audio.createBufferSource();
          source.buffer = buffer; source.connect(audio.destination); run.source = source;
          setLoading(false);
          await new Promise<void>((resolve) => {
            run.finish = resolve; source.onended = () => resolve(); source.start();
          });
          source.disconnect(); run.source = undefined; run.finish = undefined;
        }
      } else {
        for (const chunk of chunks) {
          if (!current()) return;
          const utter = new SpeechSynthesisUtterance(chunk);
          run.utterance = utter;
          const selected = voiceURI ? window.speechSynthesis.getVoices().find((voice) => voice.voiceURI === voiceURI) : null;
          if (selected) utter.voice = selected;
          utter.lang = selected?.lang || "en-US"; utter.rate = 1.05;
          await new Promise<void>((resolve, reject) => {
            run.finish = resolve; utter.onend = () => resolve();
            utter.onerror = () => reject(new PlaybackError("Browser voice could not play. Try another voice or browser."));
            window.speechSynthesis.speak(utter);
          });
          utter.onend = null; utter.onerror = null; run.finish = undefined;
        }
      }
    };
    void execute().catch((failure: unknown) => {
      if (current() && !run.abort.signal.aborted) setError(failure instanceof PlaybackError ? failure.message : "Voice playback failed. Try again.");
    }).finally(() => { if (current()) cancel(); });
  }, [mode, chosenApiVoice, voiceURI, cancel]);

  return {
    enabled, supported: mode === "browser" ? browserSupported : apiSupported,
    browserSupported, apiSupported, mode, apiVoice: chosenApiVoice,
    speakingId, loading, error, autoSpeak, voices, voiceURI,
    setMode, setApiVoice, setEnabled, setAutoSpeak, setVoiceURI, speak, cancel,
  };
}
