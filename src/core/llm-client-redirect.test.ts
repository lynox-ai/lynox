import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { APIConnectionError, APIError } from '@anthropic-ai/sdk';
import { createLLMClient, anthropicFetch } from './llm-client.js';
import { isRetryable } from './agent.js';

/**
 * The Anthropic-wire client on its own base address follows a redirect in lynox's code: a 307/308
 * to the same origin is followed with the key and the body, a redirect to another origin is
 * refused, so the other host gets no request at all, for a plain and for a streaming request.
 * Two local servers on different ports are two origins. Placeholders only.
 */

interface Seen { path: string; method: string; key: string | undefined; body: string }
interface Server { port: number; seen: Seen[]; close: () => Promise<void> }

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Server> {
  const seen: Seen[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const key = req.headers['x-api-key'];
        seen.push({ path: req.url ?? '', method: req.method ?? '', key: typeof key === 'string' ? key : undefined, body });
        handler(req, res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ port, seen, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

const MESSAGE = {
  id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model',
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 1 },
};

/** Answers a plain request with JSON and a streaming one with the event stream. */
function answer(res: ServerResponse, body: string): void {
  if (!(JSON.parse(body) as { stream?: boolean }).stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(MESSAGE));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const ev = (type: string, data: object): void => { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
  ev('message_start', { message: { ...MESSAGE, content: [], stop_reason: null } });
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
  ev('content_block_stop', { index: 0 });
  ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  ev('message_stop', {});
  res.end();
}

const KEY = 'placeholder-custom-base-key-0000';
const SECRET_TEXT = 'conversation-text-that-must-stay';
const CROSS_ORIGIN_TEXT = 'the endpoint redirected to another host, port or scheme; lynox did not follow it, so neither the key nor the conversation was sent there. If the endpoint moved, set its new address as the base URL';

describe('Anthropic-wire client on its own base: redirects', () => {
  const servers: Server[] = [];

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (servers.length > 0) await servers.pop()!.close();
  });

  async function serve(handler: (req: IncomingMessage, res: ServerResponse, s: Server) => void): Promise<Server> {
    let self: Server | undefined;
    const s = await startServer((req, res) => handler(req, res, self!));
    self = s;
    servers.push(s);
    return s;
  }

  function client(port: number) {
    return createLLMClient({ provider: 'custom', apiKey: KEY, apiBaseURL: `http://127.0.0.1:${port}` });
  }

  const params = { model: 'test-model', max_tokens: 10, messages: [{ role: 'user' as const, content: SECRET_TEXT }] };

  async function crossOriginPair(): Promise<{ endpoint: Server; other: Server }> {
    const other = await serve((_req, res, s) => answer(res, s.seen.at(-1)!.body));
    const endpoint = await serve((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${other.port}/v1/messages` });
      res.end();
    });
    return { endpoint, other };
  }

  it('refuses a redirect to another origin on a plain request: the other host gets no request, and it is not retried', async () => {
    const { endpoint, other } = await crossOriginPair();

    const err = await client(endpoint.port).beta.messages.create(params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).status).toBe(307);
    expect((err as Error).message).toContain(CROSS_ORIGIN_TEXT);
    expect(isRetryable(err)).toBe(false);
    expect(endpoint.seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('refuses a redirect to another origin on a streaming request: the other host gets no request', async () => {
    const { endpoint, other } = await crossOriginPair();

    const err = await client(endpoint.port).beta.messages.stream(params).finalMessage().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).status).toBe(307);
    expect((err as Error).message).toContain(CROSS_ORIGIN_TEXT);
    expect(endpoint.seen).toHaveLength(1);
    expect(endpoint.seen[0]!.key).toBe(KEY);
    expect(other.seen).toEqual([]);
  });

  it('follows a 307 to the same origin on a plain request with the key and the body', async () => {
    const endpoint = await serve((req, res, s) => {
      if (req.url?.startsWith('/v1/messages')) {
        res.writeHead(307, { Location: '/moved/v1/messages' });
        res.end();
        return;
      }
      answer(res, s.seen.at(-1)!.body);
    });

    const msg = await client(endpoint.port).beta.messages.create(params);
    expect(msg.content.some((b) => b.type === 'text' && b.text === 'ok')).toBe(true);
    expect(endpoint.seen.map((s) => s.path.split('?')[0])).toEqual(['/v1/messages', '/moved/v1/messages']);
    expect(endpoint.seen[1]!.method).toBe('POST');
    expect(endpoint.seen[1]!.key).toBe(KEY);
    expect(endpoint.seen[1]!.body).toContain(SECRET_TEXT);
  });

  it('follows a 308 to the same origin on a streaming request with the key and the body', async () => {
    const endpoint = await serve((req, res, s) => {
      if (req.url?.startsWith('/v1/messages')) {
        res.writeHead(308, { Location: '/moved/v1/messages' });
        res.end();
        return;
      }
      answer(res, s.seen.at(-1)!.body);
    });

    const msg = await client(endpoint.port).beta.messages.stream(params).finalMessage();
    expect(msg.content.some((b) => b.type === 'text' && b.text === 'ok')).toBe(true);
    expect(endpoint.seen.map((s) => s.path.split('?')[0])).toEqual(['/v1/messages', '/moved/v1/messages']);
    expect(endpoint.seen[1]!.key).toBe(KEY);
    expect(endpoint.seen[1]!.body).toContain(SECRET_TEXT);
  });

  it('refuses a 302 to the same origin, which would turn the POST into a GET', async () => {
    const endpoint = await serve((req, res, s) => {
      if (req.url?.startsWith('/v1/messages')) {
        res.writeHead(302, { Location: '/moved/v1/messages' });
        res.end();
        return;
      }
      answer(res, s.seen.at(-1)!.body);
    });

    const err = await client(endpoint.port).beta.messages.create(params).catch((e: unknown) => e);
    expect((err as APIError).status).toBe(302);
    expect((err as Error).message).toContain('the endpoint answered with a redirect lynox does not follow for a completion');
    expect(endpoint.seen).toHaveLength(1);
  });

  it('refuses a 304 in its fixed words, as a 400 that is not retried', async () => {
    const endpoint = await serve((_req, res) => {
      res.writeHead(304);
      res.end();
    });

    const err = await client(endpoint.port).beta.messages.create(params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).status).toBe(400);
    expect((err as Error).message).toContain('a redirect without a usable location (the endpoint answered 304)');
    expect(isRetryable(err)).toBe(false);
    expect(endpoint.seen).toHaveLength(1);
  });

  it('reports a failed same-origin hop as a connection failure the agent classifies as retryable', async () => {
    const endpoint = await serve((req, res) => {
      if (req.url?.startsWith('/v1/messages')) {
        res.writeHead(307, { Location: '/moved/v1/messages' });
        res.end();
        return;
      }
      req.socket.destroy();
    });

    const err = await client(endpoint.port).beta.messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APIConnectionError);
    expect((err as APIError).status).toBeUndefined();
    expect(((err as Error).cause as Error).message).toBe('Anthropic API error: the redirect target could not be requested');
    expect(isRetryable(err)).toBe(true);
    expect(endpoint.seen.map((s) => s.path.split('?')[0])).toEqual(['/v1/messages', '/moved/v1/messages']);
  });

  it('refuses a Request', async () => {
    await expect(anthropicFetch(new Request('http://127.0.0.1:1/v1/messages'))).rejects.toThrow('the model client passes a URL, not a Request');
  });

  it('CONTROL: the client still completes against a base that does not redirect', async () => {
    const endpoint = await serve((_req, res, s) => answer(res, s.seen.at(-1)!.body));

    const msg = await client(endpoint.port).beta.messages.stream(params).finalMessage();
    expect(msg.content.some((b) => b.type === 'text' && b.text === 'ok')).toBe(true);
    expect(endpoint.seen).toHaveLength(1);
    expect(endpoint.seen[0]!.key).toBe(KEY);
  });
});
