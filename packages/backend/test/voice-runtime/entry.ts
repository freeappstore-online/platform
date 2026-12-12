// Hermetic workerd fixture: provider transport is a local WebSocketPair.
import { generateVoice, VoiceError } from '../../src/lib/voice-speech.js';

let disconnects = 0;
let cancels = 0;
let closes = 0;
let pending = 0;

globalThis.fetch = async (input, init) => {
  // Exercise actual workerd option validation even though no network is used.
  const request = new Request(input, init);
  if (input !== 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini')
    throw new Error('Unexpected fixture network destination');
  if (
    request.headers.get('Authorization') !== 'Bearer fixture-not-a-real-key' ||
    request.redirect !== 'manual'
  )
    throw new Error('Unexpected fixture authentication');
  const pair = new WebSocketPair();
  const server = pair[1];
  server.accept();
  server.addEventListener('close', () => {
    closes++;
    try {
      server.close();
    } catch {
      /* Peer already closed. */
    }
  });
  server.addEventListener('message', (event) => {
    const data = JSON.parse(String(event.data));
    if (data.type === 'session.update') {
      if (data.session.model !== undefined || data.session.tool_choice !== 'none')
        throw new Error('Invalid narration session policy');
      server.send(JSON.stringify({ type: 'session.updated' }));
    } else if (data.type === 'response.cancel') cancels++;
    else if (data.type === 'response.create') {
      const text = JSON.parse(data.response.input[0].content[0].text).text_to_read;
      server.send(
        JSON.stringify({ type: 'response.created', response: { id: 'fixture-response' } }),
      );
      if (text === 'pending') return;
      server.send(
        JSON.stringify({
          type: 'response.output_audio.delta',
          response_id: 'fixture-response',
          delta: 'AQIDBA==',
        }),
      );
      server.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'fixture-response', status: 'completed' },
        }),
      );
    }
  });
  server.send(JSON.stringify({ type: 'session.created' }));
  return new Response(null, { status: 101, webSocket: pair[0] });
};

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/health') return Response.json({ ok: true });
    if (path === '/stats') return Response.json({ disconnects, cancels, closes, pending });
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
    const timer = setTimeout(() => controller.abort(new Error('Fixture deadline')), 5000);
    pending++;
    try {
      const bytes = await generateVoice(
        'fixture-not-a-real-key',
        { text: path === '/pending' ? 'pending' : 'Hello.', voice: 'marin' },
        controller.signal,
      );
      return new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } });
    } catch {
      return new Response(null, { status: 499 });
    } finally {
      pending--;
      clearTimeout(timer);
      request.signal.removeEventListener('abort', disconnect);
      completeCleanup();
    }
  },
};
