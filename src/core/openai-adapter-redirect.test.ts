import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { OpenAIAdapter, postFollowingSameOrigin } from './openai-adapter.js';
import { reducedErrorText } from './error-egress.js';
import { isRetryable } from './agent.js';

/**
 * The OpenAI-compatible client follows a redirect in its own code: a 307/308 to the same origin is
 * followed with the key and the body, a redirect to another origin is refused, so the other host
 * gets no request at all, neither the key nor the conversation. Two local servers on different
 * ports are two origins.
 */

interface Seen { path: string; method: string; authorization: string | undefined; body: string }
interface Server { port: number; seen: Seen[]; close: () => Promise<void> }

function startServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<Server> {
  const seen: Seen[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
      req.on('end', () => {
        seen.push({ path: req.url ?? '', method: req.method ?? '', authorization: req.headers.authorization, body });
        handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ port, seen, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

function completion(res: ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ id: 'r-1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const KEY = 'placeholder-endpoint-key-0000';
const SECRET_TEXT = 'conversation-text-that-must-stay';

describe('OpenAI-compatible endpoint redirects', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
  });

  async function serve(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<Server> {
    const s = await startServer(handler);
    servers.push(s);
    return s;
  }

  function post(url: string): Promise<Response> {
    return postFollowingSameOrigin(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: SECRET_TEXT }),
    });
  }

  it('refuses a redirect to another origin, and the other host gets no request', async () => {
    const other = await serve((_req, res) => completion(res));
    const endpoint = await serve((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${other.port}/chat/completions` });
      res.end();
    });

    await expect(post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`))
      .rejects.toThrow('OpenAI-compatible API error 307: the endpoint redirected to another host, port or scheme; lynox did not follow it, so neither the key nor the conversation was sent there. If the endpoint moved, set its new address as the base URL');
    expect(endpoint.seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('follows a 307 to the same origin with the key and the body', async () => {
    const endpoint = await serve((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(307, { Location: '/v2/chat/completions' });
        res.end();
        return;
      }
      completion(res);
    });

    const res = await post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`);
    expect(res.status).toBe(200);
    await res.text();
    expect(endpoint.seen.map((s) => s.path)).toEqual(['/v1/chat/completions', '/v2/chat/completions']);
    expect(endpoint.seen[1]!.method).toBe('POST');
    expect(endpoint.seen[1]!.authorization).toBe(`Bearer ${KEY}`);
    expect(endpoint.seen[1]!.body).toContain(SECRET_TEXT);
  });

  it('follows a 308 to the same origin with the key and the body', async () => {
    const endpoint = await serve((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(308, { Location: '/v1/chat/completions/' });
        res.end();
        return;
      }
      completion(res);
    });

    const res = await post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`);
    expect(res.status).toBe(200);
    await res.text();
    expect(endpoint.seen.map((s) => s.path)).toEqual(['/v1/chat/completions', '/v1/chat/completions/']);
    expect(endpoint.seen[1]!.authorization).toBe(`Bearer ${KEY}`);
    expect(endpoint.seen[1]!.body).toContain(SECRET_TEXT);
  });

  it('keeps its fixed words where an error leaves reduced', async () => {
    const other = await serve((_req, res) => completion(res));
    const endpoint = await serve((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${other.port}/chat/completions` });
      res.end();
    });

    const err = await post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`).catch((e: unknown) => e);
    expect(reducedErrorText(err)).toBe('OpenAI-compatible API error 307: the endpoint redirected to another host, port or scheme; lynox did not follow it, so neither the key nor the conversation was sent there. If the endpoint moved, set its new address as the base URL');
  });

  it('reports a failed same-origin hop in fixed words, not the runtime\'s, and classifies it as retryable', async () => {
    const endpoint = await serve((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(307, { Location: '/v2/chat/completions' });
        res.end();
        return;
      }
      req.socket.destroy();
    });

    const err = await post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('OpenAI-compatible API error: the redirect target could not be requested');
    // The runtime's failure stays as the cause, so a dropped connection is still read as transient.
    expect((err as Error).cause).toBeInstanceOf(Error);
    expect(isRetryable(err)).toBe(true);
  });

  it('refuses a 302 to the same origin, which would turn the POST into a GET', async () => {
    const endpoint = await serve((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(302, { Location: '/v2/chat/completions' });
        res.end();
        return;
      }
      completion(res);
    });

    await expect(post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`))
      .rejects.toThrow('OpenAI-compatible API error 302: the endpoint answered with a redirect lynox does not follow for a completion');
    expect(endpoint.seen).toHaveLength(1);
  });

  it('stops after five same-origin redirects', async () => {
    const endpoint = await serve((_req, res) => {
      res.writeHead(308, { Location: '/v1/chat/completions' });
      res.end();
    });

    await expect(post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`))
      .rejects.toThrow('OpenAI-compatible API error 308: too many redirects');
    expect(endpoint.seen).toHaveLength(6);
  });

  it('refuses a redirect without a location', async () => {
    const endpoint = await serve((_req, res) => {
      res.writeHead(307);
      res.end();
    });

    await expect(post(`http://127.0.0.1:${endpoint.port}/v1/chat/completions`))
      .rejects.toThrow('OpenAI-compatible API error 307: a redirect without a usable location');
  });

  it('the adapter sends its completion through it: a redirect to another origin reaches no other host', async () => {
    const other = await serve((_req, res) => completion(res));
    const endpoint = await serve((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${other.port}/chat/completions` });
      res.end();
    });
    const adapter = new OpenAIAdapter({ baseURL: `http://127.0.0.1:${endpoint.port}/v1`, apiKey: KEY, modelId: 'test-model' });

    await expect(adapter.beta.messages.stream({
      model: 'test-model', max_tokens: 10, messages: [{ role: 'user', content: SECRET_TEXT }],
    }).finalMessage()).rejects.toThrow('the endpoint redirected to another host');
    expect(endpoint.seen.length).toBeGreaterThan(0);
    expect(endpoint.seen.every((s) => s.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(other.seen).toEqual([]);
  });

  it('CONTROL: the adapter still completes against an endpoint that does not redirect', async () => {
    const endpoint = await serve((_req, res) => completion(res));
    const adapter = new OpenAIAdapter({ baseURL: `http://127.0.0.1:${endpoint.port}/v1`, apiKey: KEY, modelId: 'test-model' });

    const msg = await adapter.beta.messages.stream({
      model: 'test-model', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }],
    }).finalMessage();
    expect(msg.content.some((b) => b.type === 'text' && b.text === 'ok')).toBe(true);
    expect(endpoint.seen[0]!.path).toBe('/v1/chat/completions');
  });
});
