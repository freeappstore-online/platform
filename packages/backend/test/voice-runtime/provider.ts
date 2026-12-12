// Separate upstream isolate: its observers survive the voice client's disconnect.
let cancels = 0;
let closes = 0;
let providerStarts = 0;

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname === '/stats')
      return Response.json({ cancels, closes, providerStarts });
    if (
      request.url !== 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini' ||
      request.headers.get('Authorization') !== 'Bearer fixture-not-a-real-key' ||
      request.redirect !== 'manual'
    )
      throw new Error('Unexpected provider fixture request');
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        server.addEventListener(
          'close',
          () => {
            closes++;
            try {
              server.close();
            } catch {
              /* Peer already closed. */
            }
            resolve();
          },
          { once: true },
        );
        server.addEventListener('error', () => resolve(), { once: true });
      }),
    );
    server.addEventListener('message', (event) => {
      const data = JSON.parse(String(event.data));
      if (data.type === 'session.update') {
        if (data.session.model !== undefined || data.session.tool_choice !== 'none')
          throw new Error('Invalid narration session policy');
        server.send(JSON.stringify({ type: 'session.updated' }));
      } else if (data.type === 'response.cancel') cancels++;
      else if (data.type === 'response.create') {
        providerStarts++;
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
  },
};
