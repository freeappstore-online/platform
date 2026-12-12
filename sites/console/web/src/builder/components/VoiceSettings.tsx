import { Link } from "react-router-dom";
import type { SpeechState } from "../hooks/useSpeech";
import { API_VOICES } from "../lib/speech-options";

export function VoiceSettings({ speech, compact = false }: { speech: SpeechState; compact?: boolean }) {
  const field = "min-h-10 rounded-control-sm border border-line bg-paper px-2 py-1.5 text-sm text-ink font-[inherit]";
  return (
    <fieldset className="m-0 min-w-0 flex w-full flex-col gap-2 border-0 p-0" aria-label="Voice settings">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs font-semibold text-muted">
          Voice mode
          <select aria-label="Voice mode" value={speech.mode} onChange={(event) => speech.setMode(event.target.value as "browser" | "api")} className={field}>
            <option value="browser">Browser voice · no API key</option>
            <option value="api">API voice · billed usage</option>
          </select>
        </label>
        {speech.mode === "api" ? (
          <label className="flex flex-col gap-1 text-xs font-semibold text-muted">
            API voice
            <select aria-label="API voice" value={speech.apiVoice} onChange={(event) => speech.setApiVoice(event.target.value)} className={field}>
              {API_VOICES.map((voice) => <option key={voice} value={voice}>{voice[0].toUpperCase() + voice.slice(1)}</option>)}
            </select>
          </label>
        ) : (
          <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-muted">
            Browser voice
            <select aria-label="Browser voice" value={speech.voiceURI ?? ""} onChange={(event) => speech.setVoiceURI(event.target.value || null)} disabled={!speech.browserSupported} className={`${field} max-w-full`}>
              <option value="">System default</option>
              {speech.voices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} ({voice.lang})</option>)}
            </select>
          </label>
        )}
        <button type="button" onClick={() => speech.speak("voice-preview", "Hello! This is how I will read your VibeCode replies.")} disabled={!speech.supported || speech.loading} className={`${field} cursor-pointer disabled:cursor-default disabled:opacity-50`}>Preview voice</button>
        <button type="button" onClick={speech.cancel} disabled={!speech.speakingId} className={`${field} cursor-pointer disabled:cursor-default disabled:opacity-50`}>Stop voice</button>
      </div>
      <label className="flex min-h-10 items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={speech.enabled && speech.autoSpeak} disabled={!speech.supported} onChange={(event) => { speech.setEnabled(event.target.checked); speech.setAutoSpeak(event.target.checked); }} />
        Auto-read assistant replies
      </label>
      <p className="m-0 text-xs text-muted">
        {speech.mode === "api"
          ? "AI-generated voice sends reply text to OpenAI and uses your OpenAI vault key. Voice usage is billed by the provider. Each playback is limited to 4,000 characters."
          : "Uses the voices supplied by your browser or device. Some voices use an online speech service."}
        {speech.mode === "api" && compact && <> <Link to="/profile" className="font-semibold text-accent">Manage voice key</Link></>}
      </p>
      {!speech.supported && <p className="m-0 text-xs text-warning">{speech.mode === "browser" ? "Browser speech is unavailable here. Choose API voice or use a browser with speech synthesis." : "API audio playback is unavailable in this browser."}</p>}
      {speech.loading && <p role="status" className="m-0 text-xs text-muted">Preparing voice…</p>}
      {speech.error && <p role="alert" className="m-0 text-xs text-danger">{speech.error}</p>}
    </fieldset>
  );
}
