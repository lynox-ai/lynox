// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { workflowRunsOnScreen } from '../utils/workflow-progress.js';

// A turn can start several workflows, also at the same time, and two workflows may name their steps
// alike. Each run has its own card, built from the events that carry that run's id. A re-attach to a
// run opens with the state of every workflow of the turn, so a chat opened again has its cards.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

interface Live {
	response: Response;
	/** Puts one event on the stream, with an `id:` line when a seq is given. */
	send: (type: string, data: Record<string, unknown>, seq?: number) => void;
	close: () => void;
}

/** An SSE answer that stays open until `close`. */
function liveStream(): Live {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const enc = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return {
		response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
		send: (type, data, seq) => { ctrl.enqueue(enc.encode(`${seq !== undefined ? `id: ${seq}\n` : ''}event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)); },
		close: () => { try { ctrl.close(); } catch { /* closed */ } },
	};
}

const RUN_ID = 'cccccccc-3333-4333-8333-cccccccccccc';
const STEPS = [{ id: 'recherche', task: 'look' }, { id: 'speichern', task: 'save', inputFrom: ['recherche'] }];

let store: Store;
let transcript: unknown;
let attached: Live[];
let live: Live;

beforeEach(async () => {
	localStorage.clear();
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	transcript = { messages: [], activeRun: null };
	attached = [];
	live = liveStream();
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (url.endsWith('/run')) return live.response;
		if (url.includes(`/runs/${RUN_ID}/stream`)) { const s = liveStream(); attached.push(s); return s.response; }
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json(transcript);
	}));
});
afterEach(() => {
	live.close();
	for (const s of attached) s.close();
	vi.unstubAllGlobals();
	localStorage.clear();
});

const cards = () => workflowRunsOnScreen(store.getMessages());
const states = () => cards().map((c) => [c.name, ...c.steps.map((s) => `${s.id}:${s.status}`)]);

describe('two workflows with the same step ids in one turn', () => {
	it('gives each run its own card, and an event changes only the card of its run', async () => {
		void store.sendMessage('start both');
		await settle();
		live.send('pipeline_start', { pipelineId: 'run-a', name: 'Alpha', steps: STEPS });
		live.send('pipeline_start', { pipelineId: 'run-b', name: 'Beta', steps: STEPS });
		live.send('pipeline_progress', { pipelineId: 'run-a', stepId: 'recherche', status: 'started' });
		live.send('pipeline_progress', { pipelineId: 'run-b', stepId: 'recherche', status: 'started' });
		live.send('pipeline_progress', { pipelineId: 'run-a', stepId: 'recherche', status: 'completed', durationMs: 21_000 });
		live.send('pipeline_progress', { pipelineId: 'run-a', stepId: 'speichern', status: 'started' });
		live.send('pipeline_progress', { pipelineId: 'run-a', stepId: 'speichern', status: 'completed', durationMs: 8_600 });
		await settle();
		expect(states()).toEqual([
			['Alpha', 'recherche:completed', 'speichern:completed'],
			['Beta', 'recherche:running', 'speichern:pending'],
		]);
		expect(cards()[1]!.steps[0]!.durationMs, 'the other run\'s duration does not reach this one').toBeUndefined();
	});

	it('shows no card for progress that names no run, or a run whose start never came', async () => {
		void store.sendMessage('start');
		await settle();
		live.send('pipeline_progress', { stepId: 'cost-estimate', status: 'started', detail: '2 steps' });
		live.send('pipeline_progress', { pipelineId: 'unknown', stepId: 'recherche', status: 'started' });
		await settle();
		expect(cards()).toEqual([]);
		live.send('pipeline_start', { pipelineId: 'run-a', name: 'Alpha', steps: STEPS });
		await settle();
		expect(states(), 'positive control: the stream is read').toEqual([['Alpha', 'recherche:pending', 'speichern:pending']]);
	});
});

describe('a message dictated while a workflow runs', () => {
	it('leaves the cards on screen, also once its bubble shows the text', async () => {
		void store.sendMessage('start');
		await settle();
		live.send('pipeline_start', { pipelineId: 'run-a', name: 'Alpha', steps: STEPS });
		await settle();
		expect(cards(), 'positive control: a card before the dictation').toHaveLength(1);
		const at = store.pushPlaceholder('transcribing');
		expect(store.getMessages().at(-1)?.role, 'positive control: the bubble is the last message').toBe('user');
		expect(cards()).toHaveLength(1);
		store.updatePlaceholder(at, 'the text so far');
		expect(store.getMessages().at(-1)?.content, 'the bubble shows the text').toBe('the text so far');
		expect(cards()).toHaveLength(1);
	});
});

describe('a chat left and opened again while its workflows run', () => {
	it('has the cards again, with the time the running step has taken', async () => {
		void store.sendMessage('start both');
		await settle();
		live.send('pipeline_start', { pipelineId: 'run-a', name: 'Alpha', steps: STEPS }, 1);
		await settle();
		expect(cards(), 'positive control: a card before leaving').toHaveLength(1);

		transcript = {
			messages: [{ role: 'user', content: 'start both' }, { role: 'assistant', content: 'Starting.' }],
			activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 5 },
		};
		await store.resumeThread('t1');
		await settle();
		expect(attached, 'positive control: the run is attached').toHaveLength(1);
		// What the server opens a re-attach with: the state, without `id:` lines.
		const s = attached[0]!;
		s.send('pipeline_start', { pipelineId: 'run-a', name: 'Alpha', steps: STEPS, elapsed: 90 });
		s.send('pipeline_progress', { pipelineId: 'run-a', stepId: 'recherche', status: 'started', elapsed: 84 });
		s.send('pipeline_start', { pipelineId: 'run-b', name: 'Beta', steps: STEPS, elapsed: 90 });
		s.send('pipeline_progress', { pipelineId: 'run-b', stepId: 'recherche', status: 'completed', durationMs: 5_000 });
		await settle();
		expect(store.getIsStreaming()).toBe(true);
		expect(states()).toEqual([
			['Alpha', 'recherche:running', 'speichern:pending'],
			['Beta', 'recherche:completed', 'speichern:pending'],
		]);
		const ago = (at: number | null | undefined): number => Math.round((Date.now() - at!) / 1000);
		expect(ago(cards()[0]!.steps[0]!.startedAt), 'the step counts on from 84 s').toBe(84);
		expect(ago(store.getRunStartedAt()), 'and the run from 90 s').toBe(90);
	});
});
