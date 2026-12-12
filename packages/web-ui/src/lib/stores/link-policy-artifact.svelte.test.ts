import { describe, it, expect, vi, afterEach } from 'vitest';
import { linkPolicyOfArtifact, NO_KNOWN_TARGETS } from './link-policy.js';

afterEach(() => vi.unstubAllGlobals());

const allowedOf = async (artifact: { threadId: string; allowedTargets?: unknown }): Promise<string[]> => {
	const policy = await linkPolicyOfArtifact(artifact);
	return policy.links === 'checked' ? [...policy.allowed] : ['foreign'];
};

describe('the links of an artifact', () => {
	it('one a run with no chat saved shows as links what its run opened', async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		expect(await allowedOf({ threadId: '', allowedTargets: [{ address: 'https://www.gold.de/kurse/goldpreis/', source: 'read' }] }))
			.toEqual(['https://www.gold.de/kurse/goldpreis/']);
		// Served with the artifact: nothing more is asked.
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('one with no chat and no set shows every target as text', async () => {
		expect(await linkPolicyOfArtifact({ threadId: '' })).toBe(NO_KNOWN_TARGETS);
		expect(await allowedOf({ threadId: '', allowedTargets: 'https://www.gold.de/' })).toEqual([]);
	});

	it('one a chat made reads its chat\'s set, not one served with it', async () => {
		const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ allowedTargets: [{ address: 'https://own.example/', source: 'read' }] })));
		vi.stubGlobal('fetch', fetchSpy);
		expect(await allowedOf({ threadId: 'chat-art-1', allowedTargets: [{ address: 'https://www.gold.de/', source: 'read' }] })).toEqual(['https://own.example/']);
		expect(String((fetchSpy.mock.calls[0] as unknown[])[0])).toContain('/threads/chat-art-1/messages');
	});

	it('the same artifact gets the same answer, so a render does not wait again', () => {
		const artifact = { threadId: '', allowedTargets: [] };
		expect(linkPolicyOfArtifact(artifact)).toBe(linkPolicyOfArtifact(artifact));
	});
});
