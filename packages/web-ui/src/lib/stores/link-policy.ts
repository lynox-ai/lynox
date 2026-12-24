import { getApiBase } from '../config.svelte.js';
import { targetKey, type LinkPolicy, type UncheckedWords } from '../utils/allowed-targets.js';
import { tf, tfIn, type Locale } from '../i18n.svelte.js';

/** The policy for text with no conversation of its own to know targets from: every target is text. */
export const NO_KNOWN_TARGETS: LinkPolicy = { links: 'checked', allowed: new Set() };

/** A mail body in the Inbox: received, or sent after the owner confirmed it. Unchecked, as before. */
export const FOREIGN_MAIL: LinkPolicy = { links: 'foreign' };

/** The words a link or image shown as text reads with, in the current language. */
export const UNCHECKED_WORDS: UncheckedWords = {
	link: (text, address) => tf('markdown.link_unchecked', { text, address }),
	bare: (address) => tf('markdown.link_unchecked_bare', { address }),
	image: (address) => tf('markdown.image_unchecked', { address }),
};

/** The same words in a given language: an engine confirmation's text reads in the language it is worded in. */
export function uncheckedWordsIn(locale: Locale): UncheckedWords {
	return {
		link: (text, address) => tfIn(locale, 'markdown.link_unchecked', { text, address }),
		bare: (address) => tfIn(locale, 'markdown.link_unchecked_bare', { address }),
		image: (address) => tfIn(locale, 'markdown.image_unchecked', { address }),
	};
}

/** The exact targets of a served `allowedTargets` list; anything else in it is dropped. */
export function targetSet(list: unknown): ReadonlySet<string> {
	const out = new Set<string>();
	if (Array.isArray(list)) {
		for (const entry of list) {
			const address = (entry as { address?: unknown } | null)?.address;
			const key = typeof address === 'string' ? targetKey(address) : null;
			if (key !== null) out.add(key);
		}
	}
	return out;
}

/**
 * The link policy for text of the conversation `threadId` (a run's answer, a saved artifact): the
 * targets the engine serves with the thread. No thread, or none it can read: the empty set.
 */
export function linkPolicyOfThread(threadId: string): Promise<LinkPolicy> {
	if (threadId === '') return Promise.resolve(NO_KNOWN_TARGETS);
	// One request per thread and page view: a render asks again on every update. A set that grew
	// since only shows fewer links, never more.
	let pending = loaded.get(threadId);
	if (pending === undefined) {
		pending = fetchPolicy(threadId);
		loaded.set(threadId, pending);
	}
	return pending;
}

const loaded = new Map<string, Promise<LinkPolicy>>();

/**
 * The link policy of an artifact: one a chat made reads its chat's targets; one a run with no chat
 * made arrives with its run's targets (`allowedTargets`, served with the artifact). Neither: every
 * target is text. One promise per artifact as loaded, so a render does not wait again.
 */
export function linkPolicyOfArtifact(artifact: { readonly threadId: string; readonly allowedTargets?: unknown }): Promise<LinkPolicy> {
	if (artifact.threadId !== '') return linkPolicyOfThread(artifact.threadId);
	let pending = ofArtifact.get(artifact);
	if (pending === undefined) {
		pending = Promise.resolve(Array.isArray(artifact.allowedTargets) ? { links: 'checked', allowed: targetSet(artifact.allowedTargets) } : NO_KNOWN_TARGETS);
		ofArtifact.set(artifact, pending);
	}
	return pending;
}

const ofArtifact = new WeakMap<object, Promise<LinkPolicy>>();

/**
 * The link policy of a run's answer in the run history. A run of a chat reads its chat's targets. A
 * run naming no chat (a sub-agent of a step of a run with no chat) reads the targets the engine
 * serves with that run's entry (`allowedTargets`): the set of the run it ran in, as the engine finds
 * it, only those the answer names. Any other run, or an entry that cannot be read: every target is
 * text. One request per run while the app is loaded: the answer is kept until the page is reloaded,
 * so a failed or empty one keeps every target as text until then.
 */
export function linkPolicyOfHistoryRun(run: { readonly id: string; readonly session_id: string; readonly spawn_parent_id?: string | null | undefined }): Promise<LinkPolicy> {
	if (run.session_id) return linkPolicyOfThread(run.session_id);
	if (!run.spawn_parent_id || run.id === '') return Promise.resolve(NO_KNOWN_TARGETS);
	let pending = ofHistoryRun.get(run.id);
	if (pending === undefined) {
		pending = fetchRunPolicy(run.id);
		ofHistoryRun.set(run.id, pending);
	}
	return pending;
}

const ofHistoryRun = new Map<string, Promise<LinkPolicy>>();

async function fetchRunPolicy(runId: string): Promise<LinkPolicy> {
	try {
		const res = await fetch(`${getApiBase()}/history/runs/${encodeURIComponent(runId)}`);
		if (!res.ok) return NO_KNOWN_TARGETS;
		const data = (await res.json()) as { allowedTargets?: unknown };
		return Array.isArray(data.allowedTargets) ? { links: 'checked', allowed: targetSet(data.allowedTargets) } : NO_KNOWN_TARGETS;
	} catch {
		return NO_KNOWN_TARGETS;
	}
}

async function fetchPolicy(threadId: string): Promise<LinkPolicy> {
	try {
		const res = await fetch(`${getApiBase()}/threads/${encodeURIComponent(threadId)}/messages?limit=1`);
		if (!res.ok) return NO_KNOWN_TARGETS;
		const data = (await res.json()) as { allowedTargets?: unknown };
		return { links: 'checked', allowed: targetSet(data.allowedTargets) };
	} catch {
		return NO_KNOWN_TARGETS;
	}
}
