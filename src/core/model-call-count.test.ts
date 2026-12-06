import { afterEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { currentRunScopeHandle, openPendingRunGroup, openRunGroup, startModelCall, markModelCallsUncountable, type RunScopeHandle } from './run-group.js';
import { countModelCalls, markModelCallsOnUse } from './model-call-count.js';
import { withWireRules } from './llm-wire-rules.js';
import { createLLMClient } from './llm-client.js';
import { refusingClient } from './contained-providers.js';

/** An Anthropic-form placeholder: a client refuses a key of another form for api.anthropic.com. */
const ANTHROPIC_TEST_KEY = ['sk', 'ant', 'test', 't'.repeat(24)].join('-');

/** Run `fn` in a fresh run scope and hand it that scope's handle. */
function inRun<T>(fn: (h: RunScopeHandle) => T): T {
  return openPendingRunGroup(() => fn(currentRunScopeHandle()!));
}

const tick = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 0));

afterEach(() => { vi.unstubAllGlobals(); });

describe('the run scope counts model requests', () => {
  it('counts a request until it ends, and ending it twice ends it once', () => {
    inRun((h) => {
      const before = h.quietSince();
      expect(before).not.toBeNull();
      const a = startModelCall();
      const b = startModelCall();
      expect(h.quietSince()).toBeNull();
      a();
      a();
      expect(h.quietSince(), 'b is still open').toBeNull();
      b();
      expect(h.quietSince()).not.toBeNull();
    });
  });

  it('counts nothing and throws nothing outside a run', () => {
    expect(currentRunScopeHandle()).toBeNull();
    const end = startModelCall();
    expect(() => { end(); markModelCallsUncountable(); }).not.toThrow();
  });

  it('keeps a run that sent an uncountable request from reading as quiet, for good', () => {
    inRun((h) => {
      markModelCallsUncountable();
      startModelCall()();
      expect(h.quietSince()).toBeNull();
    });
  });

  it('counts a request of a child started inside the run in the run\'s own scope, and none in another run', async () => {
    let other!: RunScopeHandle;
    const childDone = openPendingRunGroup(async () => {
      const h = currentRunScopeHandle()!;
      openRunGroup('other', () => { other = currentRunScopeHandle()!; });
      let end!: () => void;
      const child = (async () => { await tick(); end = startModelCall(); })();
      await child;
      expect(h.quietSince()).toBeNull();
      expect(other.quietSince(), 'another run is not touched').not.toBeNull();
      end();
      expect(h.quietSince()).not.toBeNull();
    });
    await childDone;
  });
});

/** A fake Claude-wire surface: create/countTokens return what `reply` gives, stream a stream with `done`. */
function fakeClient(reply: () => unknown, streamDone: () => Promise<void>): Anthropic {
  const surface = {
    create: vi.fn(reply),
    countTokens: vi.fn(reply),
    stream: vi.fn(() => ({ done: streamDone, finalMessage: () => Promise.resolve({}) })),
    parse: vi.fn(() => Promise.resolve({})),
    batches: { create: vi.fn(() => Promise.resolve({})) },
  };
  return { messages: surface, beta: { messages: { ...surface, batches: { create: vi.fn(() => Promise.resolve({})) } } } } as unknown as Anthropic;
}

describe('a counted client', () => {
  it('counts create until its promise settles, resolved or rejected', async () => {
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const c = countModelCalls(fakeClient(() => new Promise((res, rej) => { resolve = res; reject = rej; }), () => Promise.resolve()));
    await inRun(async (h) => {
      const p = c.messages.create({} as never);
      expect(h.quietSince()).toBeNull();
      resolve({});
      await p;
      await tick();
      expect(h.quietSince()).not.toBeNull();
      const q = c.beta.messages.create({} as never) as unknown as Promise<unknown>;
      expect(h.quietSince()).toBeNull();
      reject(new Error('the API answered 500'));
      await expect(q).rejects.toThrow('500');
      await tick();
      expect(h.quietSince()).not.toBeNull();
    });
  });

  it('ends a counted request that throws before it returns', () => {
    const c = countModelCalls(fakeClient(() => { throw new Error('bad params'); }, () => Promise.resolve()));
    inRun((h) => {
      expect(() => c.messages.countTokens({} as never)).toThrow('bad params');
      expect(h.quietSince()).not.toBeNull();
    });
  });

  it('counts a stream until its done() settles, and ends one that fails', async () => {
    let finish!: () => void;
    let fail!: (e: unknown) => void;
    const c = countModelCalls(fakeClient(() => Promise.resolve({}), () => new Promise<void>((res, rej) => { finish = res; fail = rej; })));
    await inRun(async (h) => {
      c.messages.stream({} as never);
      expect(h.quietSince()).toBeNull();
      finish();
      await tick();
      expect(h.quietSince()).not.toBeNull();
      c.beta.messages.stream({} as never);
      expect(h.quietSince()).toBeNull();
      fail(new Error('aborted'));
      await tick();
      expect(h.quietSince()).not.toBeNull();
    });
  });

  it('marks the run for a streaming create made outside a stream() call, also once its promise settled', async () => {
    const c = countModelCalls(fakeClient(() => Promise.resolve({}), () => Promise.resolve()));
    await inRun(async (h) => { await c.messages.create({ stream: true } as never); await tick(); expect(h.quietSince()).toBeNull(); });
    await inRun(async (h) => { await c.beta.messages.create({ stream: true } as never); await tick(); expect(h.quietSince()).toBeNull(); });
  });

  it('marks the run when a stream has no done(), or on a method it does not count', async () => {
    const noDone = countModelCalls({ messages: { stream: () => ({}) }, beta: { messages: {} } } as unknown as Anthropic);
    inRun((h) => { noDone.messages.stream({} as never); expect(h.quietSince()).toBeNull(); });
    const c = countModelCalls(fakeClient(() => Promise.resolve({}), () => Promise.resolve()));
    // Awaited before the check: a request still counted also reads null while it is open.
    await inRun(async (h) => { await c.messages.parse({} as never); await tick(); expect(h.quietSince()).toBeNull(); });
    await inRun(async (h) => { await c.messages.batches.create({} as never); await tick(); expect(h.quietSince()).toBeNull(); });
  });

  it('counts a real SDK stream behind the wire rules until it ends, on success and on a failed request', async () => {
    const sse = [
      'event: message_start', `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })}`, '',
      'event: message_delta', `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })}`, '',
      'event: message_stop', `data: ${JSON.stringify({ type: 'message_stop' })}`, '', '',
    ].join('\n');
    let ok = true;
    const fetchFn = vi.fn(async () => ok
      ? new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'x' } }), { status: 500, headers: { 'content-type': 'application/json' } }));
    const c = countModelCalls(withWireRules(new Anthropic({ apiKey: 'test', fetch: fetchFn as unknown as typeof fetch, maxRetries: 0 })));
    // Both surfaces: the engine streams through beta.messages.
    const surfaces = [
      (p: Record<string, unknown>) => c.messages.stream(p as never),
      (p: Record<string, unknown>) => c.beta.messages.stream(p as never),
    ];
    for (const stream of surfaces) {
      ok = true;
      await inRun(async (h) => {
        const s = stream({ model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
        expect(h.quietSince()).toBeNull();
        await s.finalMessage();
        await tick();
        expect(h.quietSince(), 'ended, and not marked by the SDK\'s own streaming create').not.toBeNull();
        ok = false;
        const f = stream({ model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
        expect(h.quietSince()).toBeNull();
        await expect(f.finalMessage()).rejects.toThrow();
        await tick();
        expect(h.quietSince()).not.toBeNull();
      });
    }
  });

  it('lets no streaming create through uncounted after a stream() call that threw', async () => {
    const c = countModelCalls({
      messages: { stream: () => { throw new Error('bad params'); }, create: () => Promise.resolve({}) },
      beta: { messages: {} },
    } as unknown as Anthropic);
    await inRun(async (h) => {
      expect(() => c.messages.stream({} as never)).toThrow('bad params');
      await c.messages.create({ stream: true } as never);
      await tick();
      expect(h.quietSince(), 'the streaming create outside a stream() call marked the run').toBeNull();
    });
  });
});

describe('a client the run cap cannot count', () => {
  it('marks the run on any request, so the run never reads as quiet', async () => {
    const adapterLike = markModelCallsOnUse({
      messages: { create: () => Promise.resolve({}) },
      beta: { messages: { stream: () => ({ async *[Symbol.asyncIterator]() { /* lazy */ } }), create: () => Promise.resolve({}) } },
    } as unknown as Anthropic);
    inRun((h) => { adapterLike.beta.messages.stream({} as never); expect(h.quietSince()).toBeNull(); });
    await inRun(async (h) => { await adapterLike.messages.create({} as never); await tick(); expect(h.quietSince()).toBeNull(); });
  });

  it('marks the run when the refusing client throws, both surfaces sharing one object', () => {
    const c = markModelCallsOnUse(refusingClient());
    inRun((h) => { expect(() => c.beta.messages.stream({} as never)).toThrow(); expect(h.quietSince()).toBeNull(); });
    inRun((h) => { expect(() => c.messages.create({} as never)).toThrow(); expect(h.quietSince()).toBeNull(); });
  });
});

describe('createLLMClient wraps every client it returns', () => {
  it('counts an Anthropic client\'s requests', async () => {
    let resolve!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { resolve = r; })));
    const c = createLLMClient({ provider: 'anthropic', apiKey: ANTHROPIC_TEST_KEY });
    await inRun(async (h) => {
      const p = c.messages.countTokens({ model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] });
      expect(h.quietSince(), 'counted while open, not marked').toBeNull();
      for (let i = 0; i < 50 && resolve === undefined; i++) await tick();
      resolve(new Response(JSON.stringify({ input_tokens: 3 }), { status: 200, headers: { 'content-type': 'application/json' } }));
      await p;
      await tick();
      expect(h.quietSince(), 'ended, so it was counted and not marked').not.toBeNull();
    });
  });

  it('marks the run for a request through the refusing client it returns on a contained instance', () => {
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
    try {
      const c = createLLMClient({ provider: 'vertex' });
      inRun((h) => {
        expect(() => c.messages.create({ model: 'm', max_tokens: 1, messages: [] } as never)).toThrow();
        // Counted, the refused request would have ended and the run would read as quiet.
        expect(h.quietSince()).toBeNull();
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('marks the run for a request through the OpenAI-compatible adapter, also once the request has ended', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('connection refused'))));
    const c = createLLMClient({ provider: 'openai', apiBaseURL: 'http://127.0.0.1:9', apiKey: 'k', openaiModelId: 'm' });
    inRun((h) => { c.beta.messages.stream({ model: 'm', max_tokens: 1, messages: [] } as never); expect(h.quietSince()).toBeNull(); });
    await inRun(async (h) => {
      await expect(c.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] } as never)).rejects.toThrow();
      await tick();
      // Counted, the run would read as quiet again once the request ended; marked, it never does.
      expect(h.quietSince()).toBeNull();
    });
  });
});
