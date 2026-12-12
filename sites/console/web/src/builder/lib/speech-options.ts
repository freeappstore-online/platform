export type SpeechMode = "browser" | "api" | "kokoro";
export const API_VOICES = ["marin", "cedar", "coral", "alloy", "ash", "ballad", "echo", "sage", "shimmer", "verse"] as const;
export type ApiVoice = (typeof API_VOICES)[number];
export const DEFAULT_API_VOICE: ApiVoice = "marin";
export const MAX_API_SPEECH_CHARACTERS = 4000;
export const MAX_API_SPEECH_CHUNKS = 8;

/** Remove formatting and code that is unhelpful when a reply is read aloud. */
export function stripForSpeech(md: string): string {
  return md.replace(/```[\s\S]*?```/g, ". code block. ")
    .replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\*([^*]+)\*/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "").replace(/^\s*[-*+]\s+/gm, "").replace(/\s+/g, " ").trim();
}

/** Start with a short segment, then bounded sentence/word chunks. */
export function speechChunks(text: string, maximum = 1000): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining) {
    const limit = chunks.length === 0 ? Math.min(220, maximum) : maximum;
    let end = Math.min(limit, remaining.length);
    if (end < remaining.length) {
      const candidate = remaining.slice(0, end);
      const minimum = Math.floor(limit * 0.6);
      const sentence = [...candidate.matchAll(/[.!?](?:\s|$)/g)].at(-1)?.index;
      const space = candidate.lastIndexOf(" ");
      if (sentence !== undefined && sentence >= minimum) end = sentence + 1;
      else if (space >= minimum) end = space;
      else if (/[\uD800-\uDBFF]/.test(remaining[end - 1] ?? "")) end--;
    }
    chunks.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(end).trim();
  }
  return chunks;
}
