// Hermetic workerd fixture: provider transport belongs to a separate Worker.
import {
  generateVoice,
  recordVoiceCancellation,
  releaseVoice,
  reserveVoice,
  VoiceError,
  voiceCancelInput,
  voiceInput,
  watchVoiceCancellation,
} from '../../src/lib/voice-speech.js';

let disconnects = 0;
let pending = 0;
let timeouts = 0;
let streamCancels = 0;
let explicitCancels = 0;
let pollFailures = 0;

interface FixtureEnv {
  VOICE_PROVIDER: Fetcher;
  VOICE_TARGET?: Fetcher;
  VOICE_DB: D1Database;
}

export default {
  async fetch(request: Request, env: FixtureEnv, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/health') return Response.json({ ok: true });
    if (path === '/browser')
      return new Response('<!doctype html><title>Voice cancellation fixture</title>', {
        headers: { 'Content-Type': 'text/html' },
      });
    if (path === '/binding-abort' && env.VOICE_TARGET) {
      try {
        await env.VOICE_TARGET.fetch('https://voice-fixture/pending', {
          method: 'POST',
          body: JSON.stringify({ text: 'pending', voice: 'marin' }),
          signal: AbortSignal.timeout(500),
        });
        return Response.json({ aborted: false });
      } catch (error) {
        return Response.json({ aborted: error instanceof Error && error.name === 'TimeoutError' });
      }
    }
    if (path === '/stats') {
      const provider = await (await env.VOICE_PROVIDER.fetch('https://fixture/stats')).json<
        Record<string, number>
      >();
      const lease = await env.VOICE_DB.prepare(
        'SELECT active_id, calls FROM voice_usage WHERE user_id = ?',
      )
        .bind('fixture')
        .first<{ active_id: string | null; calls: number }>();
      return Response.json({
        disconnects,
        pending,
        timeouts,
        streamCancels,
        explicitCancels,
        pollFailures,
        active: lease?.active_id ? 1 : 0,
        calls: lease?.calls ?? 0,
        ...provider,
      });
    }
    if (path === '/cancel') {
      const requestId = voiceCancelInput(await request.json());
      await recordVoiceCancellation(env.VOICE_DB, 'fixture', requestId);
      return new Response(null, { status: 204 });
    }
    if (
      ![
        '/pending-explicit',
        '/speak',
        '/pending',
        '/pending-work',
        '/pending-stream',
        '/pending-plain',
      ].includes(path)
    )
      return new Response(null, { status: 404 });
    const input = voiceInput(
      request.method === 'POST' ? await request.json() : { text: 'Hello.', voice: 'marin' },
    );
    const id = input.requestId ?? crypto.randomUUID();
    // Validate workerd Request options, then substitute a separate local Worker.
    // There is never an external provider network request in this fixture.
    globalThis.fetch = async (input, init) => {
      const upstream = new Request(input, init);
      if (
        upstream.url !== 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini' ||
        upstream.headers.get('Authorization') !== 'Bearer fixture-not-a-real-key' ||
        upstream.redirect !== 'manual'
      )
        throw new Error('Unexpected fixture network destination');
      return env.VOICE_PROVIDER.fetch(upstream);
    };
    let completeCleanup!: () => void;
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        completeCleanup = resolve;
      }),
    );
    const controller = new AbortController();
    const disconnect = () => {
      disconnects++;
      controller.abort(new VoiceError('aborted', 499, 'Cancelled'));
    };
    request.signal.addEventListener('abort', disconnect, { once: true });
    const timer = setTimeout(
      () => {
        timeouts++;
        controller.abort(new Error('Fixture deadline'));
      },
      path === '/pending-explicit' ? 5000 : 1500,
    );
    pending++;
    let reserved = false;
    let cancellation: ReturnType<typeof watchVoiceCancellation> | undefined;
    const work = (async () => {
      try {
        if (path === '/pending-plain') {
          await new Promise<void>((_resolve, reject) => {
            controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
              once: true,
            });
          });
          return new Response(null);
        }
        await reserveVoice(env.VOICE_DB, 'fixture', id, input.text.length);
        reserved = true;
        cancellation = watchVoiceCancellation(
          env.VOICE_DB,
          'fixture',
          id,
          controller.signal,
          (error) => {
            if (error.code === 'aborted') explicitCancels++;
            else pollFailures++;
            controller.abort(error);
          },
        );
        await cancellation.ready;
        if (controller.signal.aborted) throw controller.signal.reason;
        const bytes = await generateVoice('fixture-not-a-real-key', input, controller.signal);
        return new Response(bytes.buffer as ArrayBuffer, {
          headers: { 'Content-Type': 'audio/wav' },
        });
      } catch {
        return new Response(null, { status: 499 });
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener('abort', disconnect);
        cancellation?.stop();
        await cancellation?.done;
        if (reserved) await releaseVoice(env.VOICE_DB, 'fixture', id);
        pending--;
        completeCleanup();
      }
    })();
    if (path !== '/pending') ctx.waitUntil(work.then(() => {}));
    if (path === '/pending-stream') {
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new Uint8Array([0]));
            ctx.waitUntil(
              work.then(() => {
                try {
                  stream.close();
                } catch {
                  /* Client already cancelled. */
                }
              }),
            );
          },
          cancel() {
            streamCancels++;
            controller.abort(new VoiceError('aborted', 499, 'Stream cancelled'));
          },
        }),
      );
    }
    return work;
  },
};
