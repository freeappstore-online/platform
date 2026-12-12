import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { requireConsoleUser } from '../lib/auth.js';
import {
  generateVoice,
  readVoiceInput,
  releaseVoice,
  reserveVoice,
  VOICE_LIMITS,
  VoiceError,
  voiceInput,
} from '../lib/voice-speech.js';
import type { Env } from '../types.js';
import { resolveUserKey } from './keys.js';

export const voiceRoutes = new Hono<{ Bindings: Env }>();

voiceRoutes.post('/voice/speech', async (c) => {
  const user = await requireConsoleUser(c);
  // Keep cancellation and matching-lease cleanup alive when the HTTP client leaves.
  // This does not detach generation: incoming abort still cancels the same work.
  let completeCleanup!: () => void;
  c.executionCtx.waitUntil(
    new Promise<void>((resolve) => {
      completeCleanup = resolve;
    }),
  );
  const controller = new AbortController();
  const abort = () =>
    controller.abort(new VoiceError('aborted', 499, 'Voice playback was cancelled.'));
  const incoming = c.req.raw.signal;
  incoming.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(
        new VoiceError('speech_timeout', 504, 'Voice generation timed out. Try a shorter reply.'),
      ),
    VOICE_LIMITS.timeoutMs,
  );
  const id = crypto.randomUUID();
  let reserved = false;
  c.header('Cache-Control', 'no-store');
  try {
    if (incoming.aborted) abort();
    const input = voiceInput(await readVoiceInput(c.req.raw, controller.signal));
    if (!c.env.APP_SECRET_KEK)
      throw new VoiceError('speech_unavailable', 503, 'Voice API access is not configured.');
    const key = await resolveUserKey(c.env.DB, user.id, 'openai', c.env.APP_SECRET_KEK);
    if (!key)
      throw new VoiceError(
        'no_key',
        409,
        'Add an OpenAI API key in your key vault to use API voice.',
      );
    if (controller.signal.aborted) throw controller.signal.reason;
    await reserveVoice(c.env.DB, user.id, id, input.text.length);
    reserved = true;
    if (controller.signal.aborted) throw controller.signal.reason;
    const audio = await generateVoice(key, input, controller.signal);
    return new Response(audio, {
      headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    const failure =
      error instanceof VoiceError
        ? error
        : new VoiceError(
            'speech_unavailable',
            503,
            'Voice generation is unavailable. Try again later.',
          );
    if (failure.retryAfter) c.header('Retry-After', String(failure.retryAfter));
    return c.json(
      { error: failure.code, message: failure.message },
      failure.status as ContentfulStatusCode,
    );
  } finally {
    clearTimeout(timer);
    incoming.removeEventListener('abort', abort);
    if (reserved) await releaseVoice(c.env.DB, user.id, id).catch(() => {});
    completeCleanup();
  }
});
