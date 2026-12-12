import { Link } from "react-router-dom";
import type { SpeechState } from "../hooks/useSpeech";
import { API_VOICES, type SpeechMode } from "../lib/speech-options";

export function VoiceSettings({ speech, compact = false }: { speech: SpeechState; compact?: boolean }) {
  const field = "min-h-10 rounded-control-sm border border-line bg-paper px-2 py-1.5 text-sm text-ink font-[inherit]";
  const local = speech.mode === "kokoro";
  const unavailable = speech.mode === "browser" ? !speech.browserSupported : speech.mode === "api" ? !speech.apiSupported : !speech.kokoroSupported;
  const localLoading = local && speech.kokoro.status === "loading";
  return (
    <fieldset className="m-0 min-w-0 flex w-full flex-col gap-2 border-0 p-0" aria-label="Voice settings">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs font-semibold text-muted">
          Voice mode
          <select aria-label="Voice mode" value={speech.mode} onChange={(event) => speech.setMode(event.target.value as SpeechMode)} className={field}>
            <option value="browser">Browser voice · no API key</option>
            <option value="api">API voice · billed usage</option>
            <option value="kokoro">Local neural voice · Kokoro</option>
          </select>
        </label>
        {speech.mode === "api" ? (
          <label className="flex flex-col gap-1 text-xs font-semibold text-muted">
            API voice
            <select aria-label="API voice" value={speech.apiVoice} onChange={(event) => speech.setApiVoice(event.target.value)} className={field}>
              {API_VOICES.map((voice) => <option key={voice} value={voice}>{voice[0].toUpperCase() + voice.slice(1)}</option>)}
            </select>
          </label>
        ) : local ? (
          <>
            <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-muted">
              Local voice device
              <select aria-label="Local voice device" value={speech.kokoroDevice} onChange={(event) => speech.setKokoroDevice(event.target.value as "webgpu" | "wasm")} className={`${field} max-w-full`}>
                <option value="webgpu" disabled={!speech.kokoroGpuSupported}>GPU (WebGPU) · ~326 MB</option>
                <option value="wasm">CPU · ~92 MB (slower)</option>
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-muted">
              Local voice
              <select aria-label="Local voice" value={speech.kokoroVoice} onChange={(event) => speech.setKokoroVoice(event.target.value)} disabled={speech.kokoro.status !== "ready"} className={`${field} max-w-full`}>
                {!speech.kokoro.voices.length && <option value={speech.kokoroVoice}>Available after loading</option>}
                {speech.kokoro.voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.name} ({voice.language})</option>)}
              </select>
            </label>
          </>
        ) : (
          <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-muted">
            Browser voice
            <select aria-label="Browser voice" value={speech.voiceURI ?? ""} onChange={(event) => speech.setVoiceURI(event.target.value || null)} disabled={!speech.browserSupported} className={`${field} max-w-full`}>
              <option value="">System default</option>
              {speech.voices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} ({voice.lang})</option>)}
            </select>
          </label>
        )}
        {local && <button type="button" onClick={() => void speech.loadKokoro()} disabled={!speech.kokoroSupported || localLoading || speech.kokoro.status === "ready" || (speech.kokoroDevice === "webgpu" && !speech.kokoroGpuSupported)} className={`${field} cursor-pointer disabled:cursor-default disabled:opacity-50`}>Load local voice</button>}
        <button type="button" onClick={() => speech.speak("voice-preview", "Hello! This is how I will read your VibeCode replies.")} disabled={!speech.supported || speech.loading} className={`${field} cursor-pointer disabled:cursor-default disabled:opacity-50`}>Preview voice</button>
        <button type="button" onClick={speech.cancel} disabled={!speech.speakingId && !localLoading} className={`${field} cursor-pointer disabled:cursor-default disabled:opacity-50`}>Stop voice</button>
      </div>
      {local && <div className="flex min-w-0 flex-col gap-1 text-xs text-muted">
        {localLoading ? <>
          <p role="status" className="m-0">Loading local voice…{speech.kokoro.progress !== null ? ` ${Math.round(speech.kokoro.progress * 100)}%` : ""}</p>
          <progress aria-label="Local voice download" className="w-full max-w-sm" max={1} value={speech.kokoro.progress ?? undefined} />
        </> : speech.kokoro.status === "ready" ? <p role="status" className="m-0">Local voice ready · {speech.kokoro.device === "webgpu" ? "WebGPU" : "CPU"}</p>
          : <p className="m-0">Load once before playback. Model files are cached by your browser when storage is available.</p>}
        {speech.kokoroDevice === "webgpu" && !speech.kokoroGpuSupported && <p className="m-0 text-warning">GPU voice is unavailable here. Choose the CPU option to try local speech.</p>}
        {speech.kokoro.status === "error" && !speech.speakingId && <p role="alert" className="m-0 text-danger">Local voice did not load. Try loading again or choose browser/API voice.</p>}
        {speech.kokoroFirstAudioMs !== null && <p className="m-0">First audio ready: {(speech.kokoroFirstAudioMs / 1000).toFixed(2)}s</p>}
      </div>}
      <label className="flex min-h-10 items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={speech.enabled && speech.autoSpeak} disabled={!speech.supported} onChange={(event) => { speech.setEnabled(event.target.checked); speech.setAutoSpeak(event.target.checked); }} />
        Auto-read assistant replies
      </label>
      <p className="m-0 text-xs text-muted">
        {speech.mode === "api"
          ? "AI-generated voice sends reply text to OpenAI and uses your OpenAI vault key. Voice usage is billed by the provider. Each playback is limited to 4,000 characters."
          : local ? "English speech generated on this device with Kokoro. No API token charges. GPU download is about 326 MB; CPU download is about 92 MB. Switching devices may require another download."
          : "Uses the voices supplied by your browser or device. Some voices use an online speech service."}
        {speech.mode === "api" && compact && <> <Link to="/profile" className="font-semibold text-accent">Manage voice key</Link></>}
      </p>
      {unavailable && <p className="m-0 text-xs text-warning">{speech.mode === "browser" ? "Browser speech is unavailable here. Choose API voice or use a browser with speech synthesis." : local ? "Local voice needs browser audio and Web Worker support. Choose browser or API voice." : "API audio playback is unavailable in this browser."}</p>}
      {speech.loading && <p role="status" className="m-0 text-xs text-muted">Preparing voice…</p>}
      {speech.error && <p role="alert" className="m-0 text-xs text-danger">{speech.error}</p>}
    </fieldset>
  );
}
