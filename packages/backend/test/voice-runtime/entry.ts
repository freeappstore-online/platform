// Hermetic workerd fixture: provider transport belongs to a separate Worker.
import { generateVoice, VoiceError } from '../../src/lib/voice-speech.js';

let disconnects = 0;
let pending = 0;
let timeouts = 0;
let streamCancels = 0;

interface FixtureEnv {
  VOICE_PROVIDER: Fetcher;
  VOICE_TARGET?: Fetcher;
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
      return Response.json({ disconnects, pending, timeouts, streamCancels, ...provider });
    }
    if (
      !['/speak', '/pending', '/pending-work', '/pending-stream', '/pending-plain'].includes(path)
    )
      return new Response(null, { status: 404 });
    if (request.method === 'POST') await request.arrayBuffer();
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
    const timer = setTimeout(() => {
      timeouts++;
      controller.abort(new Error('Fixture deadline'));
    }, 1500);
    pending++;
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
        const bytes = await generateVoice(
          'fixture-not-a-real-key',
          { text: path.startsWith('/pending') ? 'pending' : 'Hello.', voice: 'marin' },
          controller.signal,
        );
        return new Response(bytes.buffer as ArrayBuffer, {
          headers: { 'Content-Type': 'audio/wav' },
        });
      } catch {
        return new Response(null, { status: 499 });
      } finally {
        pending--;
        clearTimeout(timer);
        request.signal.removeEventListener('abort', disconnect);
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
