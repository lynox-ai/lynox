<script lang="ts">
	import { consentAnswer, consentDoorRoute, consentTakesText, type ConsentKind } from '../contract/prompt.js';
	import { ANSWERED_RUNNING_KEY, ANSWERED_STATE_KEY, answeredState, type AnsweredState, type RunningState } from '../utils/answered-state.js';
	import { getLinkPolicy } from '../stores/chat.svelte.js';
	import { uncheckedWordsIn } from '../stores/link-policy.js';
	import { isAccessEnded } from '../stores/session.svelte.js';
	import { insertChecked } from '../utils/allowed-targets.js';
	import { consentButtons, isGuardConsent, isToolConsent } from '../utils/consent-buttons.js';
	import {
		sendMessage,
		retryFailedTurn,
		sendHeldMessage,
		removeHeldMessage,
		abortRun,
		replyPermission,
		replyPermissionTabs,
		postTabProgress,
		getPendingTabsPrompt,
		getMessages,
		pushPlaceholder,
		updatePlaceholder,
		removePlaceholder,
		getIsStreaming,
		getStreamingActivity,
		getStreamingToolName,
		getStreamingToolPhase,
		getCurrentToolStartedAt,
		getLastEventAt,
		getCompletedTextBlockGen,
		getCompletedTextBlock,
		getQueueLength,
		getPendingPermission,
		getPendingSecretPrompt,
		getSecretPromptGeneration,
		submitSecret,
		secretSubmitToast,
		cancelSecret,
		getPendingMailConnect,
		getPendingTestQuestion,
		getMailConnectGeneration,
		submitMailConnect,
		cancelMailConnect,
		getChatError,
		getUnmatchedAnswerCount,
		getChatErrorDetail,
		getRetryStatus,
		getIsOffline,
		clearError,
		cancelQueue,
		removeQueuedMessage,
		takeFollowUp,
		getContextBudget,
		getCompactionOffer,
		getPendingChangeset,
		getRollbackStopped,
		sendBlockedByReview,
		getChangesetLoading,
		submitChangesetReview,
		getSessionId,
		ensureSession,
		reconcileThread,
		compactNow,
		getIsCompacting,
		getPendingPrompt,
		getRunStartedAt,
		getRunPromptCount,
		getRunInterrupted,
		retryInterruptedRun,
		dismissInterruptedRun,
		retireKnowledge,
		getThreadPendingCount,
		reviewKnowledge,
		getThreadContained,
		getThreadContainedUnknown,
		getThreadReadRefusal,
		getContainedOrigin,
		getContainedPrefill,
		registerComposerDraft,
		registerKeyRefusalReset,
		registerRecordedAnswer,
		planInNewChat,
		getWayBackOrigin,
		getWayBackPrefill,
		returnToOriginChat,
		newChat,
		type FileAttachment,
		type UsageInfo,
		type ToolCallInfo,
		type ChatMessage,
		getBudgetAudience,
		learnBudgetAudience,
		isInstanceSelfHosted,
	} from '../stores/chat.svelte.js';
	import type { PromptOrigin } from '../utils/prompt-origin.js';
	import { getArtifacts, getSessionArtifacts, loadArtifacts } from '../stores/artifacts.svelte.js';
	import { getApiBase, getDemoMode } from '../config.svelte.js';
	import { isDiagnosticsEnabled } from '../stores/diagnostics.svelte.js';
	import { footerChipSeparator, footerStatParts } from '../stores/chat-usage.js';
	import { formatCompactionDelta } from '../stores/compaction-result.js';
	import { shownFollowUps as chipsAsShown, taskPreview } from '../stores/follow-ups.js';
	import { bulkRunHref, followUpsWithoutRun } from '../stores/planned-bulk-run.js';
	import { batchTotals, foldToolRows, joinsToolRow, toolOutcome, worstStatus } from '../stores/chat-attribution.js';
	import { approvalNoteLines } from './approvals.js';
	import { getApprovalsViewer } from '../stores/approvals.svelte.js';
	import { composerSendOptions, containedLineText, originLineKeys, planLockLineShown, refusalOffersNewChat, wayBackTarget } from '../stores/contained-way-out.js';
	import { getThreads } from '../stores/threads.svelte.js';
	import { configEpoch } from '../stores/config-epoch.svelte.js';
	import { containedNoticeKeys, containedTextKeys, CONTAINED_VIEW_OFF, readContainedView, type ContainedView } from '../stores/contained-text.js';
	import { formatCost } from '../format.js';
	import { knowledgeCauseKey } from '../stores/knowledge-chip.js';


	// Read through a derived so the banner tracks the store's rune rather than a snapshot
	// taken at mount — the count changes on thread switch and after a review.
	const threadPending = $derived(getThreadPendingCount());
	import { scrollFade } from '../utils/scroll-fade.js';
	import { hasVoicePrefix, stripVoicePrefix, MIC_SVG_PATH } from '../utils/voice-prefix.js';
	import { looksLikeSecret } from '../utils/secret-shapes.js';
	import { maskText } from '../utils/mask-text.js';
	import { stripNowMarker, stripLoadedContext } from '../utils/now-marker.js';
	import { scheduledTaskTurn } from '../utils/scheduled-task-turn.js';
	import { getToolIcon } from '../utils/tool-icons.js';
	import { sanitizeFramingField } from '../utils/chat-framing.js';
	import { promptExpiry } from '../utils/time.js';
	import { toolCallLabel as resolveToolCallLabel, HIDDEN_TOOLS, type ToolOutcome } from '../utils/tool-call-label.js';
	import { shouldRenderArtifactCard, parseArtifactIdFromResult, artifactFenceHeader, savedCardType } from '../utils/artifact-inline.js';
	import { prefersReducedMotion, scrollBehaviorForMotion } from '../utils/pipeline-status.js';
	import { renderPromptMarkdown, renderPromptSegments } from '../utils/prompt-markdown.js';
	import { contentBottomOf, contentLeftBelow, linesLeftBelow, readOnStep, splitPromptHead } from '../utils/prompt-head.js';
	import ChatBulkRuns from './ChatBulkRuns.svelte';
	import ChatKeywordCards from './ChatKeywordCards.svelte';
	import PromptQuestionField from './PromptQuestionField.svelte';
	import MarkdownRenderer from './MarkdownRenderer.svelte';
	import ChangesetReview from './ChangesetReview.svelte';
	import PipelineProgress from './PipelineProgress.svelte';
	import { waitingStep, workflowRunsOnScreen } from '../utils/workflow-progress.js';
	import PromptAnchor from './PromptAnchor.svelte';
	import ThinkingLine from './ThinkingLine.svelte';
	import AnsweredLine from './AnsweredLine.svelte';
	import FoldedLine from './FoldedLine.svelte';
	import { answeredLine } from '../utils/answered-line.js';
	import type { PromptSegment } from '../stores/chat.svelte.js';
	import { setPromptAttention, clearPromptAttention } from '../utils/prompt-attention.js';
	import StreamingActivityBar from './StreamingActivityBar.svelte';
	import AgentPresenceIcon from './AgentPresenceIcon.svelte';
	import ComposerModelPicker from './ComposerModelPicker.svelte';
	import ThreadModelControl from './ThreadModelControl.svelte';
	import OnboardingBasics from './OnboardingBasics.svelte';
	import { canChooseModel, isMandateSession, isOwnerSession, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import ProviderResetLine from './ProviderResetLine.svelte';
	import { t, tf, tIn, tfIn, getLocale, type Locale } from '../i18n.svelte.js';
	import { VALUE_BOX_CLASS, VALUE_BOX_NAME_KEY } from '../utils/value-box.js';
	import { tierName } from '../utils/tier-words.js';
	import { budgetNoteLines, splitAtLink, type BudgetNoteRef } from '../utils/budget-note.js';
	import { speakHttpFailureText, transcribeFailureText } from './voice-failure.js';
	import { currentQuote, currentGreeting, startWallClock } from '../stores/wall-clock.svelte.js';
	import { createMicSession, MicSessionReleased } from '../utils/mic-session.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { copyWithToast } from '../utils/clipboard.js';
	import { playSpeech, playSpeechQueued, stopSpeech, primeIosTts, getSpeakState, isSpeakActive, maybeShowPrivacyHint, type SpeakError } from '../stores/speak.svelte.js';
	import { ensureVoiceInfoProbed, isTtsAvailable, getSttProvider, isSttAvailable, isSpeechServiceOff } from '../stores/voice-info.svelte.js';
	import { isAutoSpeakEnabled } from '../stores/autospeak.svelte.js';
	import { isVoiceAutoSendEnabled } from '../stores/voice-autosend.svelte.js';
	import { goto, afterNavigate } from '$app/navigation';
	import { onMount, tick, untrack } from 'svelte';
	import PasskeyPrompt from './PasskeyPrompt.svelte';
	import { isMistralPresetBase } from '../utils/mistral-endpoint.js';
	import { keepEndInView } from '../utils/keep-end-in-view.js';
	import { streamSignalOf } from '../utils/stream-signal.js';

	// Welcome screen state
	let displayName = $state('');

	// Onboarding chips (sequential steps — all 3 in one thread)
	const ONBOARDING_CHIPS = [
		{ key: 'chip_1', descKey: 'chip_1_desc' },
		{ key: 'chip_2', descKey: 'chip_2_desc' },
		{ key: 'chip_3', descKey: 'chip_3_desc' },
	] as const;

	// Demo-mode chips — independent suggestion buttons that hit the seeded
	// tenant data directly. No state machine, no URL collection, no ask_user
	// round-trip. Locale flips the full set (meridian-demo = EN consultancy
	// scenario, nordberg-demo = DE manufacturer scenario) via i18n keys.
	const DEMO_CHIPS = [
		{ key: 'demo_chip_1', descKey: 'demo_chip_1_desc' },
		{ key: 'demo_chip_2', descKey: 'demo_chip_2_desc' },
		{ key: 'demo_chip_3', descKey: 'demo_chip_3_desc' },
	] as const;

	// Agent context prefixes — tell the agent exactly what to do per step.
	// Step 1: URL is collected in the UI, injected as {url} — no ask_user round-trip needed.
	// NOTE: do NOT prefix these with sequence markers like "[ONBOARDING N/3]".
	// Mistral observed the pattern in step 1's prompt and fabricated literal
	// "[ONBOARDING 2/3] ..." / "[ONBOARDING 3/3] ..." lines in the user-visible
	// chat output as "Next Steps" — leaking internal orchestration naming.
	// The agent doesn't need to know its step number; the chip UI tracks that.
	// D9v2 (Onboarding W1): captures route through the memory tool that is actually
	// registered — `{memoryTool}` is substituted per instance: DK-on → `remember`
	// (research-tainted turns land as Faden chips / pending_review the user confirms),
	// DK-off (the default) → `memory_store` (legacy flat save). Naming `remember`
	// unconditionally would reference a non-existent tool on the DK-off majority
	// (engine.ts registers remember XOR memory_store on `durable_memory_enabled`).
	// Step-1's questions are SHARPENED: grounded in
	// what the scan found, not a generic questionnaire — this is the high-value moment.
	// Step-3's CLOSING follows the Activation Principle (POSITIONING.md): it proposes
	// 2-3 concrete, context-grounded JOBS via suggest_follow_ups (rendered as clickable
	// pills) instead of enumerating generic capabilities — propose→react, not a feature menu.
	// ⚠ Prompt-behaviour change (Step-1 questions + Step-3 closing) — validate cross-provider
	// on real models before ship. The no-sequence-marker
	// constraint above still holds.
	const ONBOARDING_CONTEXT = [
		`The user's website is: {url} — scan it now. Use web_research with action='read', which returns the page already extracted to text: read the homepage, then 1-3 key sub-pages that add substance (about, services, imprint). Never call http_request on a URL you already read with web_research — use http_request only if web_research returns nothing usable for that URL. Extract: company name, industry, positioning, target audience, tone of voice, key services/products, USPs. Ground every finding in content you actually read; do not infer from asset filenames, script URLs or CSS paths. Record each concrete finding as durable knowledge with the {memoryTool} tool. Present a structured summary. Be fast and direct — no clarifying questions. Do not propose next steps; the UI handles step progression. Respond in {locale}.`,
		`You already analyzed the user's website earlier in this conversation. Now ask the 3-5 questions the research made possible — the sharp, specific ones the website does NOT answer, each GROUNDED in a concrete detail you just found. Do NOT ask a generic questionnaire: tie every question to something specific from the scan (e.g. if they sell recurring maintenance contracts, ask how they handle overdue renewals today; if the positioning is premium, ask what justifies the price to a skeptical prospect). Cover what actually moves the needle — how they make money, where the real bottleneck is, the biggest current challenge, and what success looks like in 12 months. Use the ask_user tool with the "questions" parameter to present all questions at once (each free-text). When they answer, record each answer as durable knowledge with the {memoryTool} tool. IMPORTANT: if the user skips or dismisses questions (answers marked "(no answer)"), accept it gracefully — record whatever you received and move on; do NOT re-ask. Do not propose next steps; the UI handles step progression. Respond in {locale}.`,
		`You analyzed the website and learned about the business earlier in this conversation. Now use web_research to find 3-5 competitors based on what you learned. Then call the artifact_save tool with type=markdown and a comparison table as the body (columns: name, positioning, target audience, key differentiators, pricing if public). Record the key competitive insights as durable knowledge with the {memoryTool} tool. After artifact_save returns, write a brief 1-2 sentence chat message that confirms the artifact AND proves you understood the business by naming one concrete fact you just learned. Then call the suggest_follow_ups tool with 2-3 CONCRETE JOBS you could do for them right now — each grounded in a specific fact from the scan or their answers (e.g. "draft a re-engagement email to churned customers", "set up a watcher for overdue invoices", "compare your pricing against competitor X"). These must be specific tasks tied to their business, NOT generic capabilities ("connect Gmail", "install the app") and NOT feature enumeration. Finally, close with ONE honest expectation in a single plain sentence — a concrete limit of what lynox does right now (e.g. it acts only when you ask, unless you set up a watcher; it drafts, but you approve before anything is sent) — no hedging, no disclaimer list. Respond in {locale}.`,
	];

	let onboardingStep = $state(0); // 0-based: which of the 3 model-run chips is current
	let onboardingDismissed = $state(false);
	let pendingOnboardingAdvance = $state(false);
	let onboardingJustCompleted = $state(false);
	let showUrlInput = $state(false); // scan step: collect URL in UI before LLM call
	let onboardingUrl = $state('');
	// Activation Principle: the Step-0 company name lets us pre-fill a candidate domain
	// so the scan step is a one-tap CONFIRM, not a blank field. Derived via a non-agent
	// search (no model call); fails to empty (manual) — never a wrong value to delete.
	let onboardingCompany = $state<string | null>(null);
	let onboardingUrlDeriving = $state(false);
	let onboardingUrlDerived = $state(false); // the field was pre-filled from the company name
	// D9v2 Step-0 (engine basics) pre-phase — runs BEFORE the 3-chip model flow, in the
	// same thread. `onboardingStarted` gates the intro card; `onboardingBasicsDone` gates
	// the hand-off to the chip stepper. No step-index server state (RF-GAP3) — a reload
	// restarts from the basics, which dedup-skip already-known facts (AC-1.6/AC-1.9).
	let onboardingStarted = $state(false);
	let onboardingBasicsDone = $state(false);
	let onboardingSessionId = $state<string | null>(null);
	// The AUTHORITATIVE onboarding thread-id echoed by /promote (== every promoted fact's
	// source_thread_id). Stamped into knowledge_done at completion so the AC-1.10 repair
	// pointer cannot drift from the data (RF-IRR1); null on the DK-off/skip path (no facts).
	let onboardingKnowledgeThreadId = $state<string | null>(null);
	// The memory tool the model-run steps must name — `remember` (DK-on) vs
	// `memory_store` (DK-off default). Set from /status.durableMemory; defaults to
	// the DK-off majority so an unresolved status never names a DK-on-only tool.
	let onboardingMemoryTool = $state<'remember' | 'memory_store'>('memory_store');

	async function loadOnboardingState(): Promise<void> {
		// Server-side, cross-device state (D12/AC-1.1) — no localStorage READ. The /status
		// endpoint fails OPEN server-side (a degraded engine.db reports done → never re-nags,
		// AC-1.7). The CLIENT MIRRORS that: a status we cannot resolve is treated as done
		// (dismiss), NOT shown with the default memory tool — otherwise a transient failure on a
		// DK-on instance would run the chips instructing the unregistered `memory_store`,
		// silently losing every capture (RF-COH1).
		// Asked alongside the status: only the owner's session runs the introduction (setting the
		// instance up is the owner's), so a mandate's answers cannot get lost on a refusal.
		const viewerRead = loadSettingsViewer();
		try {
			const res = await fetch(`${getApiBase()}/onboarding/status`);
			await viewerRead;
			if (!isOwnerSession()) { onboardingDismissed = true; return; }
			if (!res.ok) { onboardingDismissed = true; return; }
			const data = (await res.json()) as {
				knowledgeDone?: boolean; skipped?: boolean; durableMemory?: boolean; firstSessionAt?: string | null;
			};
			if (data.knowledgeDone || data.skipped) onboardingDismissed = true;
			onboardingMemoryTool = data.durableMemory === true ? 'remember' : 'memory_store';
			// first_session_at (DC4): stamp the FIRST time onboarding is seen — the session-1
			// baseline the Wave-3 literacy rule (AC-3.7) reads. Set-once (null → now); a later
			// re-onboard keeps the original. Skipped once onboarding is already done/dismissed.
			if (!onboardingDismissed && !data.firstSessionAt) {
				postOnboardingFlag('first_session_at', new Date().toISOString());
			}
		} catch {
			onboardingDismissed = true; // status unresolvable → treat as done (mirror server fail-open)
		}
	}

	/** Raw fire-and-forget server flag write (owner-auth, set-only). Best-effort — a failed
	 *  write never blocks the UI. Carries NO localStorage side-effect (unlike completion). */
	function postOnboardingFlag(flag: 'knowledge_done' | 'skipped' | 'first_session_at', value: string): void {
		void fetch(`${getApiBase()}/onboarding/flags/${flag}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ value }),
		}).catch(() => { /* best-effort */ });
	}

	/** Mark completion/skip: the server flag PLUS the write-only localStorage 'done' write-back
	 *  (AC-1.11) — the fleet-rollback guard so a downgrade never re-nags. ONLY these two flags
	 *  write the legacy key; first_session_at (a mid-flow render-ack stamp) must not. */
	function setOnboardingFlag(flag: 'knowledge_done' | 'skipped', value: string): void {
		postOnboardingFlag(flag, value);
		if (typeof localStorage !== 'undefined') localStorage.setItem('lynox-onboarding-step', 'done');
	}

	function advanceOnboarding() {
		const next = onboardingStep + 1;
		if (next >= ONBOARDING_CHIPS.length) {
			onboardingDismissed = true;
			onboardingJustCompleted = true;
			// knowledge_done carries the onboarding thread-id (AC-1.10 — the mass-repair link).
			// Prefer the AUTHORITATIVE id echoed by /promote (== the promoted facts' source_thread_id,
			// RF-IRR1); fall back to the session only on the DK-off/skip path where no facts were
			// written and the link is moot.
			setOnboardingFlag('knowledge_done', onboardingKnowledgeThreadId ?? onboardingSessionId ?? getSessionId() ?? '');
		} else {
			onboardingStep = next;
		}
	}

	function skipOnboarding() {
		onboardingDismissed = true;
		setOnboardingFlag('skipped', new Date().toISOString());
	}

	/** Intro-card "start": establish the thread session up front so Step-0 basics, the
	 *  scan, and the chip steps all run in ONE thread (consistent source_thread_id). */
	async function startOnboarding(): Promise<void> {
		onboardingStarted = true;
		try {
			onboardingSessionId = await ensureSession();
		} catch {
			// Session couldn't be created — skip Step-0 basics, let the chip flow proceed.
			onboardingBasicsDone = true;
		}
	}

	function onBasicsDone(company: string | null, knowledgeThreadId: string | null): void {
		onboardingCompany = company;
		onboardingKnowledgeThreadId = knowledgeThreadId;
		onboardingBasicsDone = true;
	}

	function handleChipClick(idx: number) {
		if (idx !== onboardingStep) return;
		// Step 1: show URL input instead of sending immediately, and pre-fill a
		// candidate domain from the Step-0 company name (propose→react).
		if (idx === 0) { showUrlInput = true; void deriveDomainCandidate(); return; }
		sendOnboardingStep(idx);
	}

	// Best-effort domain pre-fill from the company name. Non-blocking: the input
	// appears immediately empty and fills in if a clean candidate returns AND the
	// user hasn't started typing. No candidate → field stays empty (manual fallback).
	async function deriveDomainCandidate(): Promise<void> {
		const company = onboardingCompany?.trim();
		if (!company || onboardingUrl.trim()) return;
		onboardingUrlDeriving = true;
		try {
			const res = await fetch(`${getApiBase()}/onboarding/derive-domain`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ company, lang: getLocale() }),
			});
			if (!res.ok) return;
			const data = (await res.json()) as { domain: string | null };
			if (data.domain && !onboardingUrl.trim()) {
				onboardingUrl = data.domain;
				onboardingUrlDerived = true;
			}
		} catch { /* leave the field empty — manual entry */ }
		finally { onboardingUrlDeriving = false; }
	}

	function handleDemoChipClick(idx: number) {
		const chip = DEMO_CHIPS[idx];
		if (!chip) return;
		const prompt = t(`onboard.${chip.key}` as 'onboard.demo_chip_1');
		// Demo chips are direct prompts — no agent-context preamble, no
		// effort overrides; the demo tenant runs on the cheap-tier defaults
		// the CP provisioner injects.
		void sendMessage(prompt); /* never rejects; a turn that cannot start is marked failed and reported */
	}

	/** A new chat on the draft of an approved mail that was not sent, as the approvals page opens
	 *  one moved there. The engine loads it only for the owner and for a reason that proves nothing
	 *  went out. The chat writes a new mail; the old entry stays as it ended. */
	function rewriteApprovalInChat(id: string) {
		newChat();
		void sendMessage(t('chat.note.approval_rewrite_framing'), undefined, undefined, { context: { kind: 'approval', id } }); /* never rejects */
	}

	function sendOnboardingStep(idx: number, url?: string) {
		const chip = ONBOARDING_CHIPS[idx];
		if (!chip) return;
		const locale = getLocale() === 'de' ? 'German' : 'English';
		let context = ONBOARDING_CONTEXT[idx]?.replace('{locale}', locale) ?? '';
		context = context.replace(/\{memoryTool\}/g, onboardingMemoryTool);
		if (url) context = context.replace('{url}', url);
		const prompt = t(`onboard.${chip.key}` as 'onboard.chip_1');
		pendingOnboardingAdvance = true;
		// Onboarding instructions are explicit — use low effort, no thinking
		void sendMessage(context ? `${context}\n\n${prompt}` : prompt, prompt, undefined, { effort: 'low', thinking: 'disabled' }); /* never rejects; a turn that cannot start is marked failed and reported */
	}

	function submitOnboardingUrl() {
		const url = onboardingUrl.trim();
		if (!url) return;
		showUrlInput = false;
		onboardingUrl = '';
		sendOnboardingStep(0, url);
	}

	// Only once the server said this is the owner's session: a mandate does not see it even while
	// `/api/config` has not answered.
	const showOnboarding = $derived(
		isOwnerSession() && !onboardingDismissed && onboardingStep < ONBOARDING_CHIPS.length
	);

	// showInlineChip is computed in the template (depends on messages/isStreaming declared later)

	// Vault key checkpoint — blocking modal after onboarding or first chat
	let securityLoadTriggered = false;
	let showVaultCheckpoint = $state(false);
	let vaultCheckpointKey = $state<string | null>(null);
	let vaultCheckpointRevealed = $state(false);
	let vaultCheckpointCopied = $state(false);

	async function loadSecurityState() {
		if (typeof localStorage === 'undefined') return;
		if (localStorage.getItem('lynox-vault-checkpoint')) return;

		// Skip blocking modal for managed instances — vault is server-managed
		try {
			const cfgRes = await fetch(`${getApiBase()}/config`);
			if (cfgRes.ok) {
				const cfg = (await cfgRes.json()) as Record<string, unknown>;
				if (cfg['managed']) {
					localStorage.setItem('lynox-vault-checkpoint', '1');
					return;
				}
			}
		} catch { /* non-critical */ }

		try {
			const res = await fetch(`${getApiBase()}/vault/key?reveal=true`);
			if (!res.ok) return;
			const data = (await res.json()) as { configured: boolean; key?: string };
			if (data.configured && data.key) {
				vaultCheckpointKey = data.key;
				showVaultCheckpoint = true;
			}
		} catch { /* ignore — older engine */ }
	}

	function maskCheckpointKey(key: string): string {
		if (key.length <= 8) return '••••••••';
		return key.slice(0, 4) + '••••••••' + key.slice(-4);
	}

	async function copyCheckpointKey() {
		if (!vaultCheckpointKey) return;
		await navigator.clipboard.writeText(vaultCheckpointKey);
		vaultCheckpointCopied = true;
		setTimeout(() => (vaultCheckpointCopied = false), 2000);
	}

	function confirmVaultCheckpoint() {
		showVaultCheckpoint = false;
		vaultCheckpointKey = null;
		localStorage.setItem('lynox-vault-checkpoint', '1');
		addToast(t('onboard.vault_confirmed'), 'success');
	}

	// Defer vault checkpoint until onboarding is complete or skipped. Not on `showOnboarding`: that
	// stays false until the server said whose session it is, and the checkpoint must not open over an
	// introduction that is still to come.
	$effect(() => {
		if (messages.length > 0 && !securityLoadTriggered && (onboardingDismissed || onboardingStep >= ONBOARDING_CHIPS.length)) {
			securityLoadTriggered = true;
			void loadSecurityState();
		}
	});

	// Advance onboarding step when streaming ends successfully (not on click, not on error)
	$effect(() => {
		if (pendingOnboardingAdvance && !isStreaming && messages.length > 0) {
			const hasError = !!getChatError();
			const lastMsg = messages[messages.length - 1];
			const lastFailed = lastMsg?.role === 'user' && lastMsg.failed;
			if (hasError || lastFailed) {
				// Error occurred — don't advance, let user retry
				pendingOnboardingAdvance = false;
			} else {
				pendingOnboardingAdvance = false;
				advanceOnboarding();
			}
		}
	});

	async function loadDisplayName() {
		try {
			const res = await fetch(`${getApiBase()}/config`);
			if (res.ok) {
				const data = (await res.json()) as Record<string, unknown>;
				if (typeof data['display_name'] === 'string' && data['display_name']) {
					displayName = data['display_name'];
				}
			}
		} catch { /* non-critical */ }
	}

	onMount(() => {
		void loadDisplayName();
		void loadOnboardingState();
		// F13 (demo-walk hardening): if the user navigated away
		// mid-stream and came back, the SSE listener got torn down with the
		// previous ChatView while the engine kept running the turn and
		// persisted the assistant reply to history. The in-memory chat store
		// still holds the empty pre-disconnect placeholder, so on re-mount
		// the reader sees their prompt + an "AI" badge with no body even
		// though they were billed and the answer exists in History. Reconcile
		// against /threads/:id/messages on every mount; the call bails out
		// while a stream is active and only swaps when the server has caught
		// up (mirror of resumeThread's mid-persist guard), so this is safe to
		// run unconditionally.
		void reconcileThread();
		// Pre-warm the iOS Safari TTS prime asset. The `<video>` element
		// fetches /silent.wav with a Range request and only grabs the first
		// few bytes if the file is short — iOS then can't play, the prime's
		// play() rejects, the element never latches user-activation, and
		// the real MP3-blob play() is blocked. Fetching the full file here
		// at mount and CONSUMING the body via .arrayBuffer() puts the bytes
		// in the HTTP cache; when the video element does its Range request
		// later, the browser serves it from cache without a fresh round-trip.
		void fetch('/silent.wav', { cache: 'force-cache' })
			.then((r) => r.arrayBuffer())
			.catch(() => { /* offline / non-iOS users: no harm */ });
		// Release the persistent mic stream the moment the user is no longer
		// looking at this page. setTimeout-based idle release pauses when the
		// tab is backgrounded on iOS, so without these explicit hooks the
		// privacy indicator stays on after switching apps. Hooks fire in
		// order of "user moved on": tab → background, navigate to another
		// route, refresh, close.
		const onUnload = () => releaseMicNow();
		const onVisibilityChange = () => {
			if (document.visibilityState === 'hidden') releaseMicNow();
		};
		window.addEventListener('beforeunload', onUnload);
		document.addEventListener('visibilitychange', onVisibilityChange);
		// Wall clock for the welcome screen's time-of-day greeting and quote.
		// Without it those two are picked once, when this screen first renders,
		// and a page left open overnight still greets you for the slot it was
		// opened in.
		const stopClock = startWallClock();
		return () => {
			window.removeEventListener('beforeunload', onUnload);
			document.removeEventListener('visibilitychange', onVisibilityChange);
			stopClock();
			releaseMicNow();
		};
	});

	// Mask any secret-like patterns (API keys, tokens) that might leak into display:
	// the display's own forms plus every shared credential shape.

	/** Artifact types that carry a `<!-- type: X -->` marker so MarkdownRenderer
	 *  renders + labels them correctly. markdown/csv/tsv/json/text route to a
	 *  non-iframe renderer; svg still renders in the iframe but needs the marker
	 *  so the pill reads "SVG" instead of defaulting to "HTML". */
	const TYPED_ARTIFACT_FENCE = new Set(['markdown', 'svg', 'csv', 'tsv', 'json', 'text']);

	/** Tool call label: returns { action, subject } or null if hidden.
	 *  Logic lives in `utils/tool-call-label.ts` so the per-tool rules
	 *  (the subject each tool shows, and the bounds on it) are unit-tested
	 *  outside this component. A call that did not succeed reads its failed form. */
	function toolCallLabel(tc: ToolCallInfo): { action: string; subject: string; failed?: true } | null {
		return resolveToolCallLabel(tc.name, tc.input, t, toolOutcome(tc));
	}

	type GroupedBlock =
		| { type: 'text'; text: string }
		| { type: 'thinking'; text: string; startedAt?: number | undefined; live: boolean }
		| { type: 'tools'; action: string; subjects: string[]; toolName: string; status: ToolCallInfo['status']; outcome: ToolOutcome; failedWord: boolean }
		| { type: 'plan'; summary: string; phases: Array<{ name: string; steps: string[] }> }
		| { type: 'spawn'; spawnId: string }
		| { type: 'notice'; code: string; text: string; budget?: BudgetNoteRef };

	/** Wrap artifact content in a fenced code block whose delimiter is long
	 *  enough to survive any backtick run inside the content. CommonMark closes
	 *  a fenced block on the first line made entirely of >= N backticks; so a
	 *  3-backtick fence around content with a nested ``` ASCII-tree closes the
	 *  outer artifact frame early and the tail renders outside the chrome.
	 *  Count the longest inner run, fence with one more. */
	function artifactFenceWrap(header: string, body: string): string {
		const runs = body.match(/`+/g);
		const longest = runs ? Math.max(...runs.map(r => r.length)) : 0;
		const fence = '`'.repeat(Math.max(3, longest + 1));
		return `${fence}artifact\n${header}${body}\n${fence}`;
	}

	/** Subtle per-message timestamp from the server's persisted `created_at`.
	 *  Time-of-day for today, "Yesterday HH:MM", else "D Mon HH:MM" — mirrors
	 *  AppShell's thread-date formatting. Timezone-naive strings are treated as
	 *  UTC (the server persists UTC without an offset). Returns '' on a bad/absent
	 *  value so callers can skip rendering. */
	function formatMessageTime(createdAt: string): string {
		// A SQLite space-separated 'YYYY-MM-DD HH:MM:SS' must become 'T'-separated before the 'Z'
		// or Safari/Firefox parse it as Invalid Date (Chrome is lenient) — the same space→'T'
		// normalization KnowledgeQueueView.fmtDate applies (its regex is stricter; behaviour matches).
		const iso = createdAt.endsWith('Z') || createdAt.includes('+')
			? createdAt
			: (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(createdAt) ? createdAt.replace(' ', 'T') : createdAt) + 'Z';
		const parsed = new Date(iso);
		if (Number.isNaN(parsed.getTime())) return '';
		const now = new Date();
		const lang = getLocale();
		const locale = lang === 'de' ? 'de-DE' : 'en-US';
		const time = parsed.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
		if (parsed.toDateString() === now.toDateString()) return time;
		const yesterday = new Date(now);
		yesterday.setDate(yesterday.getDate() - 1);
		if (parsed.toDateString() === yesterday.toDateString()) return `${lang === 'de' ? 'Gestern' : 'Yesterday'} ${time}`;
		return `${parsed.toLocaleDateString(locale, { day: 'numeric', month: 'short' })} ${time}`;
	}

	// `joinsToolRow` (which call folds into the row before it) and `worstStatus` live in
	// `chat-attribution.ts`, beside `foldToolRows`. They are what the transcript's fold below
	// and the sub-agent panel's share — the two loops are separate implementations, the rule
	// is one.

	/** Group consecutive tool calls with same action, extract plan + step blocks */
	function groupedToolCalls(blocks: import('../stores/chat.svelte.js').ContentBlock[], toolCalls: ToolCallInfo[], contained: boolean): GroupedBlock[] {
		const result: GroupedBlock[] = [];

		// Prose text the agent wrote inline — used to skip rendering an artifact
		// card whose content the agent already fenced in prose (avoids a
		// duplicate), per isArtifactContentInline. A per-artifact (not
		// per-message) check so an EDIT's updated card still renders.
		const artifactTextBlocks: string[] = [];
		for (const b of blocks) {
			if (b.type === 'text' && b.text) artifactTextBlocks.push(b.text);
		}

		for (const block of blocks) {
			if (block.type === 'thinking') {
				if (block.text) result.push({ type: 'thinking', text: block.text, startedAt: block.startedAt, live: block === blocks.at(-1) && block.done !== true });
			} else if (block.type === 'text' && block.text) {
				result.push({ type: 'text', text: block.text });
			} else if (block.type === 'notice') {
				result.push(block.budget ? { type: 'notice', code: block.code, text: block.text, budget: block.budget } : { type: 'notice', code: block.code, text: block.text });
			} else if (block.type === 'spawn') {
				// Never folded into a neighbouring group: a delegation is its own
				// panel, and two batches in a row must stay two panels.
				result.push({ type: 'spawn', spawnId: block.spawnId });
			} else if (block.type === 'tool_call') {
				const tc = toolCalls[block.index];
				if (!tc) continue;
				if (HIDDEN_TOOLS.has(tc.name)) continue;

				// Special: artifact_save → render inline if not already in text.
				// All artifact types route through the ```artifact fence so they
				// share container chrome (toolbar + label). MarkdownRenderer
				// dispatches by detecting a `<!-- type: markdown -->` marker in
				// the fence body: markdown-typed content renders as inline prose
				// inside the container (no iframe — content is trusted prose);
				// HTML/SVG/Mermaid wrap into a sandboxed iframe via buildArtifact.
				if (tc.name === 'artifact_save') {
					const inp = tc.input as Record<string, unknown> | undefined;
					const content = String(inp?.['content'] ?? '');
					// Render the saved artifact as a card UNLESS the save failed, its
					// result never arrived, or the agent already showed this exact
					// content in prose. An edit supplies new content not present
					// inline, so its updated card still renders.
					if (shouldRenderArtifactCard(tc, content, artifactTextBlocks)) {
						const title = String(inp?.['title'] ?? 'Artifact');
						// artifact_save persists to the gallery server-side and returns
						// the id in its result string. Thread it into the fence so the
						// inline card LINKS to that existing entry instead of re-saving on
						// pin/open — the re-save added a duplicate gallery row per click.
						const id = parseArtifactIdFromResult(tc.result);
						// In a store chat, the type the store keeps, not the html fallback: a save
						// without a type is kept as markdown, and the card must not show it as a
						// page or offer it as an html download.
						const artifactType = savedCardType({
							stored: id !== '' ? getArtifacts().find((a) => a.id === id)?.type : undefined,
							asked: inp?.['type'],
							contained,
						});
						const header = artifactFenceHeader({
							title,
							type: artifactType,
							id,
							typed: TYPED_ARTIFACT_FENCE.has(artifactType),
							// The store's flag, as the gallery and the chips show it. Not the call's
							// content: an older thread can hold the placeholder there while the file
							// holds the document. The flag is the artifact's, read from its current
							// file, so every card of that artifact carries it, as the file its open
							// button opens does.
							lost: id !== '' && getArtifacts().some((a) => a.id === id && a.lostOnSave === true),
						});
						result.push({ type: 'text', text: artifactFenceWrap(header, content) });
					}
					// A failed save gets no card, but it must not vanish either: it falls
					// through to the ordinary tool row, which shows it as failed.
					if (tc.status !== 'error') continue;
				}

				// Special: plan_task → collapsible plan
				if (tc.name === 'plan_task') {
					const inp = tc.input as Record<string, unknown> | undefined;
					const summary = String(inp?.['summary'] ?? '');
					// Guard a malformed/legacy stored plan_task whose `phases` is not an
					// array: `?? []` only catches null/undefined, so a truthy non-array
					// would throw on `.map` and crash the whole thread render on open.
					const rawPhases = inp?.['phases'];
					const phases = Array.isArray(rawPhases)
						? (rawPhases as Array<{ name: string; steps?: string[] }>).map(p => ({ name: p.name, steps: p.steps ?? [] }))
						: [];
					result.push({ type: 'plan', summary, phases });
					continue;
				}

				// Regular tool call — group by action and outcome, dedup subjects. Track
				// the "worst" status across the group so a single still-running call
				// keeps the row in the running state while the rest are done. A failed
				// call never folds with one that worked (`joinsToolRow`).
				const label = toolCallLabel(tc);
				if (!label) continue;
				const outcome = toolOutcome(tc);
				const last = result[result.length - 1];
				if (last && last.type === 'tools' && joinsToolRow(last, label, outcome)) {
					if (label.subject && !last.subjects.includes(label.subject)) last.subjects.push(label.subject);
					last.status = worstStatus(last.status, tc.status);
				} else {
					result.push({ type: 'tools', action: label.action, subjects: label.subject ? [label.subject] : [], toolName: tc.name, status: tc.status, outcome, failedWord: label.failed === true });
				}
			}
		}
		return result;
	}

	let inputText = $state('');
	/** Whether something other than the person put text into the composer since it was last
	 *  empty (a draft handed back, a prefill): such a message does not say it was typed. */
	let composerPrefilled = false;
	$effect(() => { if (inputText === '') composerPrefilled = false; });
	/** The confirmation that typed text was held back from (its id); the hint shows while it is open. */
	let typedToConsent = $state<string | null>(null);
	let messagesEl: HTMLDivElement;
	let autoScroll = $state(true);
	// DK-UX: inline edit state for the untrusted-knowledge review chip (edit_approve).
	let editingKnowledgeId = $state<string | null>(null);
	let editingKnowledgeText = $state('');
	const SCROLL_THRESHOLD_PX = 64;
	let textareaEl = $state<HTMLTextAreaElement>();
	let fileInputEl: HTMLInputElement;
	let pendingFiles = $state<FileAttachment[]>([]);
	// Drag-n-drop file upload: true while a file is dragged over the chat. The
	// drop goes through the same addFile() path as the paperclip + paste.
	let isDragging = $state(false);
	let recording = $state(false);
	let selectedOptions = $state<string[]>([]);
	/** Set by the confirmation's question field when too little height is left for about four of its
	 *  lines: the card then keeps its height and the stack scrolls, buttons included. */
	let promptTooLow = $state(false);
	/** Lines of a question without a consent kind (the model's own, a tool's confirmation) that lie
	 *  below its box's edge. Such a question is rendered markup in a box of fixed height; without a
	 *  count and a fade the end of it is not seen, and it may be what the yes is for. */
	let questionBelow = $state(0);
	/** Set by "read more": the question's box then shows all of it, from its first line, and no
	 *  longer scrolls on its own. A box that scrolled moved the tool and the act out of sight with
	 *  nothing to say they were there; a taller card makes the prompt stack scroll as a page. */
	let questionOpen = $state(false);
	function questionBox(): HTMLElement | null {
		return typeof document === 'undefined' ? null : document.querySelector<HTMLElement>('[data-pending-prompt] [data-prompt-markdown]');
	}
	function measureQuestion(): void {
		const el = questionBox();
		if (!el) { questionBelow = 0; return; }
		const contentBottom = contentBottomOf(el.lastChild);
		const left = contentLeftBelow({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop, bottom: el.getBoundingClientRect().bottom }, contentBottom);
		questionBelow = linesLeftBelow(left, parseFloat(getComputedStyle(el).lineHeight) || 22);
	}
	/** Opens the box to its full height. Its first line stays in view: if the prompt stack has to
	 *  scroll for the taller card, it is brought to the question's start, not to its end. The button
	 *  goes once nothing lies below, so focus moves to the card instead of falling to the page. */
	function readOnQuestion(): void {
		questionOpen = true;
		void tick().then(() => {
			const el = questionBox();
			const stack = el?.closest<HTMLElement>('[data-chat-stack]');
			if (!el || !stack) return;
			// The stack's visible top, or the window's when the stack starts above it (keyboard open).
			const above = el.getBoundingClientRect().top - Math.max(stack.getBoundingClientRect().top, 0);
			if (above < 0) stack.scrollBy({ top: above, behavior: scrollBehaviorForMotion(prefersReducedMotion()) });
			el.closest<HTMLElement>('[data-pending-prompt]')?.focus({ preventScroll: true });
		});
	}
	// A new question, or one whose text changed in place, opens closed. Keyed on id and text as one
	// value, not on the prompt object or its parsed segments, which a reconnect rebuilds for the
	// same question.
	const openQuestionKey = $derived.by(() => (pendingPermission ? `${pendingPermission.promptId ?? ''}\u0000${pendingPermission.question}` : ''));
	$effect(() => {
		void openQuestionKey;
		questionOpen = false;
	});
	$effect(() => {
		void pendingPermission?.promptId;
		void pendingPermission?.question;
		void pendingPermission?.segments;
		void inBatchMode;
		let frame = 0;
		const schedule = (): void => {
			if (typeof requestAnimationFrame === 'undefined') { measureQuestion(); return; }
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(measureQuestion);
		};
		questionBelow = 0;
		let ro: ResizeObserver | null = null;
		let disposed = false;
		// The box renders after this effect's own pass; it is looked up once the DOM is updated, and
		// measured at once, so the count is there on the first painted frame.
		void tick().then(() => {
			if (disposed) return;
			measureQuestion();
			const el = questionBox();
			if (el && typeof ResizeObserver !== 'undefined') {
				ro = new ResizeObserver(schedule);
				ro.observe(el);
				for (const child of el.children) ro.observe(child);
			}
			schedule();
		});
		if (typeof window !== 'undefined') window.addEventListener('resize', schedule);
		return () => {
			disposed = true;
			ro?.disconnect();
			if (typeof window !== 'undefined') window.removeEventListener('resize', schedule);
			if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(frame);
		};
	});
	/** Pixels by which the open question's last answer button lies below what is seen of the stack
	 *  (its visible bottom, or the window's when the stack reaches below it). Something opened above
	 *  (a step's task, an answered line) can push the buttons out of a phone's view, whatever the
	 *  question's own count says. 0 for a question without buttons: its answer goes in the field. */
	let cardBelow = $state(0);
	/** The question `cardBelow` was measured for: a value from the one before never counts. */
	let cardBelowFor = $state<string | null>(null);
	/** Set for a moment after a click on the cue: the cue stays where it is, so a second tap of a
	 *  double tap lands on it and not on an answer button the scroll brought under the finger. */
	let cueHeldFor = $state<string | null>(null);
	let cueHoldTimer: ReturnType<typeof setTimeout> | undefined;
	const CUE_HOLD_MS = 600;
	/** The question the cue stood for once. Its row then keeps its height until the card goes, shown
	 *  or not: a row that left would move the stack and its buttons down by its height, under a
	 *  finger aimed at one of them (wrapped rows put an approve over the exit). */
	let cueSeenFor = $state<string | null>(null);
	function answerButtonsBelow(): { below: number; stack: HTMLElement | null } {
		if (typeof document === 'undefined') return { below: 0, stack: null };
		const card = document.querySelector<HTMLElement>('[data-pending-prompt][data-prompt-kind="permission"]');
		const stack = card?.closest<HTMLElement>('[data-chat-stack]') ?? null;
		const buttons = card?.querySelectorAll<HTMLElement>('[data-prompt-actions] button');
		const last = buttons && buttons.length > 0 ? buttons[buttons.length - 1] : undefined;
		if (!stack || !last) return { below: 0, stack };
		const seenBottom = typeof window === 'undefined' ? stack.getBoundingClientRect().bottom : Math.min(stack.getBoundingClientRect().bottom, window.innerHeight);
		const below = last.getBoundingClientRect().bottom - seenBottom;
		return { below: below >= 1 ? below : 0, stack };
	}
	function measureCard(): void {
		cardBelow = answerButtonsBelow().below;
		cardBelowFor = cueKey;
	}
	/** One step down the stack, by the whole lines seen in it, at most until the last button is in
	 *  view: no line of the question is passed over on the way to its buttons. On the last step focus
	 *  moves to the card, as "read more" does, so it does not fall to the page when the cue goes. */
	function readOnToAnswer(): void {
		const { below, stack } = answerButtonsBelow();
		clearTimeout(cueHoldTimer);
		cueHeldFor = cueKey;
		cueHoldTimer = setTimeout(() => { cueHeldFor = null; }, CUE_HOLD_MS);
		if (!stack || below === 0) return;
		const step = Math.min(below, readOnStep(stack.clientHeight, 22, 0));
		stack.scrollBy({ top: step, behavior: scrollBehaviorForMotion(prefersReducedMotion()) });
		// The last step: the cue goes once its hold ends, the buttons are in view.
		if (step >= below) stack.querySelector<HTMLElement>('[data-pending-prompt]')?.focus({ preventScroll: true });
	}
	$effect(() => {
		void pendingPermission?.promptId;
		void pendingPermission?.question;
		void inBatchMode;
		void questionOpen;
		let frame = 0;
		const schedule = (): void => {
			if (typeof requestAnimationFrame === 'undefined') { measureCard(); return; }
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(measureCard);
		};
		cardBelow = 0;
		// Nothing to measure without an open question: no observer, no scroll listener.
		if (!pendingPermission || inBatchMode) return;
		let ro: ResizeObserver | null = null;
		let mo: MutationObserver | null = null;
		let stack: HTMLElement | null = null;
		let disposed = false;
		void tick().then(() => {
			if (disposed) return;
			measureCard();
			stack = typeof document === 'undefined' ? null : document.querySelector<HTMLElement>('[data-chat-stack]');
			if (!stack) return;
			stack.addEventListener('scroll', schedule, { passive: true });
			const observeAll = (): void => {
				if (!ro || !stack) return;
				ro.disconnect();
				ro.observe(stack);
				// What opens above the buttons, inside the card or beside it, changes a child's size.
				for (const child of stack.children) ro.observe(child);
				const card = stack.querySelector<HTMLElement>('[data-pending-prompt]');
				if (card) for (const child of card.querySelectorAll<HTMLElement>(':scope > div > *')) ro.observe(child);
			};
			if (typeof ResizeObserver !== 'undefined') {
				ro = new ResizeObserver(schedule);
				observeAll();
			}
			// A block mounted above the card later (a workflow's progress) is observed too.
			if (typeof MutationObserver !== 'undefined') {
				mo = new MutationObserver(() => { observeAll(); schedule(); });
				mo.observe(stack, { childList: true });
			}
		});
		if (typeof window !== 'undefined') window.addEventListener('resize', schedule);
		return () => {
			disposed = true;
			ro?.disconnect();
			mo?.disconnect();
			stack?.removeEventListener('scroll', schedule);
			if (typeof window !== 'undefined') window.removeEventListener('resize', schedule);
			if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(frame);
		};
	});
	// Clear the multi-select working set whenever the ACTIVE prompt changes, so a
	// selection from a prompt that was replaced without a click (server timeout →
	// next ask_user, or a thread switch) can't leak pre-checked into the next
	// multi-select prompt (pr-review #676). Keyed on promptId — toggling within
	// the same prompt doesn't re-run this.
	$effect(() => {
		void pendingPermission?.promptId;
		selectedOptions = [];
	});
	/** The last answered question of this run. An answer with a state (`answeredState`) keeps it, so
	 *  the bar says what was decided, not which button said it. */
	let answeredPrompts = $state<{ question: string; segments?: PromptSegment[]; ownLine?: PromptSegment[]; lang?: Locale; markdown?: boolean; answer: string; decided?: AnsweredState; elsewhere?: boolean }[]>([]);
	/** The question the last answer went to and its kind, to read a recorded key by (`registerRecordedAnswer`). */
	let answeredConsent: ConsentKind | undefined;
	let answeredPromptId: string | undefined;

	// Prompt timeout countdown
	let promptSecondsLeft = $state<number | null>(null);
	$effect(() => {
		const p = pendingPermission;
		if (!p?.timeoutMs || !p.receivedAt) { promptSecondsLeft = null; return; }
		const update = () => {
			const elapsed = Date.now() - p.receivedAt!;
			// Rounded down: the card never says more time than there is.
			const left = Math.max(0, Math.floor((p.timeoutMs! - elapsed) / 1000));
			promptSecondsLeft = left;
		};
		update();
		const timer = setInterval(update, 1000);
		return () => clearInterval(timer);
	});

	/** What the card says about that time: nothing with an hour or more left. */
	const promptExpiryShown = $derived(promptSecondsLeft !== null ? promptExpiry(promptSecondsLeft) : null);

	// Secret prompt state
	let secretValue = $state('');
	let secretConsented = $state(false);
	let secretInputEl = $state<HTMLInputElement>();

	const secretGeneration = $derived(getSecretPromptGeneration());

	// Reset secret UI state when a new prompt arrives (e.g. retry after cancel)
	$effect(() => {
		void secretGeneration; // track
		secretValue = '';
		secretConsented = false;
	});

	// Auto-focus password input when consent is given
	$effect(() => {
		if (secretConsented && secretInputEl) {
			requestAnimationFrame(() => secretInputEl?.focus());
		}
	});


	async function handleSecretSave() {
		if (!pendingSecret || !secretValue.trim()) return;
		const toast = secretSubmitToast(await submitSecret(pendingSecret.name, secretValue.trim()));
		addToast(t(toast.key), toast.type, toast.ms);
		secretValue = '';
		secretConsented = false;
	}

	function handleSecretCancel() {
		void cancelSecret(); /* never rejects; a dismissal that does not arrive brings the prompt back */
		secretValue = '';
		secretConsented = false;
	}

	// Connect-mail prompt state — mirrors the secret prompt UX (consent gate →
	// masked password). The password is POSTed straight to the mail-account
	// route and never enters chat/SSE/agent context.
	let mailPassword = $state('');
	let mailConsented = $state(false);
	let mailSubmitting = $state(false);
	let mailInputEl = $state<HTMLInputElement>();

	const mailConnectGeneration = $derived(getMailConnectGeneration());

	// Reset connect-mail UI state when a new prompt arrives.
	$effect(() => {
		void mailConnectGeneration; // track
		mailPassword = '';
		mailConsented = false;
		mailSubmitting = false;
	});

	// Auto-focus the password input once the user has consented.
	$effect(() => {
		if (mailConsented && mailInputEl) {
			requestAnimationFrame(() => mailInputEl?.focus());
		}
	});

	async function handleMailConnectSave() {
		if (!pendingMailConnect || !mailPassword.trim() || mailSubmitting) return;
		mailSubmitting = true;
		const result = await submitMailConnect(mailPassword.trim());
		mailSubmitting = false;
		if (result.ok) {
			addToast(t('chat.mail_connect_success'), 'success', 3000);
			mailPassword = '';
			mailConsented = false;
		} else {
			// Keep the form open so the user can fix the password and retry.
			addToast(result.error ?? t('chat.mail_connect_error'), 'error', 6000);
		}
	}

	function handleMailConnectCancel() {
		void cancelMailConnect(); /* never rejects; a dismissal that does not arrive brings the prompt back */
		mailPassword = '';
		mailConsented = false;
		mailSubmitting = false;
	}

	// Multi-question batch mode: collect all answers before sending.
	// Two sources feed this UI:
	//   v2 (protocol=2): server sends a single `prompt_tabs` SSE event →
	//        pendingTabsPrompt is populated, `submitBatch` resolves the whole
	//        batch in ONE reply via /reply-tabs.
	//   v1 (legacy): server sends N sequential `prompt` events for one
	//        multi-question ask_user → we sniff the tool_call's `questions`
	//        array, collect answers locally, reply sequentially with
	//        waitForNextPrompt between replies.
	interface BatchQuestion { question: string; options: string[]; header?: string; }
	let batchQuestions = $state<BatchQuestion[]>([]);
	let batchAnswers = $state<string[]>([]);
	let batchSelections = $state<string[][]>([]);
	let batchFocusIdx = $state(0);
	let inBatchMode = $state(false);
	let batchMode = $state<'v1' | 'v2' | null>(null);
	let batchTabsPromptId = $state<string | null>(null);
	let batchFreetext = $state('');
	// Transient "Allow/Deny was clicked, waiting for tool to start" state. The
	// store clears `pendingPermission` immediately on click (so the inline
	// form would otherwise vanish), leaving the user staring at a regular
	// streaming spinner with no visible confirmation that their click was
	// received. We hold the form open in an "in-flight" state for a few
	// seconds so the click feels like it produced a result.
	let approvalInflight = $state<{ question: string; segments?: PromptSegment[]; ownLine?: PromptSegment[]; state: RunningState; elsewhere?: boolean } | null>(null);
	/** What the bar says was allowed or refused: the line the answered question folds to, the
	 *  engine's own line where it sent one, never the question with the marks of its markdown. */
	const inflightLine = $derived(approvalInflight === null ? [] : answeredLine(approvalInflight.question, approvalInflight.segments, approvalInflight.ownLine));
	let approvalInflightTimer: ReturnType<typeof setTimeout> | null = null;
	let recordingSeconds = $state(0);
	let recordingTimer: ReturnType<typeof setInterval> | null = null;
	let transcribing = $state(false);
	// Voice capabilities come from the shared voice-info store so StatusBar
	// (auto-speak toggle) and ChatView (speaker button, privacy hint) stay in
	// lockstep without duplicating the /api/voice/info probe.
	void ensureVoiceInfoProbed();
	const transcribeProvider = $derived(getSttProvider());
	const ttsAvailable = $derived(isTtsAvailable());
	// ux U-074: on an instance connected to a Shopify store dictation runs only with whisper.cpp
	// on the instance; without it the mic would only fail, so it is not shown. Elsewhere the mic
	// stays as it was.
	const micHidden = $derived(isSpeechServiceOff() && !isSttAvailable());

	const voicePrivacyKey = $derived(
		transcribeProvider === 'mistral-voxtral' ? 'chat.voice_privacy_hint'
		: transcribeProvider === 'whisper-cpp' ? 'chat.voice_privacy_hint_local'
		: null,
	);

	const pendingChangeset = $derived(getPendingChangeset());
	const rollbackStopped = $derived(getRollbackStopped());
	const changesetLoading = $derived(getChangesetLoading());

	const UNSUPPORTED_FORMATS = new Set(['image/heic', 'image/heif']);
	// Anthropic resizes images server-side to 1568px on the long edge for vision
	// processing; sending anything larger just wastes bytes against the 5 MB
	// payload cap. JPEG q=0.85 is the standard quality/size sweet spot.
	const IMAGE_MAX_LONG_EDGE = 1568;
	const IMAGE_JPEG_QUALITY = 0.85;
	const IMAGE_MAX_B64_BYTES = 5 * 1024 * 1024;

	function addFile(file: File) {
		// HEIC/HEIF can't be decoded by most browsers
		const lowerName = file.name.toLowerCase();
		if (UNSUPPORTED_FORMATS.has(file.type) || lowerName.endsWith('.heic') || lowerName.endsWith('.heif')) {
			addToast('HEIC/HEIF nicht unterstützt. Bitte als JPEG oder PNG exportieren.', 'error', 5000);
			return;
		}

		if (file.type.startsWith('image/')) {
			// Downscale to Anthropic's vision long-edge target before upload —
			// keeps 12 MP phone photos under the 5 MB base64 cap without hitting
			// the network with bytes that the server-side resize would discard.
			const img = new Image();
			const url = URL.createObjectURL(file);
			img.onload = () => {
				const w0 = img.naturalWidth;
				const h0 = img.naturalHeight;
				const longEdge = Math.max(w0, h0);
				const scale = longEdge > IMAGE_MAX_LONG_EDGE ? IMAGE_MAX_LONG_EDGE / longEdge : 1;
				const canvas = document.createElement('canvas');
				canvas.width = Math.round(w0 * scale);
				canvas.height = Math.round(h0 * scale);
				const ctx = canvas.getContext('2d');
				if (!ctx) {
					URL.revokeObjectURL(url);
					addToast(t('common.error'), 'error');
					return;
				}
				ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
				const keepPng = file.type === 'image/png';
				const outType = keepPng ? 'image/png' : 'image/jpeg';
				const dataUrl = keepPng
					? canvas.toDataURL('image/png')
					: canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY);
				const base64 = dataUrl.split(',')[1] ?? '';
				URL.revokeObjectURL(url);
				if (base64.length > IMAGE_MAX_B64_BYTES) {
					const mb = (base64.length / (1024 * 1024)).toFixed(1);
					addToast(`Bild zu groß (${mb} MB nach Komprimierung). Bitte vorher verkleinern.`, 'error', 6000);
					return;
				}
				const ext = outType.split('/')[1] ?? 'png';
				pendingFiles = [...pendingFiles, { name: file.name.replace(/\.\w+$/, `.${ext}`), type: outType, data: base64 }];
			};
			img.onerror = () => { URL.revokeObjectURL(url); addToast(t('common.error'), 'error'); };
			img.src = url;
		} else {
			const reader = new FileReader();
			reader.onload = () => {
				const base64 = (reader.result as string).split(',')[1] ?? '';
				pendingFiles = [...pendingFiles, { name: file.name, type: file.type, data: base64 }];
			};
			reader.readAsDataURL(file);
		}
	}

	function handleFiles(e: Event) {
		const input = e.target as HTMLInputElement;
		if (!input.files) return;
		for (const file of input.files) {
			addFile(file);
		}
		input.value = '';
	}

	/** True only when the drag actually carries files (not text selections). */
	function dragHasFiles(e: DragEvent): boolean {
		return Array.from(e.dataTransfer?.types ?? []).includes('Files');
	}

	function handleDragOver(e: DragEvent) {
		if (!ready || accessEnded || !dragHasFiles(e)) return;
		// preventDefault is REQUIRED for the drop event to fire at all.
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
		isDragging = true;
	}

	function handleDrop(e: DragEvent) {
		if (accessEnded || !dragHasFiles(e)) { isDragging = false; return; }
		e.preventDefault();
		isDragging = false;
		for (const file of e.dataTransfer?.files ?? []) {
			addFile(file);
		}
	}

	function removeFile(idx: number) {
		pendingFiles = pendingFiles.filter((_, i) => i !== idx);
	}

	// Voice input architecture (v2):
	//
	// State machine: idle → starting → recording → processing → idle.
	// Mic button is a strict tap-to-toggle on every device — pointerdown/up
	// hold-to-record was racy (async getUserMedia vs pointerup, double-fire
	// from synthesised click) and produced empty captures.
	//
	// Recording UI: the button itself is the indicator (red bg + soft pulse +
	// timer badge). The chat input stays visible underneath; no parallel
	// "recording mode" UI swap. Tap the same button to stop + transcribe.
	//
	// MediaStream lifecycle: allocated lazily on the first tap, persisted at
	// module scope, released on (a) MIC_IDLE_RELEASE_MS of no recording,
	// (b) component teardown, (c) `beforeunload`, (d) `visibilitychange` to
	// hidden, (e) SvelteKit `afterNavigate`. Re-creating the stream per
	// recording drove iOS Safari into a stuck audio-session state where every
	// session past the second handed MediaRecorder a header-only WebM (~60
	// bytes). Persisting eliminates that path entirely.
	//
	// No AnalyserNode / waveform: the analyser path corrupts MediaRecorder
	// output on iOS, and a CSS-only placeholder looked weird. The pulsing
	// red mic button alone is the recording-active signal.
	let mediaRecorder: MediaRecorder | null = null;
	let isStartingRecording = $state(false);
	// Persistent mic resources — reused across recordings within the session.
	// The acquire/reuse/release/recycle policy lives in utils/mic-session.ts so
	// it can be tested; this component cannot be imported in vitest.
	const MIC_IDLE_RELEASE_MS = 60_000;
	const micSession = createMicSession<MediaStream>({
		acquire: () => navigator.mediaDevices.getUserMedia({ audio: true }),
		setTimer: (fn, ms) => setTimeout(fn, ms),
		clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		// The only trace this failure leaves anywhere. The blob never reaches the
		// server, and web-ui has no client telemetry sink, so without this line
		// the next report is again "voice just stopped working".
		onRecycle: (bytes, durationMs) => {
			console.warn('[voice] capture had no audio, dropped the mic session', { bytes, durationMs });
		},
	}, MIC_IDLE_RELEASE_MS);

	const ensureMicStream = (): Promise<MediaStream> => micSession.ensure();
	const scheduleMicRelease = (): void => micSession.scheduleRelease();
	const releaseMicNow = (): void => micSession.releaseNow();

	function cleanupRecording() {
		recording = false;
		recordingSeconds = 0;
		if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; }
		mediaRecorder = null;
		// Don't tear down the stream here — schedule an idle release so a
		// subsequent quick re-tap reuses the same audio session.
		scheduleMicRelease();
	}

	async function startRecording() {
		// `transcribing` guards the keyboard shortcut path — the on-screen mic
		// button is already removed from the DOM while the composer shows the
		// transcribing spinner.
		if (recording || isStartingRecording || transcribing) return;
		// The keyboard shortcut reaches here too: where the mic is hidden (ux U-074) a recording
		// would run with no visible indicator and could only fail.
		if (micHidden) return;
		// After an ended access the shortcut must not start what the button no longer offers.
		if (accessEnded) return;
		isStartingRecording = true;
		try {
			if (!navigator.mediaDevices?.getUserMedia) {
				addToast(t('chat.mic_requires_https'), 'error');
				return;
			}
			const stream = await ensureMicStream();

			const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
				: MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4'
				: '';
			const recorder = mimeType
				? new MediaRecorder(stream, { mimeType })
				: new MediaRecorder(stream);
			const actualMime = recorder.mimeType || 'audio/webm';
			const ext = actualMime.includes('mp4') ? 'mp4' : actualMime.includes('aac') ? 'aac' : 'webm';
			const chunks: Blob[] = [];

			recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
			let startedAt = 0;
			recorder.onstop = async () => {
				const durationMs = startedAt === 0 ? 0 : Date.now() - startedAt;
				cleanupRecording();

				const blob = new Blob(chunks, { type: actualMime });

				// Weigh the recording before spending a transcribe call on it. The
				// session decides what a small blob MEANS — a brief tap, a wedged
				// audio session, or a teardown mid-recording — because the three
				// need different answers and only one of them is a fault.
				const verdict = micSession.afterCapture(blob.size, durationMs);
				if (verdict !== 'captured') {
					if (verdict === 'short') addToast(t('chat.voice_too_short'), 'error');
					if (verdict === 'empty') addToast(t('chat.voice_empty_capture'), 'error');
					// 'aborted' says nothing: the user backgrounded or navigated away.
					return;
				}

				// Lock the composer into the transcribing state — it swaps the
				// input row for a spinner, so a second voice message cannot be
				// started (mic, typing or send) until this one fully resolves.
				// This is the double-submit guard: one voice turn at a time.
				transcribing = true;

				// Show placeholder bubble immediately with live transcription
				const placeholderIdx = pushPlaceholder(`🎤 ${t('chat.voice_processing')}`);

				const reader = new FileReader();
				reader.onerror = () => {
					transcribing = false;
					removePlaceholder(placeholderIdx);
					addToast(t('chat.transcribe_failed'), 'error');
				};
				reader.onload = async () => {
					try {
						// Inside the try so a non-string result still hits the
						// `finally` below — otherwise `transcribing` would stay
						// true and lock the composer permanently.
						const base64 = (reader.result as string).split(',')[1] ?? '';
						const res = await fetch(`${getApiBase()}/transcribe`, {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ audio: base64, filename: `voice.${ext}`, language: getLocale() })
						});

						if (!res.ok || !res.body) {
							removePlaceholder(placeholderIdx);
							addToast(res.ok ? t('chat.transcribe_failed') : transcribeFailureText(res.status), 'error');
							return;
						}

						// Read SSE stream — show segments live in the bubble
						const sseReader = res.body.getReader();
						const decoder = new TextDecoder();
						let finalText = '';
						let segments: string[] = [];
						let sseBuffer = '';

						while (true) {
							const { done: streamDone, value } = await sseReader.read();
							if (streamDone) break;
							sseBuffer += decoder.decode(value, { stream: true });
							const lines = sseBuffer.split('\n');
							sseBuffer = lines.pop() ?? '';
							for (const line of lines) {
								if (!line.startsWith('data: ')) continue;
								const data = JSON.parse(line.slice(6)) as { status?: string; segment?: string; done?: boolean; text?: string; error?: string };
								if (data.status === 'transcribing') {
									updatePlaceholder(placeholderIdx, `🎤 ${t('chat.transcribing')}`);
								} else if (data.segment) {
									segments.push(data.segment);
									updatePlaceholder(placeholderIdx, `🎤 ${segments.join(' ')}`);
								} else if (data.done && data.text) {
									finalText = data.text;
								} else if (data.error) {
									removePlaceholder(placeholderIdx);
									addToast(t('chat.transcribe_failed'), 'error');
									return;
								}
							}
						}

						// Replace placeholder with final text. Default lands the
						// transcript in the chat input for review/edit — Whisper /
						// Voxtral are materially less accurate for non-English, so
						// auto-sending hides mis-transcriptions until after the LLM
						// has already paid for them. Power users opt back into the
						// old auto-send via the StatusBar toggle.
						removePlaceholder(placeholderIdx);
						const trimmed = finalText.trim();
						if (trimmed) {
							// An open changeset review holds the send: the transcript then lands in
							// the input like a reviewed one, instead of being lost.
							if (isVoiceAutoSendEnabled() && !sendBlockedByReview()) {
								// Transcription is done — release the composer before the
								// agent run starts. The run has its own presence (the
								// streaming activity bar); keeping `transcribing` true
								// through `await sendMessage` would freeze the composer on
								// "Transcribing…" for the entire answer.
								transcribing = false;
								void sendMessage(`🎤 ${trimmed}`, undefined, undefined, { typed: true, composedFromEmpty: true });
							} else {
								// Append rather than replace so a typed prefix isn't
								// clobbered when the user dictates after typing.
								const existing = inputText.trimEnd();
								inputText = existing ? `${existing} ${trimmed}` : trimmed;
								void tick().then(() => {
									if (!textareaEl) return;
									autoResize({ target: textareaEl } as unknown as Event);
									textareaEl.focus();
								});
							}
						}
					} catch {
						removePlaceholder(placeholderIdx);
						addToast(t('chat.transcribe_failed'), 'error');
					} finally {
						// Release the composer no matter how the turn ended —
						// success, transcribe error, or network failure.
						transcribing = false;
					}
				};
				reader.readAsDataURL(blob);
			};

			// Timeslice (1s): forces periodic dataavailable events instead of a
			// single one at stop. iOS Safari's audio session occasionally drops
			// the final-only data event on second-and-later recordings; with a
			// timeslice the chunks accumulate as audio flows, so even a glitched
			// session still hands us populated chunks.
			recorder.start(1000);
			startedAt = Date.now();
			recording = true;
			recordingSeconds = 0;
			recordingTimer = setInterval(() => { recordingSeconds++; }, 1000);
			mediaRecorder = recorder;
		} catch (err) {
			if (err instanceof MicSessionReleased) return; // user left mid-prompt
			if (err instanceof DOMException && err.name === 'NotAllowedError') {
				addToast(t('chat.mic_denied'), 'error');
			} else {
				addToast(t('chat.mic_unavailable'), 'error');
			}
		} finally {
			isStartingRecording = false;
		}
	}

	function stopRecording() {
		const recorder = mediaRecorder;
		if (!recording || !recorder) return;
		// Re-entry guard: clear the ref synchronously so a second tap, fired
		// before the async `stop` event lands, cannot call .stop() again on an
		// already-inactive recorder (which throws InvalidStateError).
		mediaRecorder = null;
		recorder.stop();
	}

	// Standalone onboarding: check if LLM provider is configured
	let hasApiKey = $state<boolean | null>(null);
	let activeProvider = $state<string>('anthropic');
	let activeApiBaseUrl = $state<string>('');
	let setupKey = $state('');
	let setupSaving = $state(false);
	let justCompleted = $state(false);

	async function checkApiKey() {
		try {
			const res = await fetch(`${getApiBase()}/secrets/status`);
			const data = (await res.json()) as { provider?: string; configured: Record<string, boolean> };
			activeProvider = data.provider ?? 'anthropic';
			hasApiKey = data.configured['api_key'] ?? false;
			// /api/secrets/status doesn't expose api_base_url; fetch from /api/config
			// so the inline-setup form can render the right copy (Mistral vs Custom
			// OpenAI-compatible vs straight Anthropic) — pre-fix this hardcoded
			// "sk-ant-..." and console.anthropic.com regardless of active provider,
			// confusing every Hosted-BYOK tenant who picked Mistral in Settings →
			// LLM and was then asked to paste an Anthropic key (caught on a
			// staging meridian-demo walk).
			try {
				const cfg = await fetch(`${getApiBase()}/config`).then(r => r.json()) as { api_base_url?: string };
				activeApiBaseUrl = cfg.api_base_url ?? '';
			} catch { /* keep default */ }
		} catch {
			hasApiKey = null; // Engine not reachable
		}
	}

	/** Resolve the user-facing provider variant for the inline setup form. */
	function inlineProviderVariant(): 'anthropic' | 'mistral' | 'openai-custom' {
		if (activeProvider === 'anthropic') return 'anthropic';
		if (activeProvider === 'openai' && isMistralPresetBase(activeApiBaseUrl)) return 'mistral';
		return 'openai-custom';
	}

	async function saveInlineKey() {
		if (!setupKey.trim()) return;
		const variant = inlineProviderVariant();
		// Per-provider prefix validation (best-effort). Mistral keys are opaque
		// hex; Anthropic uses sk-ant-; OpenAI uses sk-… — only the Anthropic
		// case is strict enough to catch typos without false-positives.
		if (variant === 'anthropic' && !setupKey.trim().startsWith('sk-ant-')) {
			addToast(t('onboard.api_key_format'), 'error', 4000);
			return;
		}
		const slot = variant === 'anthropic' ? 'ANTHROPIC_API_KEY'
			: variant === 'mistral' ? 'MISTRAL_API_KEY'
			: 'OPENAI_API_KEY';
		setupSaving = true;
		try {
			await fetch(`${getApiBase()}/secrets/${slot}`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ value: setupKey })
			});
			setupKey = '';
			hasApiKey = true;
			justCompleted = true;
			addToast(t('onboard.key_saved'), 'success');
			setTimeout(() => { justCompleted = false; }, 5000);
		} catch {
			addToast(t('common.save_failed'), 'error');
		}
		setupSaving = false;
	}

	function answerPrompt(answer: string, display?: string) {
		// Batch mode handles both v1 (sequential) and v2 (tabs). The v2 path
		// has no pendingPermission — it has pendingTabsPrompt instead — so we
		// must NOT early-return on !pendingPermission in batch mode.
		if (inBatchMode) {
			batchAnswers[batchFocusIdx] = answer;
			batchAnswers = [...batchAnswers]; // trigger reactivity
			selectedOptions = [];

			// v2: persist partial progress so a reconnect restores the batch.
			if (batchMode === 'v2' && batchTabsPromptId) {
				void postTabProgress(batchTabsPromptId, batchAnswers.map(a => a || null)); /* catches; progress is advisory */
			}

			// Find next unanswered
			const nextEmpty = batchAnswers.findIndex((a, i) => i > batchFocusIdx && !a);
			if (nextEmpty !== -1) {
				batchFocusIdx = nextEmpty;
			} else {
				// All answered — check if any still empty
				const firstEmpty = batchAnswers.findIndex(a => !a);
				if (firstEmpty !== -1) {
					batchFocusIdx = firstEmpty;
				} else {
					// All filled — submit all
					void submitBatch(); /* never rejects; a reply that does not arrive is reported */
				}
			}
			return;
		}

		// Single-question path: requires pendingPermission.
		if (!pendingPermission) return;
		// Keep only the last answer — back-to-back prompts during one run
		// were stacking the entire decision history above the active prompt
		// and pushing the chat off-screen. Users only need the last answer
		// to reconsider via the "edit" button below.
		// What the bar says was decided (`answered-state.ts`); none for an answer that is no key, except a skip.
		const state = answeredState(pendingPermission.consent, answer);
		answeredConsent = pendingPermission.consent;
		answeredPromptId = pendingPermission.promptId;
		answeredPrompts = [{ question: pendingPermission.question, ...(pendingPermission.segments ? { segments: pendingPermission.segments } : {}), ...(pendingPermission.line ? { ownLine: pendingPermission.line } : {}), lang: cardLang, markdown: !(isGuardConsent(pendingPermission.consent) || pendingPermission.consent === 'deep'), answer: display ?? answer, ...(state !== undefined ? { decided: state } : {}) }];
		// Answers to the engine's confirmations (its keys) hand off to a tool that takes
		// seconds to run. The store clears `pendingPermission` synchronously
		// inside replyPermission(), so without this we'd swap straight from
		// the prompt card to the streaming spinner with no acknowledgment
		// that the click landed. Hold a transient confirmation in the same
		// slot until the next assistant token streams or a short timeout.
		// It says the bar's state. An adjust asks what to change and the run goes on, and a skip
		// decided nothing: neither is acknowledged.
		if (state !== undefined && state !== 'skipped') {
			approvalInflight = { question: pendingPermission.question, ...(pendingPermission.segments ? { segments: pendingPermission.segments } : {}), ...(pendingPermission.line ? { ownLine: pendingPermission.line } : {}), state };
			if (approvalInflightTimer) clearTimeout(approvalInflightTimer);
			approvalInflightTimer = setTimeout(() => { approvalInflight = null; approvalInflightTimer = null; }, 6000);
		}
		selectedOptions = [];
		void replyPermission(answer); /* never rejects; a reply that does not arrive is reported */
	}

	/**
	 * The bar's refusal. It answers the question the bar SHOWED (`promptId`), so one that has been
	 * replaced since is left alone. Only the engine's own yes/no confirmation (`guard`) has it. The
	 * bar never allows anything: it leaves out what the card says.
	 */
	function denyFromBar(promptId: string): void {
		if (inBatchMode || !isGuardConsent(pendingPermission?.consent) || pendingPermission?.promptId !== promptId) return;
		answerPrompt('deny', t('chat.deny'));
	}

	/** Toggle an option in/out of the multi-select working set. */
	function toggleOption(option: string) {
		selectedOptions = selectedOptions.includes(option)
			? selectedOptions.filter(o => o !== option)
			: [...selectedOptions, option];
	}

	/** Submit a multi-select answer: the wire payload is a JSON array (robust —
	 *  labels with commas survive); the answered-chip shows a readable join. */
	function submitMultiSelect() {
		if (selectedOptions.length === 0) return;
		answerPrompt(JSON.stringify(selectedOptions), selectedOptions.join(', '));
	}

	async function submitBatch() {
		// v2: one-shot reply. Engine's promptTabs resolves with the whole array.
		if (batchMode === 'v2' && batchTabsPromptId) {
			await replyPermissionTabs(batchAnswers.map(a => a || '__dismissed__'));
			resetBatch();
			return;
		}
		// v1 legacy fallback: Engine's ask-user.ts loops through `questions` and
		// calls promptUser once per question — each with its own promptId. We
		// reply then wait for the NEXT promptId via SSE before sending the next
		// answer. Fixed timing (setTimeout) raced on slow connections; the
		// observer approach below removes that race for legacy engines.
		for (let idx = 0; idx < batchAnswers.length; idx++) {
			// A model's answers answer the model's questions only: the engine's own confirmation,
			// arrived between two of them, is left for its own card.
			if (getPendingPermission()?.consent !== undefined) break;
			const prevPromptId = getPendingPermission()?.promptId;
			void replyPermission(batchAnswers[idx]!); /* never rejects; a reply that does not arrive is reported */
			// A question without its id is not answered (`replyPermission` brings the open one back
			// instead), and that one is not the next of this batch: stop, so no later answer lands on it.
			if (prevPromptId === undefined) break;
			if (idx + 1 < batchAnswers.length) {
				const arrived = await waitForNextPrompt(prevPromptId);
				if (!arrived) break; // tool errored or completed early — stop sending
			}
		}
		resetBatch();
	}

	function resetBatch(): void {
		inBatchMode = false;
		batchMode = null;
		batchTabsPromptId = null;
		batchQuestions = [];
		batchAnswers = [];
		batchSelections = [];
		batchFocusIdx = 0;
		lastBatchToolId = '';
	}

	/** Resolve true once pendingPermission carries a new promptId, or false on timeout. */
	async function waitForNextPrompt(prevPromptId: string | undefined, timeoutMs = 15_000): Promise<boolean> {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			const cur = getPendingPermission();
			if (cur && cur.promptId !== prevPromptId) return true;
			await new Promise(r => setTimeout(r, 50));
		}
		return false;
	}

	// v1 fallback: detect multi-question ask_user from tool_call input
	let lastBatchToolId = $state('');

	// v2 path: server sends a single `prompt_tabs` SSE event. This effect
	// observes pendingTabsPrompt and enters batch mode authoritatively (no
	// sniffing). Wins over v1 if both signals arrive.
	$effect(() => {
		const tabs = pendingTabsPrompt;
		if (!tabs) {
			if (batchMode === 'v2') resetBatch();
			return;
		}
		if (batchMode === 'v2' && batchTabsPromptId === tabs.promptId) return;
		batchQuestions = tabs.questions.map(q => ({
			question: q.question,
			options: (q.options ?? []).filter((o: string) => o !== '\x00'),
			header: q.header,
		}));
		// Restore partial answers if the server had any (reconnect mid-batch).
		const partial = tabs.partialAnswers ?? [];
		batchAnswers = tabs.questions.map((_q, i) => partial[i] ?? '');
		batchSelections = tabs.questions.map(() => [] as string[]);
		batchFocusIdx = batchAnswers.findIndex(a => !a);
		if (batchFocusIdx < 0) batchFocusIdx = 0;
		batchMode = 'v2';
		batchTabsPromptId = tabs.promptId;
		inBatchMode = true;
	});

	// v1 fallback: sniff tool_call.input.questions when pendingPermission is set
	// and no v2 tabs prompt is active.
	$effect(() => {
		if (pendingTabsPrompt) return; // v2 path owns it
		if (!pendingPermission) {
			if (!isStreaming && inBatchMode && batchMode === 'v1') resetBatch();
			return;
		}
		// The engine's own confirmation is never one of the model's batched questions: its card
		// is shown, and no batch answer can reach it.
		if (pendingPermission.consent !== undefined) {
			if (inBatchMode && batchMode === 'v1') resetBatch();
			return;
		}
		const lastMsg = messages[messages.length - 1];
		if (!lastMsg?.toolCalls) return;
		const askUserTc = lastMsg.toolCalls.findLast(tc => tc.name === 'ask_user' && tc.status === 'running');
		if (!askUserTc) return;

		// Check if this is a NEW ask_user (different from the one we already batched)
		const tcId = JSON.stringify(askUserTc.input).slice(0, 100);
		if (inBatchMode && tcId === lastBatchToolId) return; // same batch, skip

		const input = askUserTc.input as Record<string, unknown> | null;
		const questions = input?.['questions'] as BatchQuestion[] | undefined;
		if (questions && questions.length > 1) {
			batchQuestions = questions.map(q => ({
				question: q.question,
				options: (q.options ?? []).filter((o: string) => o !== '\x00'),
				header: q.header,
			}));
			batchAnswers = new Array(questions.length).fill('');
			batchSelections = questions.map(() => [] as string[]);
			batchFocusIdx = 0;
			inBatchMode = true;
			batchMode = 'v1';
			lastBatchToolId = tcId;
		}
	});


	function handlePaste(e: ClipboardEvent) {
		const items = e.clipboardData?.items;
		if (!items) return;
		for (const item of items) {
			if (item.kind === 'file') {
				e.preventDefault();
				const file = item.getAsFile();
				if (!file) continue;
				// Use addFile which handles image conversion
				const name = file.name || `paste-${Date.now()}.${file.type.split('/')[1] ?? 'png'}`;
				addFile(new File([file], name, { type: file.type }));
			}
		}
	}


	$effect(() => { void checkApiKey(); /* catches and sets its state */ });

	// Clear answered stack when streaming fully ends (not between sequential prompts)
	$effect(() => { if (!isStreaming && !pendingPermission && answeredPrompts.length > 0) answeredPrompts = []; });

	const messages = $derived(getMessages());
	// A note for a capped message names a step by who can change the cap; whichever way the note
	// arrived (live, from the server, from this browser's copy), ask for that once.
	$effect(() => {
		if (messages.some((m) => m.note?.budget !== undefined || (m.blocks?.some((b) => b.type === 'notice' && b.budget !== undefined) ?? false))) learnBudgetAudience();
	});
	const isStreaming = $derived(getIsStreaming());
	const streamActivity = $derived(getStreamingActivity());
	const streamToolName = $derived(getStreamingToolName());
	const streamToolPhase = $derived(getStreamingToolPhase());
	const currentToolStartedAt = $derived(getCurrentToolStartedAt());
	const lastEventAt = $derived(getLastEventAt());

	// Once the run is fully done — or a new prompt fires — the post-approval
	// confirmation is stale. (We can't use streamToolName as a signal because
	// the tool the user just authorised was already "running" while the
	// permission prompt was open, so it's set before AND after the click.)
	$effect(() => {
		if (!approvalInflight) return;
		if (!isStreaming || pendingPermission) {
			if (approvalInflightTimer) { clearTimeout(approvalInflightTimer); approvalInflightTimer = null; }
			approvalInflight = null;
		}
	});

	// Belt-and-braces unmount cleanup: if the user navigates away during the
	// 6 s confirmation window the pending setTimeout would otherwise still
	// fire and write into a destroyed component's $state.
	$effect(() => () => {
		if (approvalInflightTimer) { clearTimeout(approvalInflightTimer); approvalInflightTimer = null; }
	});

	// Auto-speak per text-block. The chat store bumps `completedTextBlockGen`
	// every time the assistant closes a text block — either because a tool
	// call interrupts the writing or the turn ends. We pick that up here and
	// enqueue the block via `playSpeechQueued`, which chains playbacks via
	// `audio.onended` so block-N speaks while the model is still writing
	// block-(N+1). The first block's TTS request fires within ~100 ms of the
	// model starting the next tool call, so the user hears something almost
	// immediately instead of waiting for the whole turn to finish.
	const completedBlockGen = $derived(getCompletedTextBlockGen());
	let prevCompletedGen = 0;
	$effect(() => {
		const gen = completedBlockGen;
		if (gen <= prevCompletedGen) return;
		prevCompletedGen = gen;
		if (!ttsAvailable || !isAutoSpeakEnabled()) return;
		const block = getCompletedTextBlock();
		if (!block.content.trim()) return;
		maybeShowPrivacyHint(t('chat.tts_privacy_hint'));
		void playSpeechQueued(block.content, block.key).then((err) => {
			if (err) addToast(formatSpeakError(err), 'error');
		});
	});

	// Translate the SpeakError discriminator into a user-facing string. Lives
	// here (not in the speak store) so the speak store stays free of i18n
	// concerns and so the toast text stays in the same module as `addToast`.
	function formatSpeakError(err: SpeakError): string {
		switch (err.code) {
			case 'unavailable': return t('chat.speak_failed_unavailable');
			case 'too_long':    return t('chat.speak_failed_too_long');
			case 'http':        return speakHttpFailureText(err.status);
			case 'network':     return t('chat.speak_failed_network');
			case 'stream':      return t('chat.speak_failed_stream');
			case 'synth':       return t('chat.speak_failed_synth');
			case 'empty':       return t('chat.speak_failed_empty');
			case 'blocked':     return t('chat.speak_failed_blocked');
		}
	}

	// Double-tap the modifier key (⌘ on macOS, Ctrl on Win/Linux) to toggle
	// voice recording — Raycast/Spotlight-style, zero collision with any
	// other shortcut because the modifier alone is never bound to anything.
	//
	// Detection rule: two bare modifier presses within 350 ms without any
	// other key pressed in between. "Bare" means we saw the keydown + keyup
	// of the modifier with no intervening keydown of another key — that
	// filters out normal chord usage like ⌘K, where the modifier goes down
	// first but is followed by another key.
	$effect(() => {
		const TAP_WINDOW_MS = 350;
		let lastTap = 0;
		let heldModifier: 'Meta' | 'Control' | null = null;
		let chordBroken = false;

		function onKeyDown(e: KeyboardEvent): void {
			if (e.key === 'Meta' || e.key === 'Control') {
				if (heldModifier === null) {
					heldModifier = e.key;
					chordBroken = false;
				}
				return;
			}
			if (heldModifier !== null) chordBroken = true;
		}

		function onKeyUp(e: KeyboardEvent): void {
			if (e.key !== 'Meta' && e.key !== 'Control') return;
			if (heldModifier !== e.key) return;
			const wasBareTap = !chordBroken;
			heldModifier = null;
			chordBroken = false;
			if (!wasBareTap) { lastTap = 0; return; }

			const now = Date.now();
			if (now - lastTap < TAP_WINDOW_MS) {
				lastTap = 0;
				if (recording) stopRecording();
				else void startRecording();
			} else {
				lastTap = now;
			}
		}

		window.addEventListener('keydown', onKeyDown);
		window.addEventListener('keyup', onKeyUp);
		return () => {
			window.removeEventListener('keydown', onKeyDown);
			window.removeEventListener('keyup', onKeyUp);
		};
	});
	const streamingLabel = $derived.by(() => {
		if (!isStreaming) return '';
		if (streamActivity === 'writing') return t('chat.activity.writing');
		if (streamActivity === 'thinking') return t('chat.activity.thinking');
		if (streamActivity === 'tool' && streamToolName) {
			// Sub-phase label from a tool that emits tool_progress (currently
			// only api_setup bootstrap docs_url path) wins over the generic
			// per-tool label — otherwise a 5-8s extraction sits on a static
			// "Setting up API..." until the result lands.
			if (streamToolPhase && streamToolPhase.tool === streamToolName) {
				const phaseKey = `chat.activity.tool.${streamToolPhase.tool}.${streamToolPhase.phase}`;
				const translated = t(phaseKey);
				// Fall through to the per-tool label only if the i18n key was
				// missing (t() returns the key verbatim on miss).
				if (translated !== phaseKey) return translated;
			}
			// Specific tool label, fall back to generic "Arbeitet...". Tools
			// missing here were the gap users hit during research sessions —
			// web_crawl, write_artifact, spawn_agent, etc. all fell through to
			// the generic label, which gave no signal during minute-long calls.
			const toolLabels: Record<string, string> = {
				memory_recall: t('chat.activity.tool.memory_recall'),
				memory_store: t('chat.activity.tool.memory_store'),
				http_request: t('chat.activity.tool.http_request'),
				web_search: t('chat.activity.tool.web_search'),
				web_crawl: t('chat.activity.tool.web_crawl'),
				crawl_batch: t('chat.activity.tool.crawl_batch'),
				web_research: t('chat.activity.tool.web_research'),
				artifact_save: t('chat.activity.tool.artifact_save'),
				write_artifact: t('chat.activity.tool.write_artifact'),
				artifact_list: t('chat.activity.tool.artifact_list'),
				artifact_delete: t('chat.activity.tool.artifact_delete'),
				ask_user: t('chat.activity.tool.ask_user'),
				ask_secret: t('chat.activity.tool.ask_secret'),
				bash: t('chat.activity.tool.bash'),
				task_list: t('chat.activity.tool.task_list'),
				send_email: t('chat.activity.tool.send_email'),
				read_email: t('chat.activity.tool.read_email'),
				calendar: t('chat.activity.tool.calendar'),
				spawn_agent: t('chat.activity.tool.spawn_agent'),
				read_file: t('chat.activity.tool.read_file'),
				write_file: t('chat.activity.tool.write_file'),
				list_files: t('chat.activity.tool.list_files'),
				api_setup: t('chat.activity.tool.api_setup'),
				api_call: t('chat.activity.tool.api_call'),
				run_workflow: t('chat.activity.tool.run_workflow'),
				knowledge_recall: t('chat.activity.tool.knowledge_recall'),
				knowledge_store: t('chat.activity.tool.knowledge_store'),
				contacts_search: t('chat.activity.tool.contacts_search'),
				contacts_save: t('chat.activity.tool.contacts_save'),
				deals_search: t('chat.activity.tool.deals_search'),
				deals_save: t('chat.activity.tool.deals_save'),
				datastore_query: t('chat.activity.tool.datastore_query'),
				datastore_write: t('chat.activity.tool.datastore_write'),
			};
			const baseLabel = toolLabels[streamToolName] ?? t('chat.activity.tool.default');
			// Append the concrete subject (file, query, URL, …) of the running
			// tool call so the bar reads as a live ticker rather than a static
			// "working…". The running call is the last tool call on the last
			// assistant message while streamActivity is 'tool'.
			const lastMsg = messages[messages.length - 1];
			const tcs = lastMsg && lastMsg.role === 'assistant' ? lastMsg.toolCalls : undefined;
			const runningTc = tcs && tcs.length > 0 ? tcs[tcs.length - 1] : undefined;
			const subject = runningTc && runningTc.status === 'running'
				? toolCallLabel(runningTc)?.subject ?? ''
				: '';
			return subject ? `${baseLabel} · ${subject}` : baseLabel;
		}
		return t('chat.thinking');
	});
	const queueLength = $derived(getQueueLength());
	const pendingPermission = $derived(getPendingPermission());
	// The answer cue under the stack (cardBelow, readOnToAnswer): which question it is for, and whether it shows.
	const cueKey = $derived(pendingPermission && !inBatchMode ? `${pendingPermission.promptId ?? ''}\u0000${pendingPermission.question}` : null);
	const cueShown = $derived(cueKey !== null && ((cardBelow > 0 && cardBelowFor === cueKey) || cueHeldFor === cueKey));
	$effect(() => {
		if (cueShown) cueSeenFor = cueKey;
	});
	$effect(() => () => clearTimeout(cueHoldTimer));
	/** The language of the open confirmation's card: the one the engine worded it in, so its buttons
	 *  and its other words match its text, also after a reload or a switch of the page's language.
	 *  Any other question, and a confirmation from an engine that does not say: the page's. */
	const cardLang = $derived(pendingPermission?.consent !== undefined && pendingPermission.consentLanguage !== undefined ? pendingPermission.consentLanguage : getLocale());
	const ct = (key: string): string => tIn(cardLang, key);
	const ctf = (key: string, vars: Record<string, string>): string => tfIn(cardLang, key, vars);
	const questionBelowLabel = $derived(questionBelow === 1 ? ct('common.read_more_lines_one') : ctf('common.read_more_lines', { n: String(questionBelow) }));
	const pendingTabsPrompt = $derived(getPendingTabsPrompt());
	const pendingSecret = $derived(getPendingSecretPrompt());

	/**
	 * Cleaned once, so the `{#if}` guard and the render agree — guarding on the
	 * raw string opens a labelled box containing nothing for a zero-width prompt.
	 *
	 * 1200 is a backstop, not a bound: the tool caps the AGENT's span at 300
	 * server-side, and everything past that is the engine's own "already in the
	 * vault" hint. A cap near 300 would truncate the one line here the agent does
	 * not author.
	 */
	const secretAgentText = $derived(
		pendingSecret ? sanitizeFramingField(pendingSecret.prompt, 1200) : '',
	);
	const pendingMailConnect = $derived(getPendingMailConnect());
	const pendingTestQuestion = $derived(getPendingTestQuestion());
	const chatError = $derived(getChatError());
	// After an answer that named no question, focus goes to the sentence, not to a button of the
	// card that came back: that card may ask something else, and a button with focus is one key away.
	let chatErrorBanner = $state<HTMLDivElement | null>(null);
	// Runs on each such answer, and only then: not on a language switch or a later error.
	let unmatchedSeen = untrack(() => getUnmatchedAnswerCount());
	$effect(() => {
		const n = getUnmatchedAnswerCount();
		if (n > unmatchedSeen) { unmatchedSeen = n; untrack(() => chatErrorBanner)?.focus(); }
	});
	const chatErrorDetail = $derived(getChatErrorDetail());
	const runInterrupted = $derived(getRunInterrupted());
	const retryStatus = $derived(getRetryStatus());
	const isOffline = $derived(getIsOffline());
	const ready = $derived(hasApiKey !== false);
	const ctxBudget = $derived(getContextBudget());
	const compactionOffer = $derived(getCompactionOffer());
	const threadContained = $derived(getThreadContained());
	/** Why a message shows no frame: only an answer of the engine that delivered it may allow one. */
	function heldFrames(m: ChatMessage): 'loading' | 'reload' | 'code' | false {
		if (m.frames === 'ok' || m.frames === 'contained') return false;
		if (m.frames === 'code') return 'code';
		return m.frames === 'reload' ? 'reload' : 'loading';
	}
	// Set when the engine could not read whether this chat read store data (`contained-text.ts`):
	// every chat is locked then, so a new one does not help and is not offered.
	const threadContainedUnknown = $derived(getThreadContainedUnknown());
	/** The engine refused this reader the chat or its live run (register 1112, ux U-091). */
	const threadReadRefusal = $derived(getThreadReadRefusal());
	const containedOrigin = $derived(getContainedOrigin());
	/** What the line above the input of such a chat may promise, read from the config each time
	 *  such a chat opens: a bulk run only where this instance runs one that reads a Shopify store.
	 *  Null until read. A read that answers after a newer one began is dropped, so a chat
	 *  left and opened again shows what the newer read found. */
	let originKeys = $state<string[] | null>(null);
	let originRead = 0;
	// The config this tab saved last: read again after a save, so a model switch shows without a reload.
	let originEpoch = -1;
	$effect(() => {
		const epoch = configEpoch();
		if (!containedOrigin) { originRead++; if (originKeys !== null) originKeys = null; return; }
		if (originKeys !== null && epoch === originEpoch) return;
		originEpoch = epoch;
		const read = ++originRead;
		const keep = (keys: string[]): void => { if (read === originRead) originKeys = keys; };
		fetch(`${getApiBase()}/config`)
			.then(async (r) => { keep(originLineKeys(r.ok, r.ok ? await r.json() : null)); })
			.catch(() => { keep(originLineKeys(false, null)); });
	});

	/** Whether a read-only chat's bar adds the line that its model may not plan a bulk run
	 *  (`planLockLineShown`), read again after this tab saved the config. */
	let planLockLine = $state(false);
	let planLockRead = 0;
	$effect(() => {
		void configEpoch();
		if (!threadContained) { planLockRead++; planLockLine = false; return; }
		const read = ++planLockRead;
		const keep = (shown: boolean): void => { if (read === planLockRead) planLockLine = shown; };
		fetch(`${getApiBase()}/config`)
			.then(async (r) => { keep(planLockLineShown(r.ok, r.ok ? await r.json() : null)); })
			.catch(() => { keep(false); });
	});

	/** What the engine runs for a chat that read a store (`readContainedView`): the bar's and the
	 *  notice's texts. Read again after this tab saved the config. */
	let containedView = $state<ContainedView>(CONTAINED_VIEW_OFF);
	let containedViewRead = 0;
	$effect(() => {
		void configEpoch();
		const read = ++containedViewRead;
		const keep = (view: ContainedView): void => { if (read === containedViewRead) containedView = view; };
		fetch(`${getApiBase()}/config`)
			.then(async (r) => { keep(readContainedView(r.ok, r.ok ? await r.json() : null)); })
			.catch(() => { keep(CONTAINED_VIEW_OFF); });
	});
	const containedNotice = $derived(containedNoticeKeys(containedView));

	/** "Plan in a new chat": the store opens the chat; the composer takes the user's words,
	 *  unsent, for the user to read and change first. */
	function openPlanInNewChat() {
		planInNewChat();
		inputText = getContainedPrefill() ?? '';
		composerPrefilled = inputText !== '';
		void tick().then(() => {
			if (!textareaEl) return;
			autoResize({ target: textareaEl } as unknown as Event);
			textareaEl.focus();
		});
	}
	/** The chat this one came from with "Plan in a new chat", while it still exists and only reads. */
	const wayBack = $derived(wayBackTarget(getWayBackOrigin(), getThreads()));
	/** The way back is offered once this chat has an answer, and not while a run goes. */
	const wayBackShown = $derived(wayBack !== null && !isStreaming && messages.some((m) => m.role === 'assistant' && m.content.trim() !== ''));

	/** The sentence "Back to the shop chat" the composer took from the store. When the store lets
	 *  it go (another chat opened, or a run was sent) and the composer still holds it unchanged,
	 *  it goes from the composer too: opening a chat from the sidebar navigates first, so the
	 *  composer may have copied it again for a chat it does not belong to. */
	const wayBackPrefill = $derived(getWayBackPrefill());
	let composerWayBack: string | null = null;
	$effect(() => {
		const sentence = wayBackPrefill;
		untrack(() => {
			if (sentence === null && composerWayBack !== null && composerPrefilled && inputText === composerWayBack) inputText = '';
			composerWayBack = sentence;
		});
	});

	/** "Remember the results for the shop chat": a fixed request, sent as the app's text, not as typed. */
	function rememberForShopChat() {
		void sendMessage(t('contained.way_back_remember_task')); /* never rejects */
	}

	/** "Back to the shop chat": the store opens the old chat; the composer takes a fixed sentence,
	 *  unsent, for the user to send or change. */
	function openWayBack() {
		const sentence = t('contained.way_back_prefill');
		returnToOriginChat(sentence);
		inputText = getWayBackPrefill() ?? '';
		composerPrefilled = inputText !== '';
		void tick().then(() => {
			if (!textareaEl) return;
			autoResize({ target: textareaEl } as unknown as Event);
			textareaEl.focus();
		});
	}
	/**
	 * The percentage the compaction offer is actually judged on: the engine's
	 * cost-aware budget figure, not raw window fill. `usagePercent` is the
	 * fallback for an engine too old to send `budgetPercent`. See the offer bar
	 * below for why the difference is load-bearing.
	 */
	const offerPct = $derived(ctxBudget?.budgetPercent ?? ctxBudget?.usagePercent);
	const compacting = $derived(getIsCompacting());

	async function handleCompactClick() {
		const result = await compactNow();
		if (result.ok) {
			addToast(t('chat.compact_done'), 'success');
		} else if (result.error && result.error !== 'already-compacting' && result.error !== 'streaming') {
			addToast(t('chat.compact_failed'), 'error');
		}
	}

	// The workflow runs of the turn in progress, one card each (sticky above the composer).
	const workflowRuns = $derived(isStreaming ? workflowRunsOnScreen(messages) : []);

	const pendingPromptHead = $derived(getPendingPrompt());
	const workflowWaiting = $derived(waitingStep(workflowRuns, pendingPromptHead?.origin));
	const runStartedAt = $derived(getRunStartedAt());
	const runPromptCount = $derived(getRunPromptCount());

	// Out-of-tab attention: when a run parks on a prompt while this tab is hidden,
	// signal it (title badge + one browser notification if permission is already
	// granted) so a parked prompt does not read as a stuck/looping run. The in-tab
	// PromptAnchor covers the looking-at-the-tab case; this covers away/other-tab.
	$effect(() => {
		const head = pendingPromptHead;
		const key = head ? (head.promptId ?? head.question ?? 'pending') : null;
		setPromptAttention(key, {
			badge: t('attention.badge'),
			notifyTitle: t('attention.notify_title'),
			// A credential prompt's `question` is written by the AGENT, and this body
			// goes into an OS notification titled with product copy — outside the
			// page, outside the frame the dialog now puts around that text, and with
			// more authority than either. It is also delivered exactly when the tab
			// is hidden, i.e. when the user has the least context. The notification's
			// job is to get attention; the wording belongs in the dialog, where it is
			// labelled as the assistant's.
			notifyBody: head?.kind === 'secret'
				? t('attention.notify_body')
				: head?.question || t('attention.notify_body'),
		});
	});
	// Clear the signal on unmount (navigating away mid-prompt must not strand a badge).
	$effect(() => () => clearPromptAttention());

	// Pre-compute prompt-gate signals once so the textarea's per-keystroke
	// re-render doesn't re-walk the whole ternary chain.
	const tabsPromptActive = $derived(!!pendingTabsPrompt && !inBatchMode);
	const permissionPromptActive = $derived(!!pendingPermission && !inBatchMode);
	/** An engine confirmation is open that only its buttons answer: the send arrow has nothing to send. */
	const consentTakesNoText = $derived(pendingPermission?.consent !== undefined && !consentTakesText(pendingPermission.consent));
	// A delegated access that has ended: the banner says so, and nothing here may look
	// usable — not the input, not the attachment, not the microphone (button and shortcut; a
	// recording already running can still be stopped). Every write would be refused.
	const accessEnded = $derived(isAccessEnded());
	const inputGateDisabled = $derived(accessEnded || !!pendingSecret || tabsPromptActive || (!ready && !pendingPermission));
	const placeholderText = $derived(
		accessEnded ? t('chat.placeholder_access_ended')
		: pendingSecret ? t('chat.placeholder_secret')
		: tabsPromptActive ? t('chat.placeholder_tabs')
		: permissionPromptActive ? t('chat.placeholder_answer')
		: isStreaming ? t('chat.placeholder_streaming')
		// A chat opened with "Plan in a new chat" whose old chat held nothing typed here (it was
		// loaded from the server): an example of a selection, in place of the user's own words.
		: containedOrigin && !getContainedPrefill() ? t('contained.placeholder')
		: t('chat.placeholder'),
	);

	// Per-session artifact shelf. Populated from the shared artifacts store,
	// filtered to the current thread. Kick a load on mount and again when the
	// session changes so the shelf is ready without needing a prior visit to
	// /app/artifacts.
	const currentSessionId = $derived(getSessionId());
	const sessionArtifacts = $derived(getSessionArtifacts(currentSessionId));
	let artifactShelfExpanded = $state(false);
	// Load the artifact list on session change AND whenever a run ends — so an
	// artifact the agent just created or edited (its `version` bumps server-side
	// via artifact_save or edit_file) appears without needing a session switch.
	// One effect (not two) so a fresh mount loads once, not twice. Pairs with
	// ArtifactsView re-fetching an open preview when its version changes.
	$effect(() => {
		if (currentSessionId && !isStreaming) void loadArtifacts();
	});

	// Focus the textarea when the empty-state lands; clearing leftover text
	// belongs to the navigation path (afterNavigate below) — NOT to the
	// reactive effect, because messages.length transiently flips 0→1→0 every
	// time we push/remove a voice-transcribe placeholder, and clearing the
	// input there silently wipes a freshly-dictated transcript before tick().
	function focusInput() {
		if (messages.length === 0 && !isStreaming && textareaEl) {
			textareaEl.style.height = 'auto';
			void tick().then(() => textareaEl?.focus());
		}
	}
	$effect(() => { focusInput(); });
	// An answer that reached a closed question comes back here, into an empty field only (UX-064):
	// a text the user is writing is theirs, and the sentence above says the answer was not used.
	// An answer refused as carrying a key was not taken: what this view shows of it goes.
	// The refusal is pinned into view: a question card that comes back shrinks the message area, and
	// the sentence would otherwise sit below its fold, out of sight behind the card.
	$effect(() => registerKeyRefusalReset(() => { answeredPrompts = []; approvalInflight = null; pinToBottomFor(1500); }));
	// Another tab or device answered first: the line says what the engine recorded, not the click,
	// with a word that it was answered elsewhere.
	// Only for the question whose line is shown: a late reply to an earlier one changes nothing. A
	// recorded key without a state (an adjust) has no words here: the line is taken down, not
	// labelled with the key.
	$effect(() => registerRecordedAnswer((promptId, recorded) => {
		if (promptId !== answeredPromptId) return;
		const state = answeredState(answeredConsent, recorded);
		if (state === undefined) { answeredPrompts = []; approvalInflight = null; return; }
		answeredPrompts = answeredPrompts.map((ap) => ({ ...ap, answer: recorded, elsewhere: true, decided: state }));
		if (approvalInflight !== null) approvalInflight = state !== 'skipped' ? { ...approvalInflight, state, elsewhere: true } : null;
	}));
	$effect(() => registerComposerDraft((text) => {
		if (inputText.trim() !== '') return false;
		inputText = text;
		composerPrefilled = true;
		focusInput();
		return true;
	}));
	// Re-focus after SvelteKit navigation (goto('/app') resets focus). Also
	// the only path that clears leftover input — placeholder cycling must not.
	// Releases the persistent mic stream too, since changing route / chat
	// session is the user's "I'm done with voice for now" signal.
	afterNavigate(() => {
		// A chat opened with "Plan in a new chat" keeps its prefill until its first run, and one
		// opened with "Back to the shop chat" its sentence until a run is sent there.
		inputText = getContainedPrefill() ?? getWayBackPrefill() ?? '';
		composerPrefilled = inputText !== '';
		focusInput();
		stopSpeech();
		releaseMicNow();
	});

	// Slash commands handled client-side (navigate instead of sending to agent)
	const SLASH_ROUTES: Record<string, string> = {
		'/settings': '/app/settings',
		'/google auth': '/app/settings',
		'/google': '/app/settings',
		'/memory': '/app/intelligence',
		'/knowledge': '/app/intelligence',
		'/graph': '/app/intelligence?tab=graph',
		'/insights': '/app/intelligence?tab=graph&sub=insights',
		'/contacts': '/app/intelligence?tab=contacts',
		'/history': '/app/activity?tab=history',
		'/tasks': '/app/hub?section=tasks',
		'/activity': '/app/activity',
		'/reminder': '/app/hub?section=triggers',
		'/reminders': '/app/hub?section=triggers',
		'/workflows': '/app/hub',
		'/automation': '/app/hub',
		'/intelligence': '/app/intelligence',
		'/inbox': '/app/inbox',
		'/files': '/app/artifacts',
		'/artifacts': '/app/artifacts',
	};

	async function handleSend() {
		const task = inputText.trim();
		if (!task && pendingFiles.length === 0) return;

		// iOS TTS gesture-prime: handleSend is always a user-gesture entry
		// (Send button click or Enter on desktop). If the assistant's
		// reply triggers auto-speak, that fires from a microtask outside
		// any gesture and can't establish iOS' user-activation latch on
		// its own. Pre-priming the persistent video element here means the
		// later playSpeech reuses an already-activated element. Safe no-op
		// on non-iOS and when already primed.
		primeIosTts();

		// Handle slash commands as navigation
		const slashRoute = SLASH_ROUTES[task.toLowerCase()];
		if (slashRoute) {
			inputText = '';
			if (textareaEl) textareaEl.style.height = 'auto';
			void goto(slashRoute); /* a navigation; nothing to report if a later one supersedes it */
			return;
		}

		// Chat input guard: warn if text looks like an API key or secret. Before the answer
		// branch, so text typed into this box as the answer to an open question is checked too.
		if (looksLikeSecret(task)) {
			// In a mandate's chat no key is taken at all, not even by "store a secret": the helper
			// reads the same sentence the server's refusal shows (the text stays in the field).
			addToast(isMandateSession() ? t('chat.mandate_key_input_returned') : t('chat.secret_warning'), 'error', 6000);
			return;
		}

		// An engine confirmation is answered with its buttons only: typed text is no key, even when
		// it spells one ("send"). It stays in the field and the person is told how to answer. A plan
		// is the exception: what is written there is the change asked for — unless it spells one of
		// the plan's keys ("proceed"), which only its button may send.
		if (pendingPermission && task && pendingPermission.consent !== undefined
			&& (!consentTakesText(pendingPermission.consent) || consentAnswer(pendingPermission.consent, task) !== undefined)) {
			typedToConsent = pendingPermission.promptId ?? pendingPermission.question;
			return;
		}

		// If a prompt is active, treat chat input as answer
		if (pendingPermission && task) {
			inputText = '';
			if (textareaEl) textareaEl.style.height = 'auto';
			answerPrompt(task);
			return;
		}

		if (!ready) return;
		// An open changeset review holds the send. Ask before clearing, so the text stays.
		if (sendBlockedByReview()) return;
		const files = pendingFiles.length > 0 ? [...pendingFiles] : undefined;
		const fromEmpty = !composerPrefilled;
		inputText = '';
		pendingFiles = [];
		if (textareaEl) textareaEl.style.height = 'auto';
		// Re-arm + pin to bottom for the user's own dispatch BEFORE sending, so
		// the new bubble (whether it runs now or queues behind an active stream)
		// reliably pulls the view down — even if the user had scrolled up while
		// the assistant was streaming. The window outlives the async bubble +
		// stream growth; sendMessage awaits the full run, so pinning here (not
		// after) is what makes it robust.
		pinToBottomFor(1500);
		// Only text the user typed into an empty composer is marked (`composerSendOptions`).
		await sendMessage(task || t('chat.analyze_files'), undefined, files, composerSendOptions(task, fromEmpty));
	}

	function isAtBottom(): boolean {
		if (!messagesEl) return true;
		const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
		return distance < SCROLL_THRESHOLD_PX;
	}

	let _scrollFrame: number | null = null;
	// `userScrollLock` arms when the user scrolls upward; the streaming effect
	// must not pin to bottom while it's true. Released as soon as the user
	// scrolls back to the bottom — that's their signal to re-engage autoscroll.
	let userScrollLock = false;
	let _lastScrollTop = 0;
	function onMessagesScroll(): void {
		// Coalesce per frame so wheel/touch streams don't force a layout read on
		// every event during streaming — `isAtBottom` reads scrollHeight.
		if (_scrollFrame !== null) return;
		_scrollFrame = requestAnimationFrame(() => {
			_scrollFrame = null;
			if (!messagesEl) return;
			const top = messagesEl.scrollTop;
			const atBottom = isAtBottom();
			// Only a genuine USER scroll-up disengages autoscroll. A programmatic
			// pin scrolls DOWN (top increases), so it never trips this branch —
			// that's what stops the thread-open pin from self-disarming when it
			// momentarily reads a mid-paint scrollHeight as "not at bottom" (the
			// old unconditional `autoScroll = atBottom` flipped it off mid-pin and
			// stranded the view at the top). A real up-scroll still aborts the pin,
			// so the user is never trapped during the pin window.
			if (top < _lastScrollTop && !atBottom) {
				userScrollLock = true;
				autoScroll = false;
			} else if (atBottom) {
				userScrollLock = false;
				autoScroll = true;
			}
			_lastScrollTop = top;
		});
	}

	// Manual jump-to-newest, wired to the floating scroll-to-bottom button.
	function scrollToBottom(): void {
		autoScroll = true;
		userScrollLock = false;
		if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
	}

	// Track streaming token churn and tool-call activity so the effect
	// re-runs while the assistant is writing, not just when a turn ends.
	// Late arrivals (knowledge chips, follow-up chips after `done`) count too: see streamSignalOf.
	const streamSignal = $derived.by(() => streamSignalOf(messages));

	// Stick-to-bottom during streaming WITHOUT yanking a user who scrolled up.
	// The trap the old `autoScroll && isAtBottom()` gate fell into: this effect
	// runs AFTER Svelte grows the DOM, so reading isAtBottom() here sees the
	// post-growth height and can't distinguish "user is following the stream"
	// from "user scrolled up" — a big chunk reads as "not at bottom" and the pin
	// is skipped (then autoScroll latched false). Fix: snapshot the answer in an
	// $effect.pre (runs BEFORE the DOM update, on the pre-growth height), then
	// pin only if they were at the bottom just before this chunk landed.
	let _wasAtBottomPreRender = true;
	$effect.pre(() => {
		void streamSignal;
		_wasAtBottomPreRender = !userScrollLock && (!messagesEl || isAtBottom());
	});
	$effect(() => {
		void streamSignal;
		if (!_wasAtBottomPreRender || userScrollLock || !messagesEl) return;
		requestAnimationFrame(() => {
			if (!messagesEl || userScrollLock) return;
			messagesEl.scrollTop = messagesEl.scrollHeight;
		});
	});

	// Jump to the newest message when a thread is opened (history click, or
	// mount with a thread already resumed). The streamSignal effect above only
	// reacts to live token churn, and markdown/artifacts grow scrollHeight
	// asynchronously after the messages array is assigned — plus resumeThread()
	// swaps local-cache messages for server data a few hundred ms later. So
	// re-pin to the bottom every frame for a short window instead of once.
	let lastOpenedThread: string | undefined;
	let pinFrame: number | null = null;
	let pinUntil = 0;

	function pinToBottomStep(): void {
		pinFrame = null;
		if (!messagesEl || !autoScroll || performance.now() > pinUntil) return;
		messagesEl.scrollTop = messagesEl.scrollHeight;
		pinFrame = requestAnimationFrame(pinToBottomStep);
	}

	// Re-arm autoscroll and keep the view pinned to the bottom for a short
	// window — long enough for async-growing content (a new bubble, markdown,
	// artifacts) to settle. Used on thread-open AND on the user's own send/
	// queue: a turn the user just dispatched should always pull the view down,
	// even if they had scrolled up mid-stream (the queued-message edge case
	// where the stick-to-bottom used to break — 2026-06-04).
	function pinToBottomFor(ms: number): void {
		autoScroll = true;
		userScrollLock = false;
		// We intend to be at the bottom — align the streaming-pin snapshot so it
		// doesn't carry a stale "was scrolled up" from the previous thread.
		_wasAtBottomPreRender = true;
		pinUntil = performance.now() + ms;
		if (pinFrame === null) pinFrame = requestAnimationFrame(pinToBottomStep);
	}

	// The review card opens below the message list once a run ends, and the list gives up that
	// height: the end of the answer would slide under the card. Whenever the card appears or
	// changes height (it is opened or folded), a reader who was following the end stays there.
	let changesetEl = $state<HTMLElement | null>(null);
	$effect(() => {
		const panel = changesetEl;
		const list = messagesEl;
		if (!panel || !list) return;
		return keepEndInView(list, panel, () => !userScrollLock && autoScroll);
	});

	$effect(() => {
		const tid = currentSessionId;
		if (!tid || tid === lastOpenedThread) return;
		lastOpenedThread = tid;
		// A freshly opened thread re-engages auto-scroll even if the user had
		// scrolled up in the previously viewed thread.
		pinToBottomFor(1200);
		// Cancel the pin loop when the component unmounts or another thread is
		// opened mid-pin, so a stale loop can't touch a torn-down node or
		// extend the pin window onto the next thread.
		return () => {
			if (pinFrame !== null) {
				cancelAnimationFrame(pinFrame);
				pinFrame = null;
			}
		};
	});

	function handleKeydown(e: KeyboardEvent) {
		// Desktop: Enter sends, Shift+Enter = newline
		// Mobile: Enter = newline (no hardware keyboard), use Send button
		const isMobile = window.innerWidth < 768;
		if (e.key === 'Enter' && !e.shiftKey && !isMobile) {
			e.preventDefault();
			void handleSend(); /* never rejects; a turn that cannot start is marked failed and reported */
		}
		if (e.key === 'Escape' && isStreaming) {
			void abortRun(); /* never rejects; a stop that does not arrive is reported */
		}
	}

	// EXPAND ALL was removed: the button targeted elements with class
	// `tool-call-details`, but the new interleaved-block rendering doesn't
	// emit that class anywhere — the toggle never had anything to expand.

	// The footer usage line is split into two pure helpers in `chat-usage.ts`:
	// `formatTurnTokens` (the per-turn SUM, with a `Σ` prefix + tooltip so it
	// no longer reads as a single over-window prompt) and `formatUsageMetaParts`
	// (the $ / cache / model tail as an array, so the footer can set off every
	// segment with one consistent `·` separator). `footerStatParts` joins the two
	// and keeps only segments with a known value, separators included. The real
	// current window fill is shown separately as the co-located occupancy chip.
	// `includeCost` gates only the dollar figures (demo tenants pass false). See
	// chat-usage.ts for rationale.

	// Diagnostics panel helpers (opt-in via Advanced metrics setting).
	function fmtMs(ms: number): string {
		return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
	}
	function tokPerSec(u: UsageInfo): number | null {
		if (!u.durationMs || u.durationMs <= 0 || !u.tokensOut) return null;
		return Math.round(u.tokensOut / (u.durationMs / 1000));
	}
	/** Base input tokens = full input minus both cache buckets. */
	function baseInput(u: UsageInfo): number {
		return Math.max(0, u.tokensIn - u.cacheRead - u.cacheWrite);
	}

	function autoResize(e: Event) {
		const el = e.target as HTMLTextAreaElement;
		el.style.height = 'auto';
		let maxH = 150;
		if (window.innerWidth < 768) {
			// Account for virtual keyboard: use visualViewport height if available
			const vh = window.visualViewport?.height ?? window.innerHeight;
			maxH = Math.min(200, Math.floor(vh * 0.3));
		}
		el.style.height = Math.min(el.scrollHeight, maxH) + 'px';
		el.style.overflowY = el.scrollHeight > maxH ? 'auto' : 'hidden';
	}
</script>

<!--
	One delegation batch, rendered where it happened in the transcript.

	Indented behind a coloured rail because that is the whole point: work a
	sub-agent did must not read as the main agent's. Each child gets its name,
	its role and the concrete model it runs on, and — indented once more — its
	OWN tool calls. Those calls used to land in the main agent's tool list, which
	made the transcript not merely thin but wrong.
-->
{#snippet subAgentPanel(msg: ChatMessage, spawnId: string)}
	{@const batch = msg.spawns?.[spawnId]}
	{#if batch}
		{@const totals = batchTotals(msg, spawnId)}
		{@const children = totals.children}
		{@const running = totals.running}
		<!-- Once every child has stopped, the batch's own elapsed is the longest
		     child's. The 5s heartbeat stops at its last tick, so a wall-clock
		     figure here would read "12s" right next to a child row saying "17s". -->
		{@const elapsed = totals.settledElapsedS
			?? Math.max(batch.elapsedS, Math.floor((Date.now() - batch.startedAt) / 1000))}
		<div
			class="ml-3 mt-1 mb-1 border-l-2 border-accent/40 pl-3 py-1 text-[11px] font-mono text-text-subtle/80"
			role="group"
			aria-label={t('spawn.region_label')}
		>
			<!-- Wraps rather than clips: at 390px this row ran out of width and the
			     trailing items — the cost among them — silently fell off the end. -->
			<div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-text-subtle">
				<!-- Deliberately NOT repeating "Delegiert" — the tool row directly
				     above already says it. This names what the panel adds. -->
				<span class="uppercase tracking-widest text-[10px] text-accent-text">{t('spawn.subagents')}</span>
				<span>{elapsed}s</span>
				{#if running.length > 0}
					<span class="inline-block h-1.5 w-1.5 rounded-full bg-warning animate-pulse" aria-hidden="true"></span>
					<span>{running.length} {t('spawn.active')}</span>
				{:else if totals.refused.length > 0}
					<!-- A refused child ended its turn but did none of its work, so it is not
					     counted as done: "0 of 9 done, 9 refused", never "done 9/9". -->
					<span data-testid="spawn-refused-sum">{tf('spawn.done_with_refused', {
						done: String(children.length - totals.refused.length),
						total: String(children.length),
						refused: String(totals.refused.length),
					})}</span>
				{:else}
					<span>{t('spawn.done')}</span>
				{/if}
				{#if running.length > 0 || totals.refused.length === 0}
					<span class="text-text-subtle/50">{children.length - running.length}/{children.length}</span>
				{/if}
				<!-- Spend when it is known, otherwise the engine's CEILING while the
				     batch is still running — `≤`, never `~`, because that figure is
				     maxIterations × a full output fill and the real bill is usually a
				     fraction of it. `batchTotals` decides which of the two exists;
				     asking `> 0` here is a rendering question, not a second guard. -->
				{#if totals.costUsd > 0}
					<span class="text-text-subtle/50" aria-hidden="true">·</span>
					<span class="text-text-subtle/70">{formatCost(totals.costUsd)}</span>
				{:else if totals.estimateMaxUsd !== null}
					<span class="text-text-subtle/50" aria-hidden="true">·</span>
					<span class="text-text-subtle/70" title={t('spawn.est_max_hint')}
						>≤ {formatCost(totals.estimateMaxUsd)}</span><span class="sr-only">{t('spawn.est_max_hint')}</span>
				{/if}
				{#if elapsed >= 120 && running.length > 0}
					<span class="text-warning">{t('spawn.slow')}</span>
				{/if}
			</div>

			{#each children as child (child.id)}
				{@const isRunning = child.status === 'running'}
				<!-- `foldToolRows`: consecutive same-action calls collapse into one row
				     with merged subjects. A SECOND implementation of the transcript's
				     inline fold, not a shared one — `groupedToolCalls` above keeps its
				     own loop (it interleaves `plan_task` / `artifact_save` and emits a
				     richer row); the two share `joinsToolRow` and `worstStatus`.
				     Before the fold, a child that read forty files rendered forty rows
				     here, where the identical forty fold into one in the parent's
				     list. -->
				{@const childRows = foldToolRows(child.toolCalls, toolCallLabel)}
				<div class="mt-1">
					<div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
						{#if isRunning}
							<span class="inline-block h-1.5 w-1.5 rounded-full bg-warning animate-pulse shrink-0" aria-hidden="true"></span>
						{:else if child.status === 'refused'}
							<span class="shrink-0 text-warning" aria-hidden="true">✗</span>
						{:else}
							<span
								class="shrink-0 {child.status === 'error' ? 'text-danger' : 'text-success'}"
								aria-label={child.status === 'error' ? t('spawn.status_fail') : t('spawn.status_ok')}
							>{child.status === 'error' ? '✗' : '✓'}</span>
						{/if}
						<span class="text-text truncate min-w-0">{child.name}</span>
						{#if child.status === 'refused'}
							<span class="text-warning shrink-0" data-testid="spawn-child-refused">{t('spawn.status_refused')}</span>
						{/if}
						<!-- The model usually names its child after the role it picked, so
						     showing both gives "researcher · researcher". Only add the role
						     when it says something the name does not. -->
						{#if child.role && child.role !== child.name}
							<span class="text-text-subtle/50" aria-hidden="true">·</span>
							<span class="text-text-subtle/70">{child.role}</span>
						{/if}
						{#if child.model}
							<span class="text-text-subtle/50" aria-hidden="true">·</span>
							<span class="text-text-subtle/60 truncate min-w-0 max-w-[12rem]" title={child.model}>{child.model}</span>
						{/if}
						{#if child.tier}
							<span class="text-text-subtle/50" aria-hidden="true">·</span>
							<span class="uppercase tracking-wide text-[9px] {child.downgraded ? 'text-warning/80' : 'text-text-subtle/50'}">{tierName(child.tier) ?? child.tier}</span>
						{/if}
						{#if child.downgraded}
							<span class="text-warning/80">{t('spawn.downgraded_note')}</span>
						{/if}
						<!-- Kept together and unshrinkable: elapsed and cost are the two
						     numbers the row exists for, so the model id yields space first. -->
						{#if child.elapsedS !== undefined || child.costUsd !== undefined}
							<span class="ml-auto shrink-0 flex items-center gap-2">
								{#if child.elapsedS !== undefined}
									<span class="text-text-subtle/50">{child.elapsedS}s</span>
								{/if}
								{#if child.costUsd !== undefined}
									<span class="text-text-subtle/60">{formatCost(child.costUsd)}</span>
								{/if}
							</span>
						{/if}
					</div>

					<!-- The child's own work. Only tool names reach the client today —
					     `makeChildStream` forwards tool_call/tool_result and swallows the
					     child's text and thinking, so this is deliberately a list of
					     actions, not a transcript. -->
					{#if childRows.length > 0}
						<ul class="ml-3 mt-0.5 border-l border-border pl-2 space-y-0.5">
							{#each childRows as row, rowIdx (rowIdx)}
								<li class="flex items-center gap-1.5 text-text-subtle/70">
									<span
										class="shrink-0 {row.status === 'error' ? 'text-danger' : row.status === 'running' ? 'text-warning' : 'text-text-subtle/40'}"
										aria-hidden="true"
									>{row.status === 'running' ? '…' : row.status === 'error' ? '✗' : '·'}</span>
									<span class="truncate">{row.action}{row.subjects.length > 0 ? ': ' + row.subjects.join(', ') : ''}</span>
									<!-- A call that came back without success, as the transcript's row says it: a failed form
									     says it already, so the words are for a screen reader only; a noun or a raw name
									     says nothing either way, so its row shows them, after the panel's separator: without
									     it "shop unsuccessful" read as a name, "npm test unsuccessful" as an argument. -->
									{#if row.status === 'done' && row.outcome === 'unsuccessful'}
										{#if row.failedWord}
											<span class="sr-only">{t('chat.tool.unsuccessful')}</span>
										{:else}
											<span class="shrink-0 text-text-subtle/50" aria-hidden="true">·</span>
											<span class="shrink-0" data-testid="spawn-row-unsuccessful">{t('chat.tool.unsuccessful')}</span>
										{/if}
									{/if}
								</li>
							{/each}
						</ul>
					{:else if isRunning}
						<div class="ml-3 mt-0.5 pl-2 text-text-subtle/50">{t('spawn.waiting')}…</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
{/snippet}

<!-- Who asked. A workflow step's tool calls never enter the transcript, so a
     confirmation it raises has no visible cause on screen — the user is shown
     "Allow / Deny" for a command nothing they can see requested. This line is
     that cause. Rendered only when the engine supplied an origin: a prompt from
     the main agent has its cause in the message directly above, and a redundant
     "asked by" line there would be noise. -->
{#snippet promptOrigin(origin: PromptOrigin | undefined, lang: Locale)}
	{#if origin && (origin.workflowName || origin.stepId || origin.subagent)}
		<!-- Workflow and step are SEPARATE elements with a real separator element
		     between them, not one joined string. Both names come from a manifest
		     a model may have written; a joined string lets a name containing the
		     separator forge a second field on the very line that exists to say who
		     asked. Structure it cannot reach beats punctuation it can imitate.
		     `toPromptOrigin` bounds the length and strips control/bidi chars. -->
		<div class="text-[11px] text-text-subtle">
			{#if origin.subagent}
				<!-- The sub-agent row comes FIRST: in a step that spawned, the child
				     is the immediate asker and the step is the context around it.

				     Keyed on `origin.subagent`, a flag the ENGINE sets — never on the
				     name. The first version keyed it on the name, and a name of one
				     zero-width space passed the engine's validation then (an older
				     engine still lets it through) and cleans away
				     to nothing here, so the parent could delete the line warning
				     about it simply by choosing what to call its child.

				     The frame also takes NO interpolation, unlike the workflow row
				     below. A sub-agent's name is chosen by the parent model — the
				     one an injected instruction is steering when this line matters —
				     so a parent free to name its child names it "Main assistant".
				     Claim and name in separate strings means the claim stays true
				     whatever the name says, and renders with no name at all. -->
				<div class="flex items-start gap-1.5">
					<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0 mt-px" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
						<path stroke-linecap="round" stroke-linejoin="round" d="M12 4a4 4 0 100 8 4 4 0 000-8zM4 20a8 8 0 0116 0" />
					</svg>
					<span class="min-w-0 [overflow-wrap:anywhere]">
						<span>{tIn(lang, 'chat.prompt_origin_subagent')}</span>
						{#if origin.subagentName}<span class="mx-1" aria-hidden="true">·</span><span>{origin.subagentName}</span>{/if}
					</span>
				</div>
				{#if origin.subagentTask}
					<p class="mt-0.5 ml-5 text-text-subtle/80 [overflow-wrap:anywhere]">{origin.subagentTask}</p>
				{/if}
			{/if}
			{#if origin.workflowName || origin.stepId}
				<div class="flex items-start gap-1.5" class:mt-0.5={origin.subagent}>
					<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0 mt-px" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
						<path stroke-linecap="round" stroke-linejoin="round" d="M4 6h6a2 2 0 012 2v8a2 2 0 002 2h4m0 0l-3-3m3 3l-3 3M4 6V4m0 2v2" />
					</svg>
					<span class="min-w-0 [overflow-wrap:anywhere]">
						{#if origin.workflowName}<span>{tfIn(lang, 'chat.prompt_origin_workflow', { name: origin.workflowName })}</span>{/if}
						{#if origin.workflowName && origin.stepId}<span class="mx-1" aria-hidden="true">·</span>{/if}
						{#if origin.stepId}<span>{tfIn(lang, 'chat.prompt_origin_step', { id: origin.stepId })}</span>{/if}
					</span>
				</div>
				{#if origin.stepTask}
					<!-- The readable half. It was hover-only `title` first, which is
					     invisible on touch — where most of these prompts are answered. -->
					<!-- Behind a click, in full when opened: the question stands below it, and the task can
					     be long (U-803). -->
					<details class="mt-0.5 ml-5 text-text-subtle/80" data-step-task>
						<summary class="cursor-pointer list-none underline decoration-dotted underline-offset-2 [&::-webkit-details-marker]:hidden">{tIn(lang, 'chat.prompt_step_task')}</summary>
						<p class="mt-0.5 whitespace-pre-wrap [overflow-wrap:anywhere]" data-step-task-text>{origin.stepTask}</p>
					</details>
				{/if}
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet planNewChatButton()}
	<button
		type="button"
		class="inline-flex items-center rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2.5 py-1 text-[13px] md:text-xs text-accent-text hover:bg-accent/20"
		onclick={openPlanInNewChat}
		data-plan-new-chat
	>{t('contained.plan_new_chat')}</button>
{/snippet}

{#snippet micButton()}
	<!-- Tap-to-toggle on every device. Hold-to-record was racy on touch
	     (async getUserMedia vs pointerup, plus the synthesised click that
	     fires after pointerup re-entered startRecording). One canonical
	     handler, one source of truth, no double-fire.
	     While recording: the button itself becomes the recording indicator
	     (red pulse + timer badge). Tap stops + transcribes. The chat input
	     stays visible and functional underneath — no parallel UI mode. -->
	<button
		onclick={() => {
			// Prime the iOS TTS element on this gesture too: the voice →
			// auto-send → assistant → auto-speak chain bypasses handleSend
			// entirely (sendMessage is called directly), so without this the
			// auto-speak of the assistant reply would land outside any
			// gesture and iOS rejects the silent.wav play(). Safe no-op on
			// non-iOS and when already primed.
			primeIosTts();
			if (recording) { stopRecording(); } else { void startRecording(); }
		}}
		disabled={!ready || isStartingRecording || (accessEnded && !recording)}
		class="relative shrink-0 h-11 w-11 flex items-center justify-center rounded-full transition-all select-none disabled:opacity-30 {recording ? 'bg-danger text-white shadow-[0_0_0_4px_color-mix(in_srgb,var(--color-danger)_20%,transparent)] mic-recording-pulse' : 'text-text-subtle hover:text-text active:bg-accent/20 active:text-accent'}"
		aria-label={recording ? t('chat.voice_stop') : t('chat.voice_input')}
		title={recording ? t('chat.voice_stop') : t('chat.voice_input')}
	>
		<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
			<path stroke-linecap="round" stroke-linejoin="round" d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" />
		</svg>
		{#if recording}
			<span class="absolute -top-1 -right-1 min-w-[20px] h-[18px] rounded-full bg-bg border border-danger px-1 text-[10px] font-mono tabular-nums text-danger flex items-center justify-center leading-none">
				{recordingSeconds}s
			</span>
		{/if}
	</button>
{/snippet}

{#snippet noteRow(note: { code: string; detail?: string; approval?: { id: string; outcome: string }; budget?: BudgetNoteRef })}
	<!-- B-full failure note (display-only, survives reload). Localized
	     from the engine's structured code; the raw provider detail is
	     a small monospace line so the user can debug without it
	     dominating the transcript. This row never enters the model's
	     API context (filtered at resume hydration). -->
	{@const approvalLines = approvalNoteLines(note.code, note.approval, getApprovalsViewer())}
	{@const noteKey = approvalLines?.bodyKey ?? `chat.note.${note.code}`}
	<!-- A message the content check did not send: its note carries the engine's sentence,
	     the words the chat showed live, so that sentence is the body, not a debug line. -->
	{@const refusedSentence = note.code === 'content_refused' && note.detail ? note.detail : undefined}
	{@const noteBody = refusedSentence ?? (t(noteKey) === noteKey ? t('chat.note.generic') : t(noteKey))}
	<!-- A message the spending cap blocked: why, when it opens again, and who can change it. -->
	{@const budgetLines = note.code === 'run_blocked' && note.budget ? budgetNoteLines(note.budget, getBudgetAudience(), isInstanceSelfHosted(), new Date(), getLocale()) : undefined}
	{@const titleKey = `chat.note.${note.code}.title`}
	{@const noteTitle = t(titleKey) === titleKey ? t('chat.note.title') : t(titleKey)}
	{@const isInfoNote = note.code === 'context_compacted' || note.code === 'contained_tier_floor' || note.code === 'run_interrupted' || note.code === 'tool_loop_break' || note.code === 'continuation_loop' || note.code === 'thinking_loop' || note.code === 'tool_call_imitation' || note.code === 'turn_limit' || note.code === 'cost_budget' || note.code === 'input_required' || note.code === 'approval_sent' || note.code === 'hold_exhausted' || note.code === 'content_refused' || note.code === 'run_blocked'}
	<div class="flex items-start gap-2 text-[13px] md:text-[12px] border-l-2 {isInfoNote ? 'border-border' : 'border-danger/40'} pl-3 py-1 my-1" role="status">
		{#if isInfoNote}
			<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 md:h-3.5 md:w-3.5 shrink-0 text-text-subtle mt-px" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" /></svg>
		{:else}
			<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 md:h-3.5 md:w-3.5 shrink-0 text-danger/70 mt-px" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" /></svg>
		{/if}
		<div class="min-w-0">
			<div class="text-text-muted">{noteTitle}</div>
			<div class="text-text-subtle">{noteBody}</div>
			{#if budgetLines}
				<div class="text-text-subtle" data-budget-reason>{tf(budgetLines.reasonKey, budgetLines.reasonVars)}</div>
				{#if budgetLines.nextKey}
					<!-- Only the place the step leads to is a link; the rest of the step is plain text. -->
					{@const stepParts = budgetLines.href && budgetLines.linkKey ? splitAtLink(t(budgetLines.nextKey)) : null}
					<div class="text-text-subtle" data-budget-next>{#if stepParts && budgetLines.linkKey}{stepParts.before}<a href={budgetLines.href} class="text-accent hover:underline">{t(budgetLines.linkKey)}</a>{stepParts.after}{:else}{t(budgetLines.nextKey)}{/if}</div>
				{/if}
			{/if}
			{#if (note.code === 'thinking_loop' || note.code === 'tool_call_imitation') && canChooseModel()}
				<div class="text-text-subtle" data-model-choice>{t('chat.note.thinking_loop.model')}</div>
			{/if}
			{#if approvalLines?.nextKey}
				<div class="text-text-subtle" data-approval-next>{t(approvalLines.nextKey)}</div>
			{/if}
			{#if approvalLines?.href}
				<a href={approvalLines.href} class="inline-flex min-h-6 items-center py-1 text-accent hover:underline" data-approval-entry>{t('chat.note.approval_view_entry')}</a>
			{/if}
			{#if approvalLines?.rewriteId}
				{@const rewriteId = approvalLines.rewriteId}
				<div>
					<button type="button" class="mt-1 inline-flex min-h-6 items-center rounded-[var(--radius-sm)] border border-border px-3 py-1 text-xs text-text-muted hover:text-text" onclick={() => rewriteApprovalInChat(rewriteId)} data-approval-rewrite>{t('chat.note.approval_rewrite')}</button>
				</div>
			{/if}
			<!-- A hold_exhausted note's code carries the whole sentence; its detail is the engine's English copy of it. -->
			{#if note.detail && note.code !== 'hold_exhausted' && refusedSentence === undefined && budgetLines}
				<!-- A capped message's note says it in the reader's words; the engine's sentence
				     names the amounts again and waits behind Details. -->
				<details class="mt-1" data-budget-details>
					<summary class="cursor-pointer text-[11px] text-text-subtle/80">{t('chat.note.budget.details')}</summary>
					<div class="mt-1 font-mono text-[11px] text-text-subtle/60 break-words">{note.detail}</div>
				</details>
			{:else if note.detail && note.code !== 'hold_exhausted' && refusedSentence === undefined}
				<!-- A blocked run's reason is the engine's sentence, in the instance's language. -->
				<div class="mt-1 font-mono text-[11px] text-text-subtle/60 break-words">{note.detail}</div>
			{/if}
		</div>
	</div>
{/snippet}

{#snippet messageActions(msgKey: string, msgContent: string, hasArtifact: boolean, usage: UsageInfo | undefined, isStreamingMsg: boolean, isLast: boolean)}
	<!-- Only the segments with a known value: a turn without counted tokens shows no `Σ 0 tokens`
	     and no `-` for its cost, and with nothing known there is no stats line. -->
	{@const statParts = usage ? footerStatParts(usage, !getDemoMode()) : []}
	{@const chipSep = footerChipSeparator(statParts)}
	<!-- Inline footer: usage stats on the left, action icons (speak +
	     copy) on the right. Right-alignment of the tappable buttons puts
	     them in the thumb sweep zone for right-handed mobile users — the
	     stats column is read-only, the icons are the actual touch targets.
	     The usage line is gated on THIS message being the actively-streaming
	     one (`isStreamingMsg`), NOT the global `isStreaming` — else a new turn
	     streaming below wrongly blanks the stats of every completed message
	     above it (they only reappeared once the turn finished). A completed
	     message's usage is final, so it stays visible while a later reply
	     streams; only the in-progress reply hides its (still-partial) stats.
	     The token count is a per-turn SUM over all tool-loop steps (can exceed
	     the window); the co-located occupancy chip beside it shows the REAL
	     current window fill, so the two numbers read as distinct — not one
	     broken over-window figure. The chip only rides the LAST message because
	     `ctxBudget` is a single live session value, not a per-message stat. -->
	<div class="flex items-center gap-2 mt-2">
		{#if !isStreamingMsg && (statParts.length > 0 || (isLast && ctxBudget))}
			<!-- One coherent stats line — Σ tokens · $ · cache · model · context
			     meter — every segment set off by the SAME `·` separator at the
			     same gap. Horizontally swipeable on mobile when a long model id
			     overflows (scroll-fades the clipped edge) instead of truncating;
			     the action icons stay pinned right, outside this scroll box. -->
			<div class="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto scrollbar-none whitespace-nowrap text-[11px] font-mono text-text-subtle" use:scrollFade>
			{#if isLast && ctxBudget}
			{@const pct = Math.min(ctxBudget.usagePercent, 100)}
			<!-- Color intensity rides the cost-aware `budgetPercent` (how close the
			     thread is to a compaction, cost-wise) when the engine sends it;
			     falls back to the window-fill `pct` when it's absent (older /
			     non-lazy engines) so the chip looks EXACTLY as before (#78b). The
			     DISPLAYED number stays `pct` (honest window-fill) either way — no
			     second number, per the owner's call that a raw cost-% contradicts the
			     window meter on large-window models.
			     It leads the line rather than trailing it (2026-09-06): the line
			     scrolls horizontally on mobile, and the one segment a user checks
			     mid-thread — how full the context is — was the one that scrolled
			     out of view first. The Σ figure it used to sit beside is a per-turn
			     SUM and can exceed the window; keeping the two adjacent is what
			     stops them reading as one broken number, and they stay adjacent
			     with the order reversed. -->
			{@const colorPct = ctxBudget.budgetPercent !== undefined ? Math.min(ctxBudget.budgetPercent, 100) : pct}
			{@const barColor = colorPct >= 75 ? 'bg-danger' : colorPct >= 60 ? 'bg-warning' : 'bg-accent'}
			{@const txtColor = colorPct >= 75 ? 'text-danger' : colorPct >= 60 ? 'text-warning' : 'text-text-subtle'}
			<span
				class="inline-flex items-center gap-1 shrink-0"
				title="{t('chat.ctx_occupancy_tooltip')} · {ctxBudget.totalTokens.toLocaleString()} / {ctxBudget.maxTokens.toLocaleString()}"
			>
				<span class="hidden sm:inline text-[10px] text-text-subtle/60">{t('chat.ctx_occupancy_label')}</span>
				<span class="w-10 h-1 rounded-full bg-border overflow-hidden">
					<span class="block {barColor} h-full rounded-full transition-all duration-500" style="width: {pct}%"></span>
				</span>
				<span class="text-[10px] {txtColor}">{pct}%</span>
			</span>
			{#if chipSep !== 'none'}<span class="shrink-0 text-text-subtle/40{chipSep === 'wide' ? ' hidden sm:inline' : ''}" aria-hidden="true">·</span>{/if}
			{/if}
				{#each statParts.filter((p) => p.tokens) as part (part.text)}<span
						class="shrink-0 cursor-help underline decoration-dotted decoration-text-subtle/40 underline-offset-2"
						title={t('chat.footer_tokens_tooltip')}
					>{part.text}</span><span class="sr-only">{t('chat.footer_tokens_tooltip')}</span>{/each}
				{#each statParts.filter((p) => !p.tokens) as part}
					<span class={part.ownLineWhenNarrow ? 'hidden sm:contents' : 'contents'}>{#if part.sep !== 'none'}<span class="shrink-0 text-text-subtle/40{part.sep === 'wide' ? ' hidden sm:inline' : ''}" aria-hidden="true">·</span>{/if}{#if part.title}<span
							class="shrink-0 cursor-help underline decoration-dotted decoration-text-subtle/40 underline-offset-2"
							title={part.title}
						>{part.text}</span><span class="sr-only">{part.title}</span>{:else}<span class="shrink-0">{part.text}</span>{/if}</span>
				{/each}
			</div>
		{/if}
		<div class="ml-auto flex items-center gap-1">
			{@render speakButton(msgKey, msgContent)}
			{#if !hasArtifact}
				<button
					onclick={() => { void copyWithToast(msgContent); }}
					class="text-text-subtle hover:text-text transition-colors p-1 rounded-[var(--radius-sm)] hover:bg-bg-muted"
					title={t('common.copy')}
					aria-label={t('common.copy')}
				>
					<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9.75a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" /></svg>
				</button>
			{/if}
		</div>
	</div>
	<!-- A part too important to be swiped out of view (the run's API calls, ux U-096) gets its own
	     line under the stats on a narrow screen; from `sm` it sits in the row above. -->
	{#if !isStreamingMsg}
		{#each statParts.filter((p) => p.ownLineWhenNarrow) as part}
			<div class="sm:hidden mt-0.5 text-[11px] font-mono text-text-subtle">{#if part.title}<span
					class="cursor-help underline decoration-dotted decoration-text-subtle/40 underline-offset-2"
					title={part.title}
				>{part.text}</span><span class="sr-only">{part.title}</span>{:else}{part.text}{/if}</div>
		{/each}
	{/if}
	<!-- Diagnostics panel: opt-in (Advanced metrics setting), never on demo
	     tenants. Token breakdown + finish reason + iterations are live-only;
	     duration / tok-s / run-id persist via usage_json and survive a reload. -->
	{#if usage && !isStreamingMsg && isDiagnosticsEnabled() && !getDemoMode()}
		{@const tps = tokPerSec(usage)}
		<details class="mt-1 text-[11px] text-text-subtle/80">
			<summary class="cursor-pointer text-text-subtle/60 hover:text-text-muted font-mono uppercase tracking-widest text-[10px]">{t('diagnostics.details')}</summary>
			<dl class="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono">
				<dt class="text-text-subtle/60">{t('diagnostics.tokens_in')}</dt><dd>{baseInput(usage).toLocaleString()}</dd>
				<dt class="text-text-subtle/60">{t('diagnostics.tokens_out')}</dt><dd>{usage.tokensOut.toLocaleString()}</dd>
				{#if usage.cacheRead > 0}<dt class="text-text-subtle/60">{t('diagnostics.cache_read')}</dt><dd>{usage.cacheRead.toLocaleString()}</dd>{/if}
				{#if usage.cacheWrite > 0}<dt class="text-text-subtle/60">{t('diagnostics.cache_write')}</dt><dd>{usage.cacheWrite.toLocaleString()}</dd>{/if}
				{#if usage.stopReason}<dt class="text-text-subtle/60">{t('diagnostics.stop_reason')}</dt><dd>{usage.stopReason}</dd>{/if}
				{#if usage.iterations !== undefined}<dt class="text-text-subtle/60">{t('diagnostics.iterations')}</dt><dd>{usage.iterations}</dd>{/if}
				{#if usage.ttfbMs !== undefined}<dt class="text-text-subtle/60">{t('diagnostics.ttfb')}</dt><dd>{fmtMs(usage.ttfbMs)}</dd>{/if}
				{#if usage.durationMs !== undefined}<dt class="text-text-subtle/60">{t('diagnostics.duration')}</dt><dd>{fmtMs(usage.durationMs)}</dd>{/if}
				{#if tps !== null}<dt class="text-text-subtle/60">{t('diagnostics.throughput')}</dt><dd>{tps} tok/s</dd>{/if}
				{#if usage.runId}
					<dt class="text-text-subtle/60">{t('diagnostics.run_id')}</dt>
					<dd><button class="hover:text-text transition-colors underline decoration-dotted" title={t('common.copy')} onclick={() => { void copyWithToast(usage.runId ?? ''); }}>{usage.runId.slice(0, 8)}…</button></dd>
				{/if}
			</dl>
		</details>
	{/if}
{/snippet}

{#snippet speakButton(msgKey: string, msgContent: string)}
	{#if ttsAvailable && !isStreaming}
		{@const speakState = getSpeakState()}
		{@const active = isSpeakActive(msgKey) && speakState !== 'idle'}
		<button
			onclick={() => {
				if (active) { stopSpeech(); return; }
				maybeShowPrivacyHint(t('chat.tts_privacy_hint'));
				void playSpeech(msgContent, msgKey).then((err) => {
					if (err) addToast(formatSpeakError(err), 'error');
				});
			}}
			class="text-text-subtle hover:text-text transition-all p-1 rounded-[var(--radius-sm)] hover:bg-bg-muted"
			title={active ? (speakState === 'playing' ? t('chat.stop_speaking') : t('chat.speak_synthesizing')) : t('chat.speak')}
			aria-label={active ? t('chat.stop_speaking') : t('chat.speak')}
		>
			{#if active && speakState === 'synthesizing'}
				<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
			{:else if active && speakState === 'playing'}
				<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><rect x="6" y="6" width="12" height="12" rx="1" stroke-linejoin="round" /></svg>
			{:else}
				<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M19.114 5.636a9 9 0 010 12.728M16.463 8.288a5.25 5.25 0 010 7.424M6.75 8.25l4.72-4.72a.75.75 0 011.28.53v15.88a.75.75 0 01-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.01 9.01 0 012.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75z" /></svg>
			{/if}
		</button>
	{/if}
{/snippet}

<!-- `data-owns-scroll`: tells AppShell's page slot that this page scrolls
	itself (the transcript below is the one scroller) and the slot must stop
	being a scroll container (see [data-app-shell-slot]:has(…) in app.css).
	Without it the slot's own `overflow-y-auto` is a scrollable ancestor of the
	composer, and on iOS a touch drag on the composer (or WebKit's
	keyboard-avoidance when its textarea focuses) scrolls the slot: the composer
	block rides up and dead whitespace opens above the status bar, which sits
	outside the slot and stays put — the exact asymmetry reported from the
	iPhone PWA. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div data-owns-scroll class="relative flex h-full flex-col" ondragover={handleDragOver}>
	{#if isDragging}
		<!-- Drag-n-drop overlay. Covers the whole chat so a file dropped
		     anywhere lands in the composer (same path as the paperclip + paste).
		     The overlay element owns dragleave/drop so child elements don't
		     cause flicker. -->
		<div
			class="absolute inset-0 z-30 flex items-center justify-center bg-bg/80 backdrop-blur-sm"
			ondragover={handleDragOver}
			ondragleave={() => (isDragging = false)}
			ondrop={handleDrop}
			role="presentation"
		>
			<div class="pointer-events-none flex flex-col items-center gap-2 rounded-[var(--radius-md)] border-2 border-dashed border-accent px-8 py-6 text-accent">
				<svg xmlns="http://www.w3.org/2000/svg" class="h-8 w-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
					<path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
				</svg>
				<span class="text-sm font-medium">{t('chat.drop_files')}</span>
			</div>
		</div>
	{/if}
	<!-- Messages — wrapped in a relative flex column so the floating
	     scroll-to-bottom button can anchor to the viewport's lower-right
	     without overlapping the composer below.
	     `overscroll-y-contain` on the transcript: keeps the transcript's own
	     iOS rubber-band (unlike `none`) while refusing to chain overscroll
	     into ancestors. With the whole ancestor chain clip and the document
	     overscroll-locked this is belt-and-suspenders, not load-bearing —
	     it stays so the transcript's overscroll semantics remain local even
	     if an ancestor becomes scrollable again someday. -->
	<!-- `min-h-12`: with little height (a phone in landscape with the keyboard open) the
	     transcript keeps a strip of its own instead of running under the prompt stack. -->
	<div data-chat-transcript class="relative flex min-h-12 flex-1 flex-col">
	<div class="flex flex-1 min-w-0 flex-col overflow-x-hidden overflow-y-auto overscroll-y-contain px-4 py-6 md:px-6" bind:this={messagesEl} onscroll={onMessagesScroll}>
		<!-- The passkey hint (U-454): a strip at the top of the transcript, in its column, the only place
		     it shows. It scrolls away with a long thread and never covers the composer or a work page. -->
		<PasskeyPrompt />
		{#if threadReadRefusal !== null && messages.length === 0}
			<!-- Not this reader's chat to read: the reason, not an empty start page. -->
			<div class="flex flex-1 items-center justify-center">
				<p class="max-w-md text-center text-sm text-text-muted" role="status" data-thread-read-refused>{t(threadReadRefusal)}</p>
			</div>
		{:else if messages.length === 0 && !isStreaming}
			<div class="flex flex-1 items-center justify-center">
				{#if hasApiKey === false}
					{@const variant = inlineProviderVariant()}
					{@const labelText = variant === 'mistral' ? 'Mistral API Key' : variant === 'openai-custom' ? 'API Key' : t('onboard.api_key_label')}
					{@const placeholderText = variant === 'mistral' ? 'mistral key…' : variant === 'openai-custom' ? 'sk-…' : 'sk-ant-...'}
					{@const consoleUrl = variant === 'mistral' ? 'https://console.mistral.ai/api-keys/' : 'https://console.anthropic.com/settings/keys'}
					{@const consoleHost = variant === 'mistral' ? 'console.mistral.ai' : 'console.anthropic.com'}
					<!-- Inline API Key Setup (no navigation away) -->
					<div class="w-full max-w-md space-y-6 px-4">
						<div class="text-center">
							<h2 class="text-2xl font-light tracking-tight text-text mb-2">{t('onboard.welcome')}</h2>
							<p class="text-sm text-text-muted">{t('onboard.standalone_hint')}</p>
						</div>

						<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-5 space-y-4">
							<div>
								<label for="inline-key" class="block text-xs font-mono uppercase tracking-widest text-text-subtle mb-1.5">{labelText}</label>
								<input
									id="inline-key"
									type="password"
									bind:value={setupKey}
									placeholder={placeholderText}
									onkeydown={(e) => e.key === 'Enter' && saveInlineKey()}
									class="w-full rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2.5 text-[16px] md:text-sm font-mono outline-none focus:border-border-hover"
								/>
							</div>
							<button
								onclick={saveInlineKey}
								disabled={!setupKey.trim() || setupSaving}
								class="w-full rounded-[var(--radius-sm)] bg-accent px-4 py-2.5 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-30 transition-opacity"
							>
								{setupSaving ? t('onboard.setting_up') : t('onboard.save_key')}
							</button>
						</div>

						{#if variant !== 'openai-custom'}
							<p class="text-center text-xs text-text-subtle">
								{t('onboard.api_key_hint')} <a href={consoleUrl} target="_blank" rel="noopener noreferrer" class="text-accent-text hover:opacity-80">{consoleHost}</a>
							</p>
						{/if}
						<p class="text-center text-xs text-text-subtle">{t('onboard.api_key_secure')}</p>
					</div>
				{:else}
					<!-- Welcome screen -->
					<div class="w-full max-w-xl px-4 welcome-fade">
						{#if justCompleted}
							<div class="text-center">
							<h2 class="text-2xl font-light tracking-tight text-text mb-2">{t('onboard.ready_title')}</h2>
							<p class="text-sm text-text-muted">{t('onboard.ready_hint')}</p>
							</div>
						{:else}
							<!-- Greeting -->
							{#if true}
								{@const greeting = currentGreeting(getLocale())}
								<div class="text-center mb-8">
									<div class="icon-entrance mb-4 sonar-wrap">
										<div class="pulse-ring pulse-ring-1"></div>
										<div class="pulse-ring pulse-ring-2"></div>
										<div class="pulse-ring pulse-ring-3"></div>
										<img src="/icon.svg" alt="" class="icon-float relative z-[2] w-14 h-14" />
									</div>
									<h1 class="text-2xl md:text-3xl font-light tracking-tight text-text welcome-greeting">
										{greeting.text}{#if displayName}, {displayName}{/if}{greeting.punct}
									</h1>
								</div>
							{/if}

							<!-- Demo-mode: independent suggestion chips, no state machine -->
							{#if getDemoMode() && showOnboarding}
								<div class="mt-6 space-y-2.5">
									<p class="text-center text-sm text-text-muted mb-4">{t('onboard.demo_hint')}</p>
									{#each DEMO_CHIPS as chip, idx}
										<button
											onclick={() => handleDemoChipClick(idx)}
											class="w-full rounded-[var(--radius-md)] border border-accent/40 bg-accent/10 hover:border-accent/60 hover:bg-accent/15 p-4 text-left transition-all cursor-pointer"
										>
											<div class="flex items-center gap-3">
												<span class="flex shrink-0 items-center justify-center w-7 h-7 rounded-full text-sm bg-accent/20 text-accent-text">{idx + 1}</span>
												<div class="flex-1 min-w-0">
													<span class="text-sm font-medium text-text">{t(`onboard.${chip.key}` as 'onboard.demo_chip_1')}</span>
													<p class="text-xs text-text-muted mt-0.5">{t(`onboard.${chip.descKey}` as 'onboard.demo_chip_1_desc')}</p>
												</div>
												<svg class="shrink-0 text-accent-text" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
											</div>
										</button>
									{/each}
								</div>
							<!-- Onboarding: all steps with done/current/future states -->
							{:else if showOnboarding && !onboardingBasicsDone}
								<!-- D9v2 Step-0 pre-phase: intro card → engine basics, before the chip flow -->
								<div class="mt-6 space-y-2.5">
									{#if !onboardingStarted}
										<div class="w-full rounded-[var(--radius-md)] border border-accent/40 bg-accent/10 p-5 text-center space-y-3">
											<p class="text-base font-medium text-text">{t('onboard.intro_title')}</p>
											<p class="text-sm text-text-muted max-w-md mx-auto">{t('onboard.intro_lead')}</p>
											<div class="pt-1">
												<button
													onclick={() => void startOnboarding()}
													class="rounded-[var(--radius-sm)] bg-accent px-5 py-2 text-sm font-medium text-accent-fg hover:opacity-90 transition-opacity"
												>
													{t('onboard.intro_start')}
												</button>
											</div>
											<button onclick={skipOnboarding} class="text-xs text-text-muted hover:text-text transition-colors">
												{t('onboard.skip_onboarding')}
											</button>
										</div>
									{:else if onboardingSessionId}
										<OnboardingBasics sessionId={onboardingSessionId} onDone={onBasicsDone} />
									{/if}
								</div>
							{:else if showOnboarding}
								<div class="mt-6 space-y-2.5">
									<p class="text-center text-sm text-text-muted mb-4">{t('onboard.ready_hint')}</p>
									{#each ONBOARDING_CHIPS as chip, idx}
										{#if idx < onboardingStep}
											<!-- Done -->
											<div class="w-full rounded-[var(--radius-md)] border border-accent/30 bg-accent/5 opacity-60 p-4">
												<div class="flex items-center gap-3">
													<span class="flex shrink-0 items-center justify-center w-7 h-7 rounded-full text-sm bg-accent/20 text-accent-text">
														<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
													</span>
													<div class="flex-1 min-w-0">
														<span class="text-sm font-medium text-text-muted line-through">{t(`onboard.${chip.key}` as 'onboard.chip_1')}</span>
														<span class="ml-2 text-[10px] font-mono uppercase tracking-widest text-accent-text">{t('onboard.step_done')}</span>
													</div>
												</div>
											</div>
										{:else if idx === onboardingStep}
											<!-- Current step -->
											{#if idx === 0 && showUrlInput}
												<!-- Step 1: inline URL input (skips LLM ask_user round-trip) -->
												<div class="w-full rounded-[var(--radius-md)] border border-accent/40 bg-accent/10 p-4 space-y-3">
													<div class="flex items-center gap-3">
														<span class="flex shrink-0 items-center justify-center w-7 h-7 rounded-full text-sm bg-accent/20 text-accent-text">2</span>
														<div class="flex-1 min-w-0">
															<span class="text-sm font-medium text-text">{t('onboard.chip_1')}</span>
															<span class="ml-2 text-[10px] font-mono uppercase tracking-widest text-accent-text">{t('onboard.step')} 2/4</span>
														</div>
													</div>
													<div class="flex gap-2">
														<input
															type="url"
															bind:value={onboardingUrl}
															placeholder={t('onboard.url_placeholder')}
															oninput={() => { onboardingUrlDerived = false; }}
															onkeydown={(e) => e.key === 'Enter' && submitOnboardingUrl()}
															class="flex-1 rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-2 text-[16px] md:text-sm outline-none focus:border-accent/60"
														/>
														<button
															onclick={submitOnboardingUrl}
															disabled={!onboardingUrl.trim()}
															class="rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-30 transition-opacity"
														>
															{t('onboard.url_go')}
														</button>
													</div>
													{#if onboardingUrlDeriving}
														<p class="text-[11px] text-text-subtle">{t('onboard.url_deriving')}</p>
													{:else if onboardingUrlDerived}
														<p class="text-[11px] text-accent-text">{t('onboard.url_derived')}</p>
													{/if}
												</div>
											{:else}
												<!-- Clickable chip -->
												<button
													onclick={() => handleChipClick(idx)}
													class="w-full rounded-[var(--radius-md)] border border-accent/40 bg-accent/10 hover:border-accent/60 hover:bg-accent/15 p-4 text-left transition-all cursor-pointer"
												>
													<div class="flex items-center gap-3">
														<span class="flex shrink-0 items-center justify-center w-7 h-7 rounded-full text-sm bg-accent/20 text-accent-text">{idx + 2}</span>
														<div class="flex-1 min-w-0">
															<div class="flex items-center gap-2">
																<span class="text-sm font-medium text-text">{t(`onboard.${chip.key}` as 'onboard.chip_1')}</span>
																<span class="text-[10px] font-mono uppercase tracking-widest text-accent-text">{t('onboard.step')} {idx + 2}/4</span>
															</div>
															<p class="text-xs text-text-muted mt-0.5">{t(`onboard.${chip.descKey}` as 'onboard.chip_1_desc')}</p>
														</div>
														<svg class="shrink-0 text-accent-text" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
													</div>
												</button>
											{/if}
										{:else}
											<!-- Future: faded -->
											<div class="w-full rounded-[var(--radius-md)] border border-border/50 bg-bg-subtle opacity-40 p-4">
												<div class="flex items-center gap-3">
													<span class="flex shrink-0 items-center justify-center w-7 h-7 rounded-full text-sm bg-bg-muted text-text-subtle">{idx + 2}</span>
													<div class="flex-1 min-w-0">
														<span class="text-sm font-medium text-text-subtle">{t(`onboard.${chip.key}` as 'onboard.chip_1')}</span>
														<p class="text-xs text-text-muted mt-0.5">{t(`onboard.${chip.descKey}` as 'onboard.chip_1_desc')}</p>
													</div>
												</div>
											</div>
										{/if}
									{/each}
									<button onclick={skipOnboarding} class="w-full text-center text-xs text-text-subtle hover:text-text-muted transition-colors mt-3 py-1">
										{t('onboard.skip_onboarding')}
									</button>
								</div>
							{:else}
								<!-- Daily quote (shown after onboarding or for returning users) -->
								{@const quote = currentQuote()}
								<blockquote class="text-center mt-2">
									<p class="text-sm italic text-text-muted leading-relaxed">&ldquo;{quote.text}&rdquo;</p>
									<footer class="mt-1.5 text-xs text-text-subtle">&mdash; {quote.author}</footer>
								</blockquote>
							{/if}
						{/if}
					</div>
				{/if}
			</div>
		{/if}

		<div class="mx-auto w-full max-w-3xl lg:max-w-4xl xl:max-w-5xl space-y-5">
			{#each messages as msg, msgIdx (msg.queueId ?? msgIdx + ':' + msg.content.slice(0, 20))}
				{#if msg.compactionNote}
					<!-- Rendered as a left-bordered inline block, the same visual
					     language as tool rows and step markers, so the compaction
					     is a traceable event in the history — not a faint divider. -->
					<div class="flex items-start gap-2 text-[13px] md:text-[11px] border-l-2 border-accent/30 pl-3 py-1 md:py-0.5" role="status">
						<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 md:h-3 md:w-3 shrink-0 text-accent/60 mt-px" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M4 7h16M6 12h12M9 17h6" /></svg>
						<span class="text-text-subtle">{t('context.compacted_marker')}</span>
						{#if formatCompactionDelta(msg.compactionNote.occupancyBefore, msg.compactionNote.occupancyAfter)}
							<!-- What the compaction DID, not how far along it was. A
							     progress figure would have to be invented; this pair is
							     measured, and it is the same measurement the ledger row
							     records. Absent on an older engine — then the marker
							     simply says a compaction happened. -->
							<span class="shrink-0 font-mono tabular-nums text-text-subtle/70" title={t('context.compacted_delta_tooltip')}>
								{formatCompactionDelta(msg.compactionNote.occupancyBefore, msg.compactionNote.occupancyAfter)}
							</span>
						{/if}
					</div>
				{:else if msg.note}
					{@render noteRow(msg.note)}
				{:else if msg.role === 'user' && scheduledTaskTurn(stripLoadedContext(stripNowMarker(msg.content)))}
					<!-- A scheduled run's opening turn: the engine wrote it, not the owner, so it is
					     shown as the task it carries out, not as the owner's bubble (U-160). -->
					{@const task = scheduledTaskTurn(stripLoadedContext(stripNowMarker(msg.content)))!}
					<div class="rounded-[var(--radius-md)] border border-border bg-bg-muted px-4 py-2.5 text-sm" data-scheduled-task>
						<div class="text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('chat.scheduled_task')}</div>
						<div class="mt-1 font-medium text-text whitespace-pre-wrap break-words">{task.title}</div>
						{#if task.description}
							<div class="mt-1 text-text-muted whitespace-pre-wrap break-words">{task.description}</div>
						{/if}
						{#if task.question !== undefined}
							<div class="mt-2 text-text-muted whitespace-pre-wrap break-words" data-scheduled-task-question><span class="text-text-subtle">{t('chat.scheduled_task_question')}</span> {task.question}</div>
							<div class="mt-1 text-text-muted whitespace-pre-wrap break-words" data-scheduled-task-answer><span class="text-text-subtle">{t('chat.scheduled_task_answer')}</span> {task.answer}</div>
						{/if}
					</div>
				{:else if msg.role === 'user'}
					{@const userText = stripLoadedContext(stripNowMarker(msg.content))}
					{#if msg.reference !== undefined}
						<!-- The bulk target this chat was opened on (U-843): on screen only, the server loads the target itself. -->
						{@const [refBefore = '', refAfter = ''] = t('bulk.discuss.reference').split('{name}')}
						<p class="flex justify-end text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="chat-bulk-reference"><span>{refBefore}<bdi dir="ltr" data-foreign-value class={VALUE_BOX_CLASS}>{msg.reference}</bdi>{refAfter}</span></p>
					{/if}
					<div class="flex justify-end items-start gap-1.5">
						<!-- Timestamp on the operator's own row, pushed hard-left (mr-auto)
						     so it sits opposite the right-aligned bubble on the same line.
						     Only the user's turns carry it — the assistant's don't. The
						     mt nudges it down to line up with the bubble's first text line. -->
						{#if msg.createdAt}
							{@const ts = formatMessageTime(msg.createdAt)}
							{#if ts}<span class="mr-auto mt-2.5 shrink-0 text-[10px] text-text-subtle/50 select-none tabular-nums">{ts}</span>{/if}
						{/if}
						{#if msg.held}
							<button
								onclick={() => removeHeldMessage(msg)}
								aria-label={t('chat.remove_held')}
								title={t('chat.remove_held')}
								class="mt-1 shrink-0 rounded-full p-1 text-text-subtle hover:text-danger hover:bg-danger/10 transition-colors"
							>
								<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
							</button>
						{/if}
						{#if msg.queued}
							<button
								onclick={() => removeQueuedMessage(msg)}
								aria-label={t('chat.remove_queued')}
								title={t('chat.remove_queued')}
								class="mt-1 shrink-0 rounded-full p-1 text-text-subtle hover:text-danger hover:bg-danger/10 transition-colors"
							>
								<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
							</button>
						{/if}
						<button
							onclick={() => { if (msg.held) void sendHeldMessage(msg); /* never rejects; asks the server before sending */ else if (msg.failed) void retryFailedTurn(msg, userText); /* never rejects; asks the server before sending again */ else void copyWithToast(userText); }}
							class="rounded-[var(--radius-md)] px-4 py-2.5 text-sm max-w-[80%] text-left whitespace-pre-wrap break-words cursor-pointer hover:opacity-80 transition-opacity {msg.failed ? 'bg-danger/10 border border-danger/30 text-danger' : msg.held || msg.queued ? 'bg-bg-muted border border-border text-text-muted' : 'bg-accent/10 border border-accent/20'}"
						>
							{#if hasVoicePrefix(userText)}
								<svg xmlns="http://www.w3.org/2000/svg" class="inline-block h-3.5 w-3.5 mr-1.5 -mt-0.5 text-current opacity-70" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d={MIC_SVG_PATH} /></svg>{stripVoicePrefix(userText)}
							{:else}
								{userText}
							{/if}
							{#if msg.failed}
								<span class="flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-widest text-danger/70 mt-1">{t(msg.noResponse || msg.sendUnconfirmed ? 'chat.send_no_response' : 'chat.send_failed')}</span>
							{:else if msg.held}
								<span class="flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-widest text-text-subtle mt-1">{t('chat.send_held')}</span>
							{:else if msg.queued}
								<span class="text-[10px] font-mono uppercase tracking-widest text-text-subtle ml-2">{t('chat.queued')}</span>
							{/if}
						</button>
					</div>
				{:else}
					<!-- EU AI Act Art. 50 §1: persistent visible disclosure that the
					     message is AI-generated. data-ai-generated exposes the same
					     fact machine-readably for assistive tech / regulators.
					     Layout: badge floats inline with the FIRST
					     TEXT block — not the first block of any type. A turn
					     that opens with ▸THINKING + tool_calls (Anthropic
					     extended-thinking + tool-use path) previously stranded
					     the badge above the thinking pill, visually disconnected
					     from the AI's actual prose. Computing firstTextIdx up
					     front and only rendering the badge in the loop when
					     gIdx === firstTextIdx places the disclosure where the
					     reader's eye actually lands on the model's words. -->
					{@const grouped = msg.blocks?.length ? groupedToolCalls(msg.blocks, msg.toolCalls ?? [], threadContained || msg.frames === 'contained') : []}
					{@const firstTextIdx = grouped.findIndex((b) => b.type === 'text' && !!b.text)}
					<!-- A reply that holds only lynox's own sentence is not the model's: no AI mark, and
					     not declared AI-generated. -->
					{@const lynoxOnly = grouped.some((b) => b.type === 'notice') && !grouped.some((b) => b.type === 'text' || b.type === 'thinking' || b.type === 'tools' || b.type === 'plan' || b.type === 'spawn')}
					<div class="ai-message-wrap space-y-2" data-ai-generated={lynoxOnly ? 'false' : 'true'}>
						{#if msg.thinking && !msg.blocks?.some((b) => b.type === 'thinking')}
							<!-- Legacy threads saved before interleaved thinking blocks
							     existed keep the single trailing pill. New messages
							     render thinking inline in the block loop below. -->
							<details class="text-xs text-text-subtle">
								<summary class="cursor-pointer hover:text-text-muted font-mono uppercase tracking-widest text-[11px]">{t('chat.thinking_label')}</summary>
								<pre class="mt-2 whitespace-pre-wrap font-mono text-xs text-text-subtle/70 border-l-2 border-accent/20 pl-3">{maskText(msg.thinking ?? '')}</pre>
							</details>
						{/if}

						<!-- Interleaved blocks: grouped tool calls + text in chronological order -->
						{#each grouped as gBlock, gIdx (gIdx)}
							{#if gBlock.type === 'plan'}
								<details class="text-xs text-text-subtle border-l-2 border-accent/30 pl-3 py-1 my-1">
									<summary class="cursor-pointer hover:text-text-muted font-medium text-text-muted">{gBlock.summary || 'Plan'}</summary>
									<div class="mt-1.5 space-y-1">
										{#each gBlock.phases as phase, pi}
											<div>
												<span class="font-medium text-text-muted">{pi + 1}. {phase.name}</span>
												{#if phase.steps.length > 0}
													<ul class="list-disc list-inside text-text-subtle/60 ml-2 mt-0.5">
														{#each phase.steps as step}
															<li>{step}</li>
														{/each}
													</ul>
												{/if}
											</div>
										{/each}
									</div>
								</details>
							{:else if gBlock.type === 'tools'}
								{@const toolDef = getToolIcon(gBlock.toolName)}
								{@const isRunning = gBlock.status === 'running'}
								{@const isError = gBlock.status === 'error'}
								<div class="flex items-center gap-2 md:gap-1.5 text-[13px] md:text-[11px] text-text-subtle/70 border-l-2 {isError ? 'border-danger/40' : isRunning ? 'border-warning/40' : 'border-border'} pl-3 py-1 md:py-0.5">
									{#if isRunning}
										<svg class="h-3.5 w-3.5 md:h-3 md:w-3 shrink-0 animate-spin text-warning" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" aria-hidden="true">
											<circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
											<path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
										</svg>
									{:else}
										<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 md:h-3 md:w-3 shrink-0 {toolDef.color}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
											{#each toolDef.paths as p}<path stroke-linecap="round" stroke-linejoin="round" d={p} />{/each}
										</svg>
									{/if}
									<span>{gBlock.action}{gBlock.subjects.length > 0 ? ': ' + gBlock.subjects.join(', ') : ''}</span>
									{#if isError}
										<span aria-hidden="true" class="ml-auto md:ml-1 text-[11px] md:text-[10px] text-danger">✗</span><span class="sr-only">{t('chat.tool.status_error')}</span>
									{:else if !isRunning && gBlock.outcome === 'unsuccessful'}
										<!-- A call that returned without doing what was asked: no mark, not danger. A row
										     that reads its failed form says it already, so the words are for a screen reader
										     only and soft and hard still differ there; a noun says nothing either way, so
										     its row shows them: at the row's end on a narrow screen, after a separator where it
										     follows the subject. The model usually deals with it in its answer. -->
										{#if gBlock.failedWord}
											<span class="sr-only">{t('chat.tool.unsuccessful')}</span>
										{:else}
											<span aria-hidden="true" class="hidden md:inline md:ml-1 text-[10px] text-text-subtle/50">·</span>
											<span class="ml-auto md:ml-1 text-[11px] md:text-[10px]">{t('chat.tool.unsuccessful')}</span>
										{/if}
									{:else if !isRunning}
										<span aria-hidden="true" class="ml-auto md:ml-1 text-[11px] md:text-[10px] text-success">✓</span><span class="sr-only">{t('chat.tool.status_done')}</span>
									{/if}
								</div>
							{:else if gBlock.type === 'spawn'}
								{@render subAgentPanel(msg, gBlock.spawnId)}
							{:else if gBlock.type === 'notice'}
								<!-- The run ended with lynox's own sentence, not a model reply: shown as the
								     same note a reload shows, without the AI mark. -->
								<div data-engine-notice data-ai-generated="false">{@render noteRow(gBlock.budget ? { code: gBlock.code, detail: gBlock.text, budget: gBlock.budget } : { code: gBlock.code, detail: gBlock.text })}</div>
							{:else if gBlock.type === 'thinking' && gBlock.text}
								<!-- Masked before the line cuts it: the preview must be redacted too, not just the body. -->
								<ThinkingLine text={maskText(gBlock.text)} live={gBlock.live && isStreaming && msgIdx === messages.length - 1} startedAt={gBlock.startedAt} />
							{:else if gBlock.type === 'text' && gBlock.text}
								{#if gIdx === firstTextIdx}
									<span
										class="ai-badge float-left mr-2 mt-[3px] inline-flex items-center rounded-[var(--radius-sm)] border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-[10px] font-mono uppercase tracking-widest text-accent-text"
										aria-label={t('chat.ai_generated_aria')}
									>{t('chat.ai_generated_badge')}</span>
								{/if}
								<MarkdownRenderer links={getLinkPolicy()} content={gBlock.text} streaming={isStreaming && msgIdx === messages.length - 1} containedChat={threadContained || msg.frames === 'contained'} framesHeld={heldFrames(msg)} sourceThreadId={currentSessionId} />
						{/if}
						{/each}
						<!-- One footer per logical reply, not per text-block. A single
						     agent turn may interleave 3-4 text segments around tool
						     calls; rendering the usage row + speak + copy after every
						     segment makes the same numbers repeat and clutters the
						     thumb zone. Aggregate hasArtifact across the whole
						     message content. -->
						<!-- A note of lynox's alone has no reply to copy: no actions, as after a reload. -->
						{#if msg.blocks?.length && msg.content && !lynoxOnly}
							{@const hasArtifact = msg.content.includes('```html') && (msg.content.includes('<!DOCTYPE') || msg.content.includes('<html'))}
							{@render messageActions(`msg-${msgIdx}`, msg.content, hasArtifact, msg.usage, isStreaming && msgIdx === messages.length - 1, msgIdx === messages.length - 1)}
						{/if}
						<!-- Fallback for legacy messages without blocks -->
						{#if !msg.blocks?.length}
							<!-- Legacy (no `blocks`) messages: feed msg.content in as a text
							     block so groupedToolCalls can (a) surface an artifact_save
							     card the old path dropped entirely, and (b) still de-dup a
							     card whose content the agent already fenced inline in that
							     prose. The prose text group is skipped in the loop below
							     (it renders once via msg.content). -->
							{@const legacyBlocks = [...(msg.content ? [{ type: 'text' as const, text: msg.content }] : []), ...(msg.toolCalls ?? []).map((_, i) => ({ type: 'tool_call' as const, index: i }))]}
							{@const legacyGroups = groupedToolCalls(legacyBlocks, msg.toolCalls ?? [], threadContained || msg.frames === 'contained')}
							{#each legacyGroups as lg}
								{#if lg.type === 'tools'}
									{@const lgDef = getToolIcon(lg.toolName)}
									<div class="flex items-center gap-2 md:gap-1.5 text-[13px] md:text-[11px] text-text-subtle/70 py-1 md:py-0.5">
										<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 md:h-3 md:w-3 shrink-0 {lgDef.color}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
											{#each lgDef.paths as p}<path stroke-linecap="round" stroke-linejoin="round" d={p} />{/each}
										</svg>
										<span>{lg.action}{lg.subjects.length > 0 ? ': ' + lg.subjects.join(', ') : ''}</span>
									</div>
								{:else if lg.type === 'text' && lg.text !== msg.content}
									<!-- Artifact card (the only non-prose text group here) the
									     pre-blocks path used to drop. Prose (=== msg.content)
									     renders once below, so it's skipped here. -->
									<MarkdownRenderer links={getLinkPolicy()} content={lg.text} streaming={isStreaming && msgIdx === messages.length - 1} containedChat={threadContained || msg.frames === 'contained'} framesHeld={heldFrames(msg)} sourceThreadId={currentSessionId} />
								{/if}
							{/each}
							{#if msg.content}
								{@const hasArtifact = msg.content.includes('```html') && (msg.content.includes('<!DOCTYPE') || msg.content.includes('<html'))}
								<MarkdownRenderer links={getLinkPolicy()} content={msg.content} streaming={isStreaming && msgIdx === messages.length - 1} containedChat={threadContained || msg.frames === 'contained'} framesHeld={heldFrames(msg)} sourceThreadId={currentSessionId} />
								{@render messageActions(`msg-${msgIdx}`, msg.content, hasArtifact, msg.usage, isStreaming && msgIdx === messages.length - 1, msgIdx === messages.length - 1)}
							{/if}
						{/if}
						{#if msg.role === 'assistant' && msg.knowledgeWrites?.length}
							<!-- DK-UX inline chips: a durable-knowledge write made this turn.
							     Trusted → confirmation + undo. (Untrusted review chip: Slice C.) -->
							<div class="flex flex-col gap-1 mt-2">
								{#each msg.knowledgeWrites as kw (kw.id)}
									{#if kw.status === 'active'}
										<div class="flex items-start gap-2 text-[11px] text-text-muted">
											<span class="shrink-0 inline-flex items-center gap-1 rounded-full bg-accent/10 text-accent-text px-2 py-0.5">
												<span aria-hidden="true">✓</span>
												{kw.subject ? t('chat.knowledge.saved_to').replace('{subject}', kw.subject) : t('chat.knowledge.saved')}
											</span>
											<!-- The fact itself. Without it this chip offers an undo for something the
											     person cannot read — and "undo what?" is not a decision anyone can make.
											     Plain text, never markdown: same discipline as the review chip below,
											     since the wording is model-authored.
											     No `flex-1`: it would push "undo" to the far edge of the column on a short
											     fact, away from the thing it undoes. Clamped, because an entry may be up
											     to MAX_KNOWLEDGE_ENTRY_CHARS and this is an 11px confirmation line, not a
											     reader — the full text lives in the Wissen view. -->
											<span class="min-w-0 text-text-subtle break-words line-clamp-2">{kw.text}</span>
											{#if kw.resolved === 'undone'}
												<span class="shrink-0 text-text-subtle">· {t('chat.knowledge.undone')}</span>
											{:else}
												<button
													class="shrink-0 text-text-subtle hover:text-text underline underline-offset-2"
													onclick={() => retireKnowledge(msgIdx, kw.id)}
												>{t('chat.knowledge.undo')}</button>
											{/if}
										</div>
									{:else}
										<!-- Untrusted capture (turn read external content): a review chip. Shows the
										     RAW wording (escaped plain text, not markdown) so the person judges the
										     actual — possibly injected — content, exactly like the review queue.
										     Keep/discard route to the EXISTING queue-review endpoint. -->
										<div class="rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/5 p-2.5 text-xs space-y-2">
											<div class="flex items-center gap-2 text-[10px] font-mono text-text-muted">
												<span class="rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 px-1.5">{t('chat.knowledge.review_tag')}</span>
												{#if kw.subject}<span>→ {kw.subject}</span>{/if}
												<!-- WHY it is here. The generic "from external content" is true of every
												     queued write, so it gives the person nothing to judge. The sticky case
												     matters most: nothing external happened on THIS turn, and without
												     saying so the chip looks like a bug.
												     ONLY while the decision is open. It explains a pending question, and
												     once answered it stops being one — see the outcome branch below for
												     the second, load-bearing reason it must go. -->
												{#if !kw.resolved}<span class="text-text-subtle">{t(knowledgeCauseKey(kw.cause))}</span>{/if}
											</div>
											{#if kw.resolved}
												<!-- The cause line is GONE above (`{#if !kw.resolved}`), and that is
												     structural, not tidying. Stacked under a cause in the same weight, the
												     outcome read as its tail — one fluent sentence about the AGENT, where
												     the line reports what the PERSON decided:

												       prüfen → lynox GmbH  …hatte Inhalte von ausserhalb
												       übernommen

												     Observed 2026-08-19; reported as a chip whose buttons had vanished.
												     Re-wording the causes cannot fix this. There are THREE of them (incl.
												     `knowledgeCauseKey`'s default) across two locales, each has to survive
												     both outcome participles, and German ("aus externem Inhalt" +
												     "übernommen") and English (the causative, and a reduced relative:
												     "content from outside discarded") re-open the slot by different
												     grammar. Twelve pairs to re-check on every copy edit is not a rule
												     anyone keeps, so the SENTENCE-FRAGMENT neighbour goes instead.
												     Not "the neighbour is gone" — the header line above still is one,
												     and `→ lynox GmbH` over `übernommen` can still be read as a phrase.
												     What changed is that it no longer READS as one: the header is 10px
												     mono muted against full-strength body text, a name is not a clause
												     left hanging mid-bracket, and the glyph opens the line as a status.
												     A wording that trails off into a verb slot cannot end up here now. -->
												<p class="flex items-center gap-1.5 text-text">
													<span aria-hidden="true" class={kw.resolved === 'discarded' ? 'text-danger' : 'text-success'}>{kw.resolved === 'discarded' ? '✗' : '✓'}</span>
													{kw.resolved === 'discarded' ? t('chat.knowledge.review_discarded') : t('chat.knowledge.review_kept')}
												</p>
											{:else if editingKnowledgeId === kw.id}
												<textarea
													aria-label={t('chat.knowledge.review_edit_aria')}
													bind:value={editingKnowledgeText}
													class="w-full text-xs bg-bg-muted border border-border rounded-[var(--radius-sm)] p-2 min-h-[56px]"
												></textarea>
												<div class="flex gap-2">
													<button
														disabled={!editingKnowledgeText.trim()}
														class="px-2.5 py-1 rounded-[var(--radius-sm)] bg-accent/10 text-accent-text hover:bg-accent/20 disabled:opacity-50"
														onclick={() => { void reviewKnowledge(msgIdx, kw.id, 'edit_approve', editingKnowledgeText).then(() => { if (kw.resolved) editingKnowledgeId = null; }); }}
													>{t('chat.knowledge.review_save_keep')}</button>
													<button
														class="px-2.5 py-1 rounded-[var(--radius-sm)] text-text-muted hover:bg-bg-muted"
														onclick={() => { editingKnowledgeId = null; }}
													>{t('common.cancel')}</button>
												</div>
											{:else}
												<p class="text-text whitespace-pre-wrap">{kw.text}</p>
												<div class="flex gap-2">
													<button
														class="px-2.5 py-1 rounded-[var(--radius-sm)] bg-accent/10 text-accent-text hover:bg-accent/20"
														onclick={() => reviewKnowledge(msgIdx, kw.id, 'approve')}
													>{t('chat.knowledge.review_keep')}</button>
													<button
														class="px-2.5 py-1 rounded-[var(--radius-sm)] text-text-muted hover:bg-bg-muted"
														onclick={() => { editingKnowledgeId = kw.id; editingKnowledgeText = kw.text; }}
													>{t('chat.knowledge.review_edit')}</button>
													<button
														class="px-2.5 py-1 rounded-[var(--radius-sm)] text-red-500/80 hover:bg-red-500/10"
														onclick={() => reviewKnowledge(msgIdx, kw.id, 'reject')}
													>{t('chat.knowledge.review_discard')}</button>
												</div>
											{/if}
										</div>
									{/if}
								{/each}
							</div>
						{/if}
						{#if msg.containedNotice}
							<!-- This run made the chat read-only. Stays in the history, readable
							     without hover, unlike the sidebar icon's tooltip. It carries the
							     button, so a refusal in the same answer adds none of its own. -->
							<div class="flex flex-col gap-2 text-[13px] md:text-[12px] border-l-2 border-warning/50 pl-3 py-1" role="status" data-contained-notice>
								<p class="text-text-muted"><strong class="font-medium text-text">{t(containedNotice.title)}</strong> {containedNotice.body.map((k) => t(k)).join(' ')}</p>
								{#if threadContained && threadContainedUnknown === null}<div>{@render planNewChatButton()}</div>{/if}
							</div>
						{:else if msg.toolCalls?.some(refusalOffersNewChat) && threadContained && threadContainedUnknown === null}
							<!-- The engine refused a call because this chat only reads: a store write,
							     a bulk plan, or a request to another service. Keyed on the refusal's
							     reason, never on its text; the agent's sentence names the new chat. -->
							<div class="pt-1">{@render planNewChatButton()}</div>
						{/if}
						{#if msg.floorNote}
							<!-- This run moved the chat to Balanced: the line a reload shows as a row of its own. -->
							<div data-floor-note>{@render noteRow({ code: 'contained_tier_floor' })}</div>
						{/if}
						{#if msg.plannedBulkRunId}
							<!-- bulk_plan recorded a run: open its page. The id is the ledger's, from the
							     stream, never the model's text (U-361). -->
							<div class="pt-1">
								<a
									href={bulkRunHref(msg.plannedBulkRunId)}
									class="inline-flex items-center rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2.5 py-1 text-[13px] md:text-xs text-accent-text hover:bg-accent/20"
									data-open-bulk-run
								>{t('bulk.chat.open_run')}</a>
							</div>
						{/if}
					</div>
				{/if}
			{/each}

			<!-- Export / JSON moved into top-right hamburger menu (2026-05-26) to
			     keep the bottom of the message stream focused on the user's input
			     row + follow-ups; engineless thread-actions belong in a menu. -->


			<!-- Follow-up suggestion chips -->
			{#if !isStreaming && messages.length > 0}
				{@const lastAssistant = messages[messages.length - 1]}
				{@const shownFollowUps = lastAssistant?.role === 'assistant' ? chipsAsShown(followUpsWithoutRun(lastAssistant.followUps ?? [], lastAssistant.plannedBulkRunId), t) : []}
				{#if shownFollowUps.length > 0}
					<!-- The chip shows what it will SEND, not only what it is called.
					     Clicking runs `task` as a full agent turn with the whole tool
					     set and no second confirmation, so the click is the only
					     consent gate — and it was being given against text the user
					     had never seen.

					     HONEST LIMIT, because the clamp moves the problem rather than
					     removing it: `line-clamp-2` at this size shows roughly the
					     first 130 characters, and a long task can carry its payload
					     past that. What a sighted mouse user gets without hovering is
					     the OPENING of the instruction, not the whole of it. That is
					     strictly better than a label alone and strictly less than
					     informed consent.
					     No `sr-only` copy here: a CSS clamp hides nothing from assistive
					     tech, so the visible span is already announced in full and a
					     second one would read the task twice.

					     When the task only restates the label there is no second line:
					     a line that always repeats itself is one people stop reading. -->
					<div class="flex flex-wrap gap-2 mt-1">
						{#each shownFollowUps as fu}
							{@const preview = taskPreview(fu)}
							<button
								onclick={() => takeFollowUp(fu)}
								title={preview ?? fu.label}
								class="max-w-full sm:max-w-sm text-left rounded-[var(--radius-md)] border border-accent/30 bg-accent/5 px-3 py-1.5 text-xs text-accent-text hover:border-accent/50 hover:bg-accent/10 transition-all"
							>
								<span class="block">{fu.label}</span>
								{#if preview}
									<span class="mt-0.5 flex items-start gap-1 text-[11px] text-text-subtle">
										<span aria-hidden="true">↳</span>
										<span class="line-clamp-2">{preview}</span>
									</span>
								{/if}
							</button>
						{/each}
					</div>
				{/if}
			{/if}

			<!-- Inline onboarding chip for steps 2+3 (same thread) -->
			{#if showOnboarding && onboardingStep > 0 && messages.length > 0 && !isStreaming}
				{@const chip = ONBOARDING_CHIPS[onboardingStep]}
				{#if chip}
					<div class="mt-4 mb-2">
						<button
							onclick={() => handleChipClick(onboardingStep)}
							class="w-full max-w-lg rounded-[var(--radius-md)] border border-accent/40 bg-accent/10 hover:border-accent/60 hover:bg-accent/15 p-4 text-left transition-all cursor-pointer"
						>
							<div class="flex items-center gap-3">
								<span class="flex shrink-0 items-center justify-center w-7 h-7 rounded-full text-sm bg-accent/20 text-accent-text">{onboardingStep + 2}</span>
								<div class="flex-1 min-w-0">
									<div class="flex items-center gap-2">
										<span class="text-sm font-medium text-text">{t(`onboard.${chip.key}` as 'onboard.chip_1')}</span>
										<span class="text-[10px] font-mono uppercase tracking-widest text-accent-text">{t('onboard.step')} {onboardingStep + 2}/4</span>
									</div>
									<p class="text-xs text-text-muted mt-0.5">{t(`onboard.${chip.descKey}` as 'onboard.chip_1_desc')}</p>
								</div>
								<svg class="shrink-0 text-accent-text" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
							</div>
						</button>
						<button onclick={skipOnboarding} class="text-center text-xs text-text-subtle hover:text-text-muted transition-colors mt-2 py-1">
							{t('onboard.skip_onboarding')}
						</button>
					</div>
				{/if}
			{/if}

			<!-- Post-onboarding closing (§8, Activation Principle). Honest expectation-
			     setting only. The context-grounded JOB proposals are the model's
			     suggest_follow_ups pills (propose→react); this block deliberately does
			     NOT enumerate generic capabilities — capability setup (Gmail, push) is
			     Wave 2's seeded tasks, not a feature menu crammed into the close. -->
			{#if onboardingJustCompleted && !isStreaming && messages.length > 0}
				<div class="mt-4 mb-2 w-full max-w-lg rounded-[var(--radius-md)] border border-accent/20 bg-accent/5 p-4">
					<p class="text-xs text-text-muted leading-relaxed">💡 {t('onboard.limits_note')}</p>
					<button onclick={() => { onboardingJustCompleted = false; }} class="mt-2 text-xs text-text-subtle hover:text-text-muted transition-colors">
						{t('onboard.whats_next_chat')}
					</button>
				</div>
			{/if}

			{#if isOffline}
				<div role="status" class="rounded-[var(--radius-md)] bg-warning/10 border border-warning/20 px-4 py-2.5 text-sm text-warning flex items-center gap-2">
					<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M18.364 5.636a9 9 0 010 12.728M5.636 5.636a9 9 0 000 12.728M12 12h.01M8.464 8.464a5 5 0 000 7.072M15.536 8.464a5 5 0 010 7.072" /><line x1="4" y1="4" x2="20" y2="20" stroke="currentColor" stroke-width="2" /></svg>
					<span>{t('chat.error_offline')}</span>
				</div>
			{/if}

			{#if retryStatus}
				<div class="rounded-[var(--radius-md)] bg-warning/10 border border-warning/20 px-4 py-2.5 text-sm text-warning flex items-center gap-2">
					<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
					<span class="flex-1">{retryStatus.reason === 'busy' ? t('chat.busy_wait') : t('chat.retry').replace('{attempt}', String(retryStatus.attempt)).replace('{max}', String(retryStatus.maxAttempts))}</span>
					{#if retryStatus.reason === 'busy' && retryStatus.attempt >= 10}
						<button
							onclick={() => { void abortRun(); /* never rejects; the wait ends locally either way, a failed request is reported */ addToast(t('chat.busy_aborted'), 'info', 3000); }}
							class="shrink-0 rounded-[var(--radius-sm)] border border-warning/40 bg-warning/20 px-2.5 py-1 text-xs font-medium hover:bg-warning/30 transition-colors"
							title={t('chat.busy_cancel_title')}
						>
							{t('chat.busy_cancel')}
						</button>
					{/if}
				</div>
			{/if}

			{#if chatError}
				<div role="alert" tabindex="-1" bind:this={chatErrorBanner} class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger flex items-center justify-between gap-3">
					<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" /></svg>
					<!-- eslint-disable-next-line svelte/no-at-html-tags -- chatError is HTML-escaped right here before the one link substitution, which keeps http(s) and relative URLs only -->
					<span class="flex-1">{@html chatError
						.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
						.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m: string, text: string, url: string) => {
							try { const u = new URL(url, location.origin); if (u.protocol !== 'http:' && u.protocol !== 'https:') return text; } catch { if (!url.startsWith('/')) return text; }
							return `<a href="${url}" class="underline hover:opacity-80">${text}</a>`;
						})}</span>
					<div class="flex items-center gap-2 shrink-0">
						{#if chatErrorDetail}
							<button onclick={async () => { await navigator.clipboard.writeText(chatErrorDetail ?? ''); addToast(t('chat.error_copy_detail'), 'success', 1500); }} class="text-xs opacity-60 hover:opacity-100" title={t('chat.error_copy_detail')}>
								<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9.75a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" /></svg>
							</button>
						{/if}
						<button onclick={clearError} class="text-xs opacity-60 hover:opacity-100">{t('common.ok')}</button>
					</div>
				</div>
			{/if}

			{#if runInterrupted}
				<div role="status" class="rounded-[var(--radius-md)] bg-warning/10 border border-warning/20 px-4 py-3 text-sm text-warning flex items-center justify-between gap-3">
					<span class="flex-1">{t('chat.run_interrupted')}</span>
					<div class="flex items-center gap-2 shrink-0">
						<button
							onclick={() => { void retryInterruptedRun(); }}
							class="rounded-[var(--radius-sm)] border border-warning/40 bg-warning/20 px-2.5 py-1 text-xs font-medium hover:bg-warning/30 transition-colors"
						>{t('chat.run_interrupted_retry')}</button>
						<button onclick={() => { void dismissInterruptedRun(); }} class="text-xs opacity-60 hover:opacity-100">{t('common.ok')}</button>
					</div>
				</div>
			{/if}
		</div>
	</div>

	{#if !autoScroll && messages.length > 0}
		<!-- Appears once the user scrolls away from the newest message;
		     onMessagesScroll keeps `autoScroll` in sync with scroll position. -->
		<button
			type="button"
			onclick={scrollToBottom}
			class="absolute bottom-3 right-3 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-border bg-bg text-text-muted shadow-lg transition-colors hover:border-border-hover hover:text-text"
			aria-label={t('chat.scroll_to_bottom')}
			title={t('chat.scroll_to_bottom')}
		>
			<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
				<path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3" />
			</svg>
		</button>
	{/if}
	</div>

	<!-- The non-transcript stack (pipeline progress, changeset review, prompts).
		 One shrinkable, self-scrolling region: these blocks have
		 `min-height: auto`, so without the wrapper a tall one (a ChangesetReview
		 file list, a batch dialog) pushes the whole column taller than
		 AppShell's slot — the slot's own scroller engages and the composer rides
		 out of the viewport (reported from a live workflow run 2026-08-08).
		 `min-h-0` lets the region shrink below its content instead;
		 `overflow-y-auto` keeps a shrunken block reachable — clipping it away
		 (the first fix attempt) made the changeset actions unreachable, which is
		 worse than the bug. `max-h-[60%]` keeps the transcript from collapsing
		 to 0px behind a tall block (flex-1 has basis 0, so in the shrink phase
		 it loses everything without the cap). -->
	<!-- A flex column, so a permission card can shrink inside it: its question block scrolls and
	     its buttons stay in view. The other blocks keep their content height and scroll with the
	     stack as before. -->
	<div data-chat-stack class="flex min-h-0 max-h-[60%] shrink flex-col overflow-y-auto scrollbar-thin">
	<!-- Workflow progress: sticky above input while the turn runs, one card per run -->
	{#if workflowRuns.length > 0}
		<div class="border-t border-border bg-bg-subtle px-4 py-2">
			<!-- Under an open question many cards scroll in their own box: they never push it out of view. -->
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto space-y-1.5 {pendingPromptHead !== null ? 'max-h-[30dvh] overflow-y-auto scrollbar-thin' : ''}">
				{#each workflowRuns as run (run.pipelineId)}
					<PipelineProgress
						pipeline={run}
						questionOpen={pendingPromptHead !== null}
						waitingStepId={workflowWaiting?.pipelineId === run.pipelineId ? workflowWaiting.stepId : undefined}
					/>
				{/each}
			</div>
		</div>
	{/if}

	<!-- Changeset review: show after run completes with file changes -->
	{#if !isStreaming && (pendingChangeset || changesetLoading)}
		<div class="border-t border-border bg-bg-subtle px-4 py-3" data-changeset-review bind:this={changesetEl}>
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto">
				{#if changesetLoading}
					<div class="text-xs text-text-muted font-mono animate-pulse">{t('changeset.loading')}</div>
				{:else if pendingChangeset && pendingChangeset.length > 0}
					<ChangesetReview
						files={pendingChangeset}
						onReview={(action, rolledBackFiles) => submitChangesetReview(action, rolledBackFiles)}
						messagesWaiting={queueLength}
						{rollbackStopped}
					/>
				{/if}
			</div>
		</div>
	{/if}

	<!-- Batch mode: all questions as form. Drives off either pendingTabsPrompt
	     (v2, one-shot reply) or pendingPermission (v1, sequential fallback). -->
	{#if inBatchMode && (pendingPermission || pendingTabsPrompt)}
		<div role="dialog" aria-label={t('chat.batch_mode')} tabindex="-1" data-pending-prompt data-prompt-kind="tabs" class="border-t border-border bg-bg-subtle px-4 py-3"
			onkeydown={(e) => { if (e.key === 'Escape') answerPrompt('__dismissed__'); }}>
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto space-y-1">
				<!-- Whichever prompt the batch is actually DRIVING owns the origin.
				     A `??` fallback would hand a v2 tabs prompt the provenance of a
				     permission prompt that merely happens to still be pending —
				     naming the wrong asker is worse than naming none. -->
				{@render promptOrigin(batchMode === 'v2' ? pendingTabsPrompt?.origin : pendingPermission?.origin, getLocale())}
				{#each batchQuestions as q, i}
					{#if batchFocusIdx === i}
						<!-- Focused question: expanded -->
						<div class="rounded-[var(--radius-md)] border border-accent/30 bg-accent/5 px-3 py-2">
							{#if q.header && q.header !== q.question}
								<p class="text-[10px] font-medium uppercase tracking-wide text-text-subtle mb-0.5">{q.header}</p>
							{/if}
							<p class="text-xs font-medium text-text mb-1">{q.question}</p>
							{#if q.options.length > 0}
								<div class="flex flex-wrap gap-1.5">
									{#each q.options as option}
										<button onclick={() => {
											const sel = batchSelections[i] ?? [];
											if (sel.includes(option)) {
												batchSelections[i] = sel.filter(o => o !== option);
											} else {
												batchSelections[i] = [...sel, option];
											}
											batchSelections = [...batchSelections];
											batchAnswers[i] = (batchSelections[i] ?? []).join(', ');
											batchAnswers = [...batchAnswers];
										}}
											title={option}
											class="max-w-full truncate text-left rounded-[var(--radius-sm)] border px-2.5 py-1 text-xs transition-all {(batchSelections[i] ?? []).includes(option) ? 'border-accent bg-accent/15 text-accent-text' : 'border-border bg-bg text-text-muted hover:text-text hover:border-border-hover'}"
										>{option}</button>
									{/each}
								</div>
								<!-- Free-form fallback: a tabbed question WITH options also accepts a custom typed answer, so an answer outside the offered options never forces a flow break. Typing clears any option selection; Send submits whichever is set (batchAnswers[i]). -->
									<input type="text" bind:value={batchAnswers[i]} oninput={() => { if ((batchSelections[i] ?? []).length) { batchSelections[i] = []; batchSelections = [...batchSelections]; } }} placeholder={t('chat.batch_custom_answer')} class="mt-1.5 w-full rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5 text-[16px] md:text-xs outline-none focus:border-border-hover" />
									<div class="flex gap-2 mt-1.5">
									<button onclick={() => { const a = batchAnswers[i]?.trim(); if (a) answerPrompt(a); }}
										disabled={!batchAnswers[i]?.trim()}
										class="rounded-[var(--radius-sm)] bg-accent px-3 py-1 text-xs text-accent-fg hover:opacity-90 disabled:opacity-30"
									>{t('chat.send')}</button>
									<button onclick={() => answerPrompt('__dismissed__')}
										class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-subtle hover:text-text transition-all"
									>{t('chat.skip')}</button>
								</div>
							{:else}
								<form onsubmit={(e) => { e.preventDefault(); const val = batchFreetext.trim(); if (val) answerPrompt(val); batchFreetext = ''; }} class="flex flex-col sm:flex-row gap-1.5">
									<input bind:value={batchFreetext} placeholder={q.question} class="min-w-0 flex-1 rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5 text-[16px] md:text-xs outline-none focus:border-border-hover" />
									<div class="flex gap-1.5">
										<button type="submit" disabled={!batchFreetext.trim()} class="flex-1 sm:flex-none rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-xs text-accent-fg hover:opacity-90 disabled:opacity-30">{t('chat.send')}</button>
										<button type="button" onclick={() => answerPrompt('__dismissed__')} class="flex-1 sm:flex-none rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-xs text-text-subtle hover:text-text transition-all">{t('chat.skip')}</button>
									</div>
								</form>
							{/if}
						</div>
					{:else}
						{@const ans = batchAnswers[i]}
						{@const isDismissed = ans === '__dismissed__'}
						{@const isAnswered = !!ans && !isDismissed}
						<!-- Compact: answered, dismissed, or unanswered -->
						<button onclick={() => { if (ans) { batchAnswers[i] = ''; batchSelections[i] = []; batchAnswers = [...batchAnswers]; batchSelections = [...batchSelections]; } batchFocusIdx = i; }}
							class="w-full flex flex-col md:flex-row items-start md:items-center gap-0.5 md:gap-2 rounded-[var(--radius-sm)] px-3 py-1.5 text-xs text-left transition-all {isAnswered ? 'text-text-muted hover:bg-bg-muted' : isDismissed ? 'text-text-subtle hover:bg-bg-muted' : 'text-text-subtle italic hover:bg-bg'}">
							<span class="font-medium shrink-0 w-auto md:w-20 md:truncate">{q.header ?? '?'}</span>
							<span class="min-w-0 md:flex-1 break-words md:truncate {isAnswered ? 'text-accent-text' : isDismissed ? 'text-text-subtle' : ''}">{isDismissed ? t('chat.skipped') : (ans || q.question)}</span>
							{#if isAnswered}
								<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0 text-text-subtle hover:text-accent-text md:ml-auto" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931z" /></svg>
							{/if}
						</button>
					{/if}
				{/each}
				<!-- Cancel batch: submit answered questions, dismiss the rest -->
				<button onclick={() => {
					for (let i = 0; i < batchAnswers.length; i++) {
						if (!batchAnswers[i]) batchAnswers[i] = '__dismissed__';
					}
					batchAnswers = [...batchAnswers];
					void submitBatch(); /* never rejects; a reply that does not arrive is reported */
				}}
					class="w-full text-center rounded-[var(--radius-sm)] px-3 py-1.5 text-xs text-text-subtle hover:text-text hover:bg-bg-muted transition-all mt-1"
				>{t('chat.dismiss')}</button>
			</div>
		</div>
	{/if}

	<!-- Answered prompts stack (single-question mode only) -->
	{#if answeredPrompts.length > 0 && pendingPermission && !inBatchMode}
		<div class="border-t border-border bg-bg-subtle/50 px-4 py-2">
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto space-y-1">
				{#each answeredPrompts as ap}
					<div class="flex items-center gap-2 text-xs group" data-answered-row>
						{#if ap.decided === 'allowed' || ap.decided === 'allowed-in-chat' || ap.decided === 'denied'}
						<AnsweredLine question={ap.question} segments={ap.segments} ownLine={ap.ownLine} state={ap.decided} lang={ap.lang} markdown={ap.markdown} elsewhere={ap.elsewhere} />
						{:else}
						<span class="text-text-subtle flex-1">{ap.question}</span>
						<!-- A state, or the answer given: plain text, not the link colour of something to click. -->
						<span class="text-text-muted font-medium" data-answered data-answered-state={ap.decided ?? null}>{ap.decided !== undefined ? t(ANSWERED_STATE_KEY[ap.decided]) : ap.answer}</span>{#if ap.elsewhere}<span class="text-text-subtle" data-answered-elsewhere>{t('chat.answered_elsewhere')}</span>{/if}
						{/if}
						<button
							onclick={() => { void abortRun().then((stopped) => { if (stopped) { answeredPrompts = []; addToast(t('chat.retry_hint'), 'info'); } }); /* never rejects; a stop that does not arrive is reported instead */ }}
							class="text-text-subtle hover:text-accent-text transition-colors shrink-0 p-1.5"
							title={t('chat.edit_answer')}
							aria-label={t('chat.edit_answer')}
						>
							<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931z" /></svg>
						</button>
					</div>
				{/each}
			</div>
		</div>
	{/if}

	<!-- Post-approval inflight confirmation (rendered in the permission slot
	     after the click clears `pendingPermission` but before the tool result
	     streams). Without this the form vanishes instantly and the user is
	     left wondering whether the click registered. -->
	{#if approvalInflight && !pendingPermission && !inBatchMode}
		<div class="border-t border-border bg-bg-subtle px-4 py-3" role="status" aria-live="polite">
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto flex items-start gap-2">
				<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 mt-0.5 shrink-0 {approvalInflight.state !== 'denied' ? 'text-success' : 'text-text-subtle'}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
					{#if approvalInflight.state !== 'denied'}
						<path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
					{:else}
						<path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
					{/if}
				</svg>
				<div class="flex-1 min-w-0">
					<div class="text-xs leading-5 text-text-subtle truncate" data-answered-running-line><FoldedLine segs={inflightLine} /></div>
					<div class="flex items-center gap-2 text-sm text-text-muted mt-0.5">
						<svg class="h-3.5 w-3.5 animate-spin text-accent shrink-0" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
							<circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
							<path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
						</svg>
						<!-- One text with its word: beside the spinner a second span would wrap as a column of its own. -->
						<span><span data-answered-running={approvalInflight.state}>{t(ANSWERED_RUNNING_KEY[approvalInflight.state])}</span>{#if approvalInflight.elsewhere}<span class="text-text-subtle" data-answered-elsewhere>{t('chat.answered_elsewhere')}</span>{/if}</span>
					</div>
				</div>
			</div>
		</div>
	{/if}

	<!-- Permission / Ask User prompt (hidden in batch mode) -->
	{#if pendingPermission && !inBatchMode}
		{@const opts = pendingPermission.options ?? []}
		<!-- The engine's own confirmation is known by its marker alone, never by its option texts:
		     a question the model writes may offer "Allow" and "Deny" and stays an ordinary one. -->
		{@const isPermissionGuard = isGuardConsent(pendingPermission.consent)}
		{@const isDeepConsent = pendingPermission.consent === 'deep'}
		<!-- A tool's own confirmation (mail, Google, memory, plan): its question is markdown, its
		     buttons send keys and show them in the words of the language it is worded in (`cardLang`). -->
		{@const toolConsent = isToolConsent(pendingPermission.consent) ? pendingPermission.consent : undefined}
		{@const visibleOptions = (isPermissionGuard || isDeepConsent) ? [] : opts.filter(o => o !== '\x00')}
		<!-- The engine's own confirmation: with little height the card shrinks, not its buttons. Only
		     the question row gives way; its head stays and its value scrolls, with a count of the lines
		     below. When not even about four lines would fit, the card keeps its height and the stack
		     scrolls instead: the question wins over the buttons. A model's own question keeps its
		     height as before. -->
		{@const shrinks = (isPermissionGuard || isDeepConsent) && !promptTooLow}
		<div data-pending-prompt data-prompt-kind="permission" tabindex="-1" class="flex {shrinks ? 'min-h-0' : ''} flex-col border-t border-border bg-bg-subtle px-4 py-3">
			<div class="flex {shrinks ? 'min-h-0' : ''} w-full flex-col max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto space-y-2">
				{@render promptOrigin(pendingPermission.origin, cardLang)}
				<div data-prompt-question-row class="flex {shrinks ? 'min-h-0' : ''} items-stretch gap-2">
					{#if isPermissionGuard || isDeepConsent}
						{@const split = splitPromptHead(pendingPermission.question, pendingPermission.segments)}
						<PromptQuestionField head={split.head} lines={split.lines} block={split.block} bind:tooLow={promptTooLow} locale={cardLang} />
					{:else}
						<!-- renderPromptMarkdown, NOT MarkdownRenderer: the chat renderer
						     keeps DOMPurify's defaults, which permit `div`, `style` and
						     `hidden` and retain comments — enough for an interpolated value
						     (for mail_reply, an external sender's subject) to hide the rest
						     of the prompt. See prompt-markdown.ts.
						     The wrap/min-width classes below replace the hardening that came
						     with MarkdownRenderer's own stylesheet: without them a single
						     long token — a tracking URL in a body preview — scrolls the
						     prompt sideways. -->
						<!-- While its end lies below the box's edge, a fade on the box and a button on its own row
						     under it say how many lines, as the engine's own confirmation does. -->
						<div class="flex flex-1 min-w-0 flex-col">
						<div class="relative flex min-w-0 flex-col">
						<div data-prompt-question data-prompt-markdown onscroll={measureQuestion} class="flex-1 min-w-0 text-sm text-text-muted leading-relaxed {questionOpen ? '' : 'max-h-64 overflow-y-auto scrollbar-thin'} [overflow-wrap:anywhere] [&_strong]:text-text [&_blockquote]:border-l-2 [&_blockquote]:border-accent/30 [&_blockquote]:pl-3 [&_blockquote]:my-2 [&_blockquote]:text-text [&_p]:my-1 [&_pre]:max-w-full [&_pre]:[white-space:break-spaces] [&_table]:w-full [&_table]:table-fixed [&_tr]:border-b [&_tr]:border-border [&_th]:text-left [&_th]:align-top [&_th]:px-1 [&_th]:py-0.5 [&_td]:align-top [&_td]:px-1 [&_td]:py-0.5" use:insertChecked={{ html: pendingPermission.segments ? renderPromptSegments(pendingPermission.segments, tIn(cardLang, VALUE_BOX_NAME_KEY)) : renderPromptMarkdown(pendingPermission.question), links: getLinkPolicy(), words: uncheckedWordsIn(cardLang) }}>
							<!-- Filled by insertChecked: renderPromptSegments/renderPromptMarkdown (utils/prompt-markdown.ts), its links checked on the inserted nodes. -->
						</div>
						{#if questionBelow > 0}
							<div data-prompt-fade class="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-bg-subtle to-transparent"></div>
						{/if}
						</div>
						{#if questionBelow > 0}
							<div class="flex shrink-0 justify-end pt-1">
								<button data-prompt-read-more type="button" onclick={readOnQuestion} class="whitespace-nowrap rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-xs text-text-muted hover:text-text">{questionBelowLabel} <span aria-hidden="true">↓</span></button>
							</div>
						{/if}
					</div>
					{/if}
					<div class="flex items-center gap-1.5 shrink-0 self-start">
						<!-- Only when it matters (under an hour), in words; no aria-live, so a screen reader is
						     not told every tick. -->
						{#if promptExpiryShown}
							<span class="text-[11px] tabular-nums {promptExpiryShown.key === 'chat.prompt_expires_s' ? 'text-warning' : 'text-text-subtle'}" data-prompt-expiry>{ctf(promptExpiryShown.key, { n: String(promptExpiryShown.n) })}</span>
						{/if}
						{#if !isPermissionGuard && !isDeepConsent && !toolConsent}
							<button onclick={() => answerPrompt('__dismissed__')} class="p-1.5 rounded text-text-subtle hover:text-text hover:bg-bg-muted transition-colors" aria-label={t('chat.dismiss')}>
								<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
							</button>
						{/if}
					</div>
				</div>

				<!-- The answer controls, measured for the cue under the stack (cardBelow): their last button. -->
				<div data-prompt-actions class="space-y-2">
				{#if isDeepConsent}
					<div class="flex flex-wrap gap-2">
						<button onclick={() => answerPrompt('deep', ct('chat.consent_allow_deep'))} class="rounded-[var(--radius-sm)] bg-success/15 border border-success/30 px-3 py-1.5 text-sm text-success hover:bg-success/25 transition-opacity">{ct('chat.consent_allow_deep')}</button>
						<button onclick={() => answerPrompt('balanced', ct('chat.consent_run_balanced'))} class="rounded-[var(--radius-sm)] bg-accent/15 border border-accent/30 px-3 py-1.5 text-sm text-accent-text hover:bg-accent/25 transition-opacity">{ct('chat.consent_run_balanced')}</button>
						<button onclick={() => answerPrompt('cancel', ct('chat.consent_cancel'))} class="rounded-[var(--radius-sm)] bg-danger/15 border border-danger/30 px-3 py-1.5 text-sm text-danger hover:bg-danger/25 transition-opacity">{ct('chat.consent_cancel')}</button>
					</div>
				{:else if isPermissionGuard}
					<div class="flex flex-wrap gap-2">
						<button onclick={() => answerPrompt('allow', ct('chat.allow'))} class="rounded-[var(--radius-sm)] bg-success/15 border border-success/30 px-3 py-1.5 text-sm text-success hover:bg-success/25 transition-opacity">{ct('chat.allow')}</button>
						{#if pendingPermission.consent === 'guard-read'}
							<!-- A yes for further reads of the host in this chat: only this button sets it, never typed text. -->
							<button data-consent-key="allow-host" onclick={() => answerPrompt('allow-host', ct('chat.allow_host_in_chat'))} class="rounded-[var(--radius-sm)] border border-success/30 bg-bg px-3 py-1.5 text-sm text-success hover:bg-success/15 transition-opacity">{ct('chat.allow_host_in_chat')}</button>
						{/if}
						{#if pendingPermission.consent === 'guard-door' && pendingPermission.consentDoor && !isMandateSession()}
							<!-- This door on this shop treated like other writes from now on: only this button sets it,
							     and only the owner in the browser; the server stores the door it asked about. -->
							<button data-consent-key="allow-door" onclick={() => answerPrompt('allow-door', ctf('chat.allow_door', { route: consentDoorRoute(pendingPermission!.consentDoor!) }))} class="rounded-[var(--radius-sm)] border border-success/30 bg-bg px-3 py-1.5 text-sm text-success hover:bg-success/15 transition-opacity">{ctf('chat.allow_door', { route: consentDoorRoute(pendingPermission.consentDoor) })}</button>
						{/if}
						<button onclick={() => answerPrompt('deny', ct('chat.deny'))} class="rounded-[var(--radius-sm)] bg-danger/15 border border-danger/30 px-3 py-1.5 text-sm text-danger hover:bg-danger/25 transition-opacity">{ct('chat.deny')}</button>
					</div>
					{#if pendingPermission.consent === 'guard-door' && pendingPermission.consentDoor && !isMandateSession()}
						<p class="text-xs text-text-subtle" data-consent-hint>{ct('chat.allow_door_hint')}</p>
					{/if}
				{:else if toolConsent}
					<div class="flex flex-wrap gap-2" data-consent-buttons={toolConsent}>
						{#each consentButtons(toolConsent, pendingPermission.consentAction) as button (button.key)}
							<button
								data-consent-key={button.key}
								onclick={() => answerPrompt(button.key, ct(button.label))}
								class="rounded-[var(--radius-sm)] border px-3 py-1.5 text-sm transition-opacity {button.tone === 'danger' ? 'bg-danger/15 border-danger/30 text-danger hover:bg-danger/25' : button.tone === 'primary' ? 'bg-accent/15 border-accent/30 text-accent-text hover:bg-accent/25' : 'border-border bg-bg text-text-muted hover:text-text'}"
							>{ct(button.label)}</button>
						{/each}
					</div>
					{#if toolConsent === 'plan'}
						<p class="text-xs text-text-subtle" data-consent-hint>{ct('chat.consent.plan_hint')}</p>
					{/if}
				{:else if pendingPermission.multiSelect && visibleOptions.length > 0}
					<!-- Multi-select: toggle several, then Send. -->
					<div class="flex flex-wrap gap-2">
						{#each visibleOptions as option}
							{@const isSel = selectedOptions.includes(option)}
							<button
								onclick={() => toggleOption(option)}
								aria-pressed={isSel}
								class="rounded-[var(--radius-sm)] border px-3 py-1.5 text-sm transition-all {isSel ? 'border-accent bg-accent/15 text-accent-text' : 'border-border bg-bg text-text-muted hover:text-text hover:border-accent hover:bg-accent/10'}"
							>{option}</button>
						{/each}
					</div>
					<div class="flex items-center gap-2 mt-1">
						<button
							onclick={submitMultiSelect}
							disabled={selectedOptions.length === 0}
							class="rounded-[var(--radius-sm)] bg-accent/15 border border-accent/30 px-3 py-1.5 text-sm text-accent hover:bg-accent/25 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
						>{t('chat.send')}{selectedOptions.length > 0 ? ` (${selectedOptions.length})` : ''}</button>
						<button onclick={() => answerPrompt('__dismissed__')} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-subtle hover:text-text transition-all">{t('chat.skip')}</button>
					</div>
				{:else if visibleOptions.length > 0}
					<div class="flex flex-wrap gap-2">
						{#each visibleOptions as option}
							<button
								onclick={() => answerPrompt(option)}
								class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-muted hover:text-text hover:border-accent hover:bg-accent/10 transition-all"
							>{option}</button>
						{/each}
						<button onclick={() => answerPrompt('__dismissed__')} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-subtle hover:text-text transition-all">{t('chat.skip')}</button>
					</div>
				{:else}
					<!-- Open-ended: user types in normal chat input below -->
					<p class="text-xs text-text-subtle">{t('chat.hint')}</p>
				{/if}
				</div>
			</div>
		</div>
	{/if}

	<!-- Secure Secret Prompt -->
	{#if pendingSecret}
		<div data-pending-prompt data-prompt-kind="secret" tabindex="-1" class="border-t border-border bg-bg-subtle px-4 py-3">
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto space-y-3">
				{@render promptOrigin(pendingSecret.origin, getLocale())}
				<!-- Product copy: the agent must never own this slot. -->
				<div class="flex items-center gap-2">
					<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 text-warning shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
					<span class="text-sm font-medium text-text">{t('chat.secret_title')}</span>
				</div>

				<!-- Attributed, not demoted. Taking the title back is the security fix;
				     burying the reason with it would break the ordinary case, where this
				     sentence is the ONLY thing saying why a credential is wanted. It keeps
				     body weight and sits directly under the title, quoted by the same
				     left rule this file uses elsewhere for words that are not ours. -->
				{#if secretAgentText}
					<div class="border-l-2 border-border pl-3 space-y-0.5">
						<div class="text-xs text-text-muted">{t('chat.secret_agent_said')}</div>
						<div class="text-sm text-text-subtle max-h-32 overflow-y-auto [overflow-wrap:anywhere]">{secretAgentText}</div>
					</div>
				{/if}

				<!-- Machine metadata, which is what this muted box is for in the
				     mail-connect dialog below. The key name is also the input's
				     placeholder, so it is the redundant element here, not the reason. -->
				<div class="rounded-[var(--radius-sm)] bg-bg-muted px-3 py-2 text-xs text-text-subtle">
					<div class="flex justify-between gap-2">
						<span class="text-text-muted">{t('chat.secret_key_label')}</span>
						<span class="font-mono [overflow-wrap:anywhere]">{pendingSecret.name}</span>
					</div>
				</div>

				{#if !secretConsented}
					<div class="flex items-center gap-2 text-xs text-text-subtle bg-bg-muted rounded-[var(--radius-sm)] px-3 py-2">
						<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0 text-success" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" /></svg>
						<span>{t('chat.secret_consent')}</span>
					</div>
					<div class="flex gap-2">
						<button onclick={() => { secretConsented = true; }} class="rounded-[var(--radius-sm)] bg-accent/15 border border-accent/30 px-3 py-1.5 text-sm text-accent hover:bg-accent/25 transition-all">OK</button>
						<button onclick={handleSecretCancel} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-subtle hover:text-text transition-all">{t('chat.secret_cancel')}</button>
					</div>
				{:else}
					<!-- Product copy only: the agent's sentence as this field's accessible
					     name is the same slot confusion, in audio. -->
					<div class="flex gap-2">
						<input
							type="password"
							bind:value={secretValue}
							bind:this={secretInputEl}
							onkeydown={(e) => { if (e.key === 'Enter') void handleSecretSave(); /* never rejects; submitSecret reports the outcome */ }}
							class="flex-1 rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text focus:border-accent focus:outline-none font-mono"
							aria-label={t('chat.secret_title')}
							placeholder={pendingSecret.name}
							autocomplete="off"
							data-1p-ignore
						/>
						<button onclick={handleSecretSave} disabled={!secretValue.trim()} class="rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-sm text-white hover:bg-accent/90 transition-all disabled:opacity-50 disabled:cursor-not-allowed">{t('chat.secret_save')}</button>
						<button onclick={handleSecretCancel} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-subtle hover:text-text transition-all">{t('chat.secret_cancel')}</button>
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<!-- A member's test question, as the owner sees it (U-529): whom it waits for, and why the owner
	     does not answer. The engine refuses the owner's answer, so there is no card to answer it with,
	     and this line repeats none of the card's fields. -->
	{#if pendingTestQuestion}
		<div data-pending-prompt data-prompt-kind="test-question" tabindex="-1" class="border-t border-border bg-bg-subtle px-4 py-3">
			<p class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto text-sm text-text-muted break-words">{tf('chat.test_question_owner', { who: pendingTestQuestion.who })}</p>
		</div>
	{/if}

	<!-- Secure connect-mail prompt — the agent staged the account; the user
	     enters the app-password here and it goes straight to the mail-account
	     route, never through chat/SSE/agent context. -->
	{#if pendingMailConnect}
		<div data-pending-prompt data-prompt-kind="mail" tabindex="-1" class="border-t border-border bg-bg-subtle px-4 py-3">
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto space-y-3">
				{@render promptOrigin(pendingMailConnect.origin, getLocale())}
				<div class="flex items-center gap-2">
					<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>
					<span class="text-sm font-medium text-text">{t('chat.mail_connect_title')}</span>
				</div>

				<div class="rounded-[var(--radius-sm)] bg-bg-muted px-3 py-2 text-xs text-text-subtle space-y-1">
					<div class="flex justify-between gap-2"><span class="text-text-muted">{pendingMailConnect.displayName}</span><span class="font-mono">{pendingMailConnect.address}</span></div>
					<div class="flex justify-between gap-2"><span>IMAP</span><span class="font-mono">{pendingMailConnect.imap.host}:{pendingMailConnect.imap.port}</span></div>
					<div class="flex justify-between gap-2"><span>SMTP</span><span class="font-mono">{pendingMailConnect.smtp.host}:{pendingMailConnect.smtp.port}</span></div>
				</div>

				{#if !mailConsented}
					<div class="flex items-center gap-2 text-xs text-text-subtle bg-bg-muted rounded-[var(--radius-sm)] px-3 py-2">
						<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0 text-success" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" /></svg>
						<span>{t('chat.mail_connect_consent')}</span>
					</div>
					<div class="flex gap-2">
						<button onclick={() => { mailConsented = true; }} class="rounded-[var(--radius-sm)] bg-accent/15 border border-accent/30 px-3 py-1.5 text-sm text-accent hover:bg-accent/25 transition-all">OK</button>
						<button onclick={handleMailConnectCancel} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-subtle hover:text-text transition-all">{t('chat.mail_connect_cancel')}</button>
					</div>
				{:else}
					{#if pendingMailConnect.appPasswordUrl?.startsWith('https://')}
						<a href={pendingMailConnect.appPasswordUrl} target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1.5 text-xs text-accent hover:underline">
							<span>{t('chat.mail_connect_app_password')}</span>
							<svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" /></svg>
						</a>
						{#if pendingMailConnect.requires2FA}
							<p class="text-[11px] text-text-muted">{t('chat.mail_connect_2fa_hint')}</p>
						{/if}
					{/if}
					<div class="flex gap-2">
						<input
							type="password"
							bind:value={mailPassword}
							bind:this={mailInputEl}
							onkeydown={(e) => { if (e.key === 'Enter') void handleMailConnectSave(); /* never rejects; submitMailConnect reports the outcome */ }}
							class="flex-1 rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text focus:border-accent focus:outline-none font-mono"
							aria-label={t('chat.mail_connect_password_placeholder')}
							placeholder={t('chat.mail_connect_password_placeholder')}
							autocomplete="off"
							data-1p-ignore
						/>
						<button onclick={handleMailConnectSave} disabled={!mailPassword.trim() || mailSubmitting} class="rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-sm text-white hover:bg-accent/90 transition-all disabled:opacity-50 disabled:cursor-not-allowed">{t('chat.mail_connect_save')}</button>
						<button onclick={handleMailConnectCancel} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-subtle hover:text-text transition-all">{t('chat.mail_connect_cancel')}</button>
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<!-- Per-session artifact shelf — silent unless artifacts exist in this thread -->
	{#if sessionArtifacts.length > 0}
		<div class="border-t border-border bg-bg-subtle px-4 py-1.5 text-xs">
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto">
				<button
					type="button"
					onclick={() => { artifactShelfExpanded = !artifactShelfExpanded; }}
					class="flex items-center gap-2 text-text-subtle hover:text-text transition-colors w-full text-left"
					aria-expanded={artifactShelfExpanded}
				>
					<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0 transition-transform {artifactShelfExpanded ? 'rotate-90' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
						<path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
					</svg>
					<span class="font-mono tabular-nums">{sessionArtifacts.length} · {t('artifacts.title')}</span>
				</button>
				{#if artifactShelfExpanded}
					<div class="mt-2 flex flex-wrap gap-1.5 pb-1">
						{#each sessionArtifacts as a}
							<a
								href="/app/artifacts?id={encodeURIComponent(a.id)}"
								class="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg px-2.5 py-1 text-[11px] text-text-muted hover:text-text hover:border-accent/40 transition-all max-w-[20rem]"
								title={a.lostOnSave ? `${a.title} — ${t('artifacts.lost_badge')}` : a.title}
							>
								<span class="uppercase tracking-wider text-accent-text text-[9px] font-medium shrink-0">{a.type}</span>
								<span class="truncate">{a.title}</span>
								{#if a.lostOnSave}
									<span class="text-warning shrink-0" data-testid="artifact-chip-lost-badge">{t('artifacts.lost_badge')}</span>
								{/if}
							</a>
						{/each}
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<!-- "Prepare & compact" offer bar. Driven by the engine's one-shot
	     `compaction_offer` event (fired at the ~80 % prepare threshold), NOT a
	     raw percentage — so it reads as the agent offering, not a scary alert.
	     Calm/informational by default; only escalates to a warning tone as it
	     approaches the ~90 % auto-compact safety net. Replaces the old banner
	     that turned amber from 60 % up (owner feedback: "mega scary, kam superfrüh").
	     The button triggers a user-controlled compaction (compactNow → /compact)
	     so the user compacts at a good moment instead of being auto-compacted
	     mid-task. No raw % is shown: the offer fires against the cost-aware
	     compaction budget (min of window + carried-token floor), NOT the real
	     window, so a "%" here contradicts the footer's window meter on a
	     large-window model (e.g. Sonnet 5's 1M) — the copy carries the reason
	     (keep replies fast + low-cost), the footer stays the honest window gauge. -->
	<!-- The fallback arm reads `budgetPercent` — the SAME cost-aware figure the
	     engine fires the offer on (`session.ts` `_compactionUsagePercent`, put on
	     the wire beside every context_budget event) — and falls back to
	     `usagePercent` only when the engine is too old to send it. Using the raw
	     window fill here contradicted the comment above and made the arm dead on
	     any large window: the offer fires at 150k occupancy, so on Mistral's 262k
	     window that is 57 % fill and `usagePercent >= 80` (209k) is never reached.
	     That did not matter while `compactionOffer` persisted across threads —
	     the bug it masked surfaced the moment that leak was fixed, because the
	     engine's `_compactionOffered` is a per-Session one-shot latch that
	     survives a thread switch and will not re-emit. -->
	{#if compactionOffer !== null || (offerPct !== undefined && offerPct >= 80)}
		{@const rawPct = compactionOffer ?? offerPct ?? 80}
		{@const nearNet = rawPct >= 88}
		<div
			class="border-t {nearNet ? 'border-warning/30 bg-warning/10 text-warning/90' : 'border-border bg-bg-subtle text-text-subtle'} px-4 py-1.5 text-xs"
			role="status"
			aria-live="polite"
		>
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto flex items-center gap-2">
				<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
					<path stroke-linecap="round" stroke-linejoin="round" d="M8 7h8m-8 4h8m-8 4h5m6 5l-3-3v-2a2 2 0 00-2-2H6a2 2 0 00-2-2V6a2 2 0 012-2h12a2 2 0 012 2v10a2 2 0 01-2 2h-2z" />
				</svg>
				<span class="hidden sm:inline">{t('chat.context_offer')}</span>
				{#if nearNet}
					<span class="opacity-80 hidden md:inline">— {t('chat.context_auto_compact_imminent')}</span>
				{/if}
				<button
					type="button"
					onclick={handleCompactClick}
					disabled={compacting || isStreaming}
					class="ml-auto shrink-0 rounded-[var(--radius-sm)] border border-current/40 px-2 py-0.5 text-[11px] font-medium hover:bg-current/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
					title={isStreaming ? t('chat.context_auto_compact_imminent') : t('chat.compact_now')}
				>
					{#if compacting}
						<!-- Indeterminate on purpose. The user asked for compaction to
						     be visible "as a percentage if need be", and a percentage
						     is the one thing this cannot honestly be: the manual path
						     is a single blocking POST and the auto path emits nothing
						     until it is finished, so there is no intermediate state a
						     number could report. A pulse says "working" without
						     claiming to know how far along it is; the RESULT, which is
						     measured, appears on the transcript marker afterwards. -->
						<span class="inline-flex items-center gap-1.5">
							<span class="inline-block h-1.5 w-1.5 rounded-full bg-current motion-safe:animate-pulse" aria-hidden="true"></span>
							{t('chat.compact_in_progress')}
						</span>
					{:else}
						{t('chat.compact_now')}
					{/if}
				</button>
			</div>
		</div>
	{/if}

	<!-- The sticky "waiting for you" locator bar. Shown for `tabs` (before
	     `inBatchMode` flips) AND for `permission` (single ask_user / tool consent):
	     both are easily missed once the inline form scrolls off, so a run can park
	     unanswered for many minutes and read as stuck. The [Antworten] button is a
	     scroll-locator to the inline form, which owns the reply controls; the bar
	     itself can only refuse a yes/no confirmation, never allow one. `secret`/`mail` stay excluded — surfacing a credential
	     prompt's context in a persistent bar risks leaking it (pipeline-status.ts). -->
	</div>

	<!-- While the open question's answer buttons lie below what is seen of the stack, a row under the
	     stack says the answer is further down. Under it, not over it: an overlay hid part of the
	     question it points to. Once it stood for a question, its row stays until the card goes; with
	     nothing below it is an empty band of the same height, with no button to hit. -->
	{#if cueShown || (cueKey !== null && cueSeenFor === cueKey)}
		<div data-prompt-answer-row class="flex shrink-0 justify-center border-t border-border bg-bg-subtle py-1">
			{#if cueShown}
				<button data-prompt-answer-below type="button" onclick={readOnToAnswer} class="whitespace-nowrap rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-xs text-text-muted hover:text-text">{ct('chat.prompt_answer_below')} <span aria-hidden="true">↓</span></button>
			{:else}
				<span aria-hidden="true" class="invisible inline-block whitespace-nowrap rounded-[var(--radius-sm)] border border-transparent px-2 py-0.5 text-xs">{ct('chat.prompt_answer_below')} ↓</span>
			{/if}
		</div>
	{/if}

	<!-- OUTSIDE the scrollable stack on purpose: both of these exist to be
		 GUARANTEED visible (the anchor locates a waiting prompt, the activity
		 bar shows life during long tool calls) — inside the stack a tall block
		 above them could scroll them out of view, defeating their point. -->
	{#if pendingPromptHead && (pendingPromptHead.kind === 'permission' || (pendingPromptHead.kind === 'tabs' && !inBatchMode))}
		<PromptAnchor prompt={pendingPromptHead} promptCount={runPromptCount} runStartedAt={runStartedAt} onDeny={denyFromBar} />
	{:else if isStreaming && !pendingPermission && !pendingSecret && !pendingTabsPrompt}
		<!-- Sticky activity surface above the input. Stays visible during
		     long tool calls where the inline pulsing-dot indicator would
		     scroll out of view. Suppressed during pending prompts (any kind)
		     because the agent is waiting on the user, not working. -->
		<StreamingActivityBar
			label={streamingLabel}
			activity={streamActivity}
			currentToolStartedAt={currentToolStartedAt}
			lastEventAt={lastEventAt}
		/>
	{/if}

	<!-- Input. NO safe-area-inset-bottom here — the StatusBar below this row
		 (rendered by AppShell) already absorbs the iOS Home Indicator zone via
		 its own `pb-[env(safe-area-inset-bottom)]`. Adding it here double-pays
		 the safe area and renders as wasted black space between the input and
		 the status bar. `shrink-0`: the composer never pays for a tall stack —
		 the stack above shrinks and scrolls instead. -->
	<div class="shrink-0 border-t border-border bg-bg-subtle px-2 py-2 md:px-4 md:py-2">
		{#if threadReadRefusal !== null && messages.length > 0}
			<!-- The history is shown, its live part is not: say why, where it shows at 390px too. -->
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 text-[13px] md:text-xs text-text-muted" role="status" data-thread-read-refused-bar>{t(threadReadRefusal)}</div>
		{/if}
		{#if threadContained && currentSessionId}
			<!-- The bulk runs planned from this chat, in a new chat opened from it: above the composer. -->
			<ChatBulkRuns threadId={currentSessionId} />
			<!-- The search term lists of this chat, for the owner to approve term by term. -->
			<ChatKeywordCards threadId={currentSessionId} streaming={isStreaming} />
		{/if}
		{#if threadContained}
			<!-- As long as the chat only reads: in the composer, so it shows on touch and at
			     390px too, where the sidebar icon's tooltip never does. -->
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] md:text-xs text-text-muted" role="status" data-contained-bar>
				<span>{containedTextKeys('bar', threadContainedUnknown, containedView.keeps).map((k) => t(k)).join(' ')}</span>
				{#if threadContainedUnknown === null}{@render planNewChatButton()}{/if}
				<!-- The new chat stays offered; only planning a bulk run waits for another chat model. -->
				{#if planLockLine}<p class="basis-full" data-plan-lock-line>{containedLineText('contained.plan_lock_line', t, tf)}</p>{/if}
				<!-- Said where the button is, before it is pressed: lynox's answers stay behind. -->
				{#if threadContainedUnknown === null}<p class="basis-full" data-plan-new-chat-note>{t('contained.plan_new_chat_note')}</p>{/if}
			</div>
		{:else if containedOrigin}
			<!-- A chat opened with "Plan in a new chat", before its first run. -->
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 space-y-1 text-[13px] md:text-xs text-text-muted" role="status" data-contained-origin>
				{#if originKeys && originKeys.length > 0}<p data-contained-origin-line>{originKeys.map((k) => containedLineText(k, t, tf)).join(' ')}</p>{/if}
				<!-- Only while the input still holds what was carried over: after an edit or a paste it may not. -->
				{#if inputText !== '' && inputText === getContainedPrefill()}<p data-contained-input-note>{t('contained.new_chat_input_note')}</p>{/if}
				{#if containedOrigin.removedHidden}<p data-contained-removed-hidden>{t('contained.removed_hidden')}</p>{/if}
			</div>
		{/if}
		{#if wayBackShown}
			<!-- A chat opened with "Plan in a new chat", after its first answer: what it found can go
			     back through memory, which the chat that only reads may read. -->
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] md:text-xs text-text-muted" data-way-back>
				{#if !threadContained}
					<!-- A chat that read store data itself remembers nothing: neither the promise nor the button. -->
					<p class="basis-full">{t('contained.way_back_note')}</p>
					<button
						type="button"
						class="inline-flex items-center rounded-[var(--radius-sm)] border border-border bg-bg px-2.5 py-1 text-[13px] md:text-xs text-text hover:bg-bg-muted"
						onclick={rememberForShopChat}
						data-way-back-remember
					>{t('contained.way_back_remember')}</button>
				{/if}
				<button
					type="button"
					class="inline-flex items-center rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2.5 py-1 text-[13px] md:text-xs text-accent-text hover:bg-accent/20"
					onclick={openWayBack}
					data-way-back-open
				>{t('contained.way_back')}</button>
			</div>
		{/if}
		<!-- Pending files -->
		{#if pendingFiles.length > 0}
			<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto flex flex-wrap gap-2 mb-2">
				{#each pendingFiles as file, i}
					<div class="flex items-center gap-1 rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1 text-xs text-text-muted">
						<span class="truncate max-w-24 md:max-w-32" title={file.name}>{file.name}</span>
						<button onclick={() => removeFile(i)} class="text-text-subtle hover:text-danger ml-1 p-1" aria-label="Remove">
							<svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
						</button>
					</div>
				{/each}
			</div>
		{/if}

		<!-- Model picker: only on an empty chat (before turn 1). Once the chat has a
		     session, the per-thread control takes over — D18 makes a pick sticky
		     and re-pickable mid-conversation, reversing D1 ("model fixed").
		     model-presets W4: on desktop the new-chat picker moved to the nav header
		     (frees composer space); it stays here on mobile (sm:hidden) where the
		     header is too cramped for it. 2026-07-30: the mid-thread control follows
		     the same split — its full "Läuft auf: […]" row cost a composer line on
		     every running thread, so on desktop it now renders compact in the header
		     (AppShell) and only mobile keeps the row here. -->
		<!-- The engine put the provider back on Anthropic while the Shopify exchange is on. -->
		<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto empty:hidden mb-2">
			<ProviderResetLine />
		</div>
		{#if currentSessionId === null}
			<div class="sm:hidden">
				<ComposerModelPicker />
			</div>
		{:else}
			<div class="sm:hidden">
				<ThreadModelControl />
			</div>
		{/if}

		<!-- Said as soon as there is text the open confirmation will not take: the arrow is off, and on a
		     phone Enter is a new line, so waiting for a send attempt would say it to no one. -->
		{#if pendingPermission && ((consentTakesNoText && inputText.trim() !== '') || (typedToConsent !== null && (pendingPermission.promptId ?? pendingPermission.question) === typedToConsent))}
			<p class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 text-[13px] md:text-xs text-text-muted" role="status" data-consent-typed>{t('chat.consent.typed_hint')}</p>
		{/if}
		<div class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto flex items-center gap-1.5 md:gap-2">
			<!-- SVG is accepted: addFile() routes it through the image branch, which
		     rasterizes it to JPEG via <img src=blob> + canvas before upload — the
		     raw SVG XML is never inlined into the DOM (no script execution) nor
		     sent to the vision API (which rejects image/svg+xml), so it's safe. -->
		<input bind:this={fileInputEl} type="file" multiple class="hidden" onchange={handleFiles} accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.pdf,.txt,.md,.json,.csv,.ts,.js,.py,.html,.css" />

			{#if transcribing}
				<!-- Transcribing state — same animated agent presence as the
				     streaming bar, so voice processing reads as the agent at
				     work, not a generic spinner. -->
				<div class="flex-1 flex items-center gap-2 rounded-2xl md:rounded-[var(--radius-md)] border border-border bg-bg px-3 py-3">
					<AgentPresenceIcon state="transcribing" />
					<span class="text-sm text-text-subtle">{t('chat.transcribing')}</span>
				</div>
				<div class="shrink-0 h-11 w-11"></div>
			{:else}
				<!-- Normal: 📎  [Nachricht eingeben...]  ➤ -->
				<button
					onclick={() => fileInputEl.click()}
					disabled={!ready || accessEnded}
					class="shrink-0 h-11 w-11 flex items-center justify-center rounded-full text-text-subtle hover:text-text disabled:opacity-30 transition-opacity outline-none focus:outline-none"
					aria-label={t('chat.attach_file')}
				>
					<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
						<path stroke-linecap="round" stroke-linejoin="round" d="M18.375 12.739l-7.693 7.693a4.5 4.5 0 01-6.364-6.364l10.94-10.94A3 3 0 1119.5 7.372L8.552 18.32m.009-.01l-.01.01m5.699-9.941l-7.81 7.81a1.5 1.5 0 002.112 2.13" />
					</svg>
				</button>
				<!-- `overflow-clip-safe` (not hidden): this is the focused textarea's
				     NEAREST ancestor, the first box iOS keyboard-avoidance would try
				     to scroll. It never overflows today (autoResize pins the textarea
				     height), but as `hidden` it would become a displacement vector the
				     moment anything gives it scrollable overflow — clip cannot be
				     scrolled by anyone. `min-w-0` pairs with clip (see app.css). -->
				<div class="flex-1 min-w-0 flex items-end rounded-2xl md:rounded-[var(--radius-md)] border border-border/50 md:border-border bg-bg overflow-clip-safe">
					<textarea
						bind:this={textareaEl}
						bind:value={inputText}
						onkeydown={handleKeydown}
						oninput={autoResize}
						onpaste={handlePaste}
						placeholder={placeholderText}
						aria-label={t('chat.input_label')}
						rows="1"
						disabled={inputGateDisabled}
						class="flex-1 resize-none border-0 bg-transparent px-4 py-2.5 text-[16px] md:text-sm text-text placeholder:text-text-subtle outline-none disabled:opacity-50 overflow-hidden"
					></textarea>
				</div>

				{#if isStreaming && !pendingPermission}
					<!-- While a turn runs, a typed message queues behind it. On a desktop Enter does that;
					     on a touch screen Enter is a newline, so without this button the only ways out were
					     to wait or to stop. It stands LEFT of stop, so stop keeps its place at the right
					     end whether or not there is text, and typing does not move it under the thumb.
					     Hidden while recording, as in the idle row. -->
					{#if !recording && (inputText.trim() || pendingFiles.length > 0)}
						<button
							onclick={handleSend}
							disabled={inputGateDisabled || !!pendingChangeset}
							class="shrink-0 h-11 w-11 flex items-center justify-center rounded-full bg-accent text-accent-fg hover:opacity-90 disabled:opacity-30 transition-all"
							aria-label={t('chat.send')}
						>
							<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" /></svg>
						</button>
					{/if}
					<button
						onclick={() => abortRun()}
						class="shrink-0 h-11 w-11 flex items-center justify-center rounded-full border border-danger/30 bg-danger/15 text-danger hover:bg-danger/25 transition-all"
						aria-label={t('chat.abort')}
						title={t('chat.abort')}
					>
						<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" viewBox="0 0 20 20" fill="currentColor"><rect x="5" y="5" width="10" height="10" rx="1" /></svg>
					</button>
				{:else}
					<!-- Mic stays visible regardless of input state and auto-send
					     toggle. In auto-send mode the dictated message bypasses
					     the input box and posts directly. In review mode it
					     appends/replaces the input text. Either way the user
					     should never lose access to voice input just because
					     they typed something. -->
					{#if !micHidden}{@render micButton()}{/if}
					<!-- Hide the regular send button while recording: on mobile
					     it sits a thumb-width away from the mic, and a stop-tap
					     misaim would post whatever's still in the input box
					     instead of stopping the recording. The mic button itself
					     finalises the recording, so a separate send isn't needed
					     during that state. -->
					{#if !recording && (inputText.trim() || pendingFiles.length > 0 || pendingPermission)}
						<button
							onclick={handleSend}
							disabled={(!inputText.trim() && pendingFiles.length === 0) || inputGateDisabled || !!pendingChangeset || consentTakesNoText}
							class="shrink-0 h-11 w-11 flex items-center justify-center rounded-full bg-accent text-accent-fg hover:opacity-90 disabled:opacity-30 transition-all"
							aria-label={t('chat.send')}
						>
							<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" /></svg>
						</button>
					{/if}
				{/if}
			{/if}
		</div>
		<!-- Waiting facts FROM THIS THREAD. The inline chips above are client-only by design —
		     the raw wording of a queued write must not be re-injected on a resume — so a reload
		     loses them and the entries go invisible in the place they were made. The global
		     queue badge answers "there is something, somewhere"; coming back to one
		     conversation, the question is whether anything from HERE is waiting.
		     Count only: the wording stays server-side until a human has reviewed it, which is
		     the entire reason those entries are queued. -->
		{#if threadPending > 0}
			<div class="mt-1.5 max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto px-3 flex items-center justify-center gap-2 text-[11px]">
				<span class="rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 px-2 py-0.5">
					{threadPending === 1
						? t('chat.knowledge.thread_pending_one')
						: t('chat.knowledge.thread_pending_many').replace('{count}', () => String(threadPending))}
				</span>
				<button
					type="button"
					class="text-text-subtle hover:text-text underline underline-offset-2"
					onclick={() => void goto('/app/intelligence?tab=queue')}
				>{t('chat.knowledge.thread_pending_open')}</button>
			</div>
		{/if}
		<!-- EU AI Act Art. 50 §1: persistent "interacting with AI" disclosure
		     (the per-message AI badge is the primary signal; this reinforces it +
		     carries the §8 output caveat). Yields the hint slot to the transient
		     voice/queue notices so only one line shows at a time. -->
		{#if !recording && !transcribing && !(isStreaming && queueLength > 0)}
			<p class="mt-1.5 max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto text-[11px] text-text-subtle px-3 leading-snug text-center">
				{t('chat.ai_disclaimer')}
			</p>
		{/if}
		{#if (recording || transcribing) && voicePrivacyKey}
			<p class="mt-1.5 max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto text-[11px] text-text-subtle px-3 leading-snug">
				{t(voicePrivacyKey)}
			</p>
		{/if}
		{#if isStreaming && queueLength > 0}
			<div class="flex mt-1.5 max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto items-center gap-3">
				<p class="text-[11px] font-mono uppercase tracking-widest text-text-subtle shrink-0">
					{queueLength} {t('chat.hint_queued')}
				</p>
				<button onclick={cancelQueue} class="text-[11px] font-mono uppercase tracking-widest text-danger hover:text-danger/80 transition-colors shrink-0">
					{t('chat.cancel_queue')}
				</button>
			</div>
		{/if}
	</div>
</div>

{#if showVaultCheckpoint && vaultCheckpointKey}
	<div class="fixed inset-0 z-[9998] bg-bg-overlay/40 flex items-center justify-center" role="dialog" aria-modal="true" tabindex="-1"
		onkeydown={(e) => { if (e.key === 'Escape') confirmVaultCheckpoint(); }}
	>
		<div class="bg-bg border border-border rounded-[var(--radius-md)] p-6 max-w-md mx-4 space-y-4">
			<div>
				<h2 class="text-base font-medium text-text">{t('onboard.vault_title')}</h2>
				<p class="text-xs text-text-muted mt-1">{t('onboard.vault_desc')}</p>
			</div>
			<div class="flex items-center gap-2">
				<code class="flex-1 rounded-[var(--radius-sm)] bg-bg-subtle px-3 py-2 text-sm font-mono select-all break-all">
					{vaultCheckpointRevealed ? vaultCheckpointKey : maskCheckpointKey(vaultCheckpointKey)}
				</code>
				<button onclick={() => (vaultCheckpointRevealed = !vaultCheckpointRevealed)} class="rounded-[var(--radius-sm)] border border-border px-3 py-2 text-xs text-text-muted hover:text-text hover:border-border-hover transition-all shrink-0">
					{vaultCheckpointRevealed ? t('config.hide') : t('config.reveal')}
				</button>
				<button onclick={copyCheckpointKey} class="rounded-[var(--radius-sm)] border border-border px-3 py-2 text-xs text-text-muted hover:text-text hover:border-border-hover transition-all shrink-0 {vaultCheckpointCopied ? 'text-success border-success/30' : ''}">
					{t('config.copy')}
				</button>
			</div>
			<p class="text-xs text-text-muted">{t('config.vault_key_hint')}</p>
			<div class="flex gap-2">
				<button onclick={confirmVaultCheckpoint} class="flex-1 rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm font-medium text-accent-fg hover:opacity-90">
					{t('onboard.vault_confirm_btn')}
				</button>
				<button onclick={confirmVaultCheckpoint} class="rounded-[var(--radius-sm)] border border-border px-4 py-2 text-sm text-text-muted hover:text-text hover:border-border-hover transition-all">
					{t('onboard.vault_skip_btn')}
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	/* A link in the permission prompt must read as one at a glance, beside an address shown as text
	   with its "not checked" note: the accent colour and an opaque underline (the colour alone sits
	   too close to the text), two pixels on hover. Bold words inside it keep the link's colour. The
	   same look as a link in a chat answer (MarkdownRenderer). */
	div[data-prompt-markdown] :global(a[href]) {
		color: var(--color-accent-text);
		text-decoration-line: underline;
		text-decoration-thickness: 1px;
		text-decoration-color: currentColor;
		text-underline-offset: 2px;
	}

	div[data-prompt-markdown] :global(a[href]:hover) {
		text-decoration-thickness: 2px;
	}

	div[data-prompt-markdown] :global(a[href] strong) {
		color: inherit;
	}

	/* On touch devices (no hover capability), reveal hover-only action buttons
	   like the per-message copy + speak controls. Without this, the
	   `opacity-0 group-hover/copy:opacity-100` Tailwind pattern leaves them
	   permanently invisible on iOS/Android because :hover never fires. */
	@media (hover: none) {
		:global(.opacity-0.group-hover\/copy\:opacity-100) {
			opacity: 1;
		}
	}

	@keyframes fadeUp {
		from { opacity: 0; transform: translateY(12px); }
		to { opacity: 1; transform: translateY(0); }
	}
	@keyframes iconEntrance {
		0% { opacity: 0; transform: scale(0.5) rotate(-10deg); }
		60% { opacity: 1; transform: scale(1.08) rotate(2deg); }
		100% { opacity: 1; transform: scale(1) rotate(0deg); }
	}
	@keyframes iconFloat {
		0%, 100% { transform: translateY(0); }
		50% { transform: translateY(-6px); }
	}
	@keyframes iconGlow {
		0%, 100% { filter: drop-shadow(0 0 8px color-mix(in srgb, var(--color-accent) 30%, transparent)); }
		50% { filter: drop-shadow(0 0 20px color-mix(in srgb, var(--color-accent) 60%, transparent)); }
	}
	.welcome-fade :global(.icon-entrance) {
		animation: iconEntrance 0.7s cubic-bezier(0.34, 1.56, 0.64, 1) both;
	}
	.welcome-fade :global(.icon-float) {
		animation: iconFloat 4s ease-in-out infinite, iconGlow 4s ease-in-out infinite;
	}
	:global(.sonar-wrap) {
		position: relative;
		width: 96px;
		height: 96px;
		margin: 0 auto;
		display: flex;
		align-items: center;
		justify-content: center;
	}
	:global(.pulse-ring) {
		position: absolute;
		top: 50%;
		left: 50%;
		width: 72px;
		height: 72px;
		margin-top: -36px;
		margin-left: -36px;
		border-radius: 50%;
		border: 2px solid color-mix(in srgb, var(--color-accent-text) 40%, transparent);
		z-index: 0;
		animation: sonarPulse 5s ease-out infinite;
	}
	:global(.pulse-ring-2) { animation-delay: 1.67s; }
	:global(.pulse-ring-3) { animation-delay: 3.33s; }
	@keyframes -global-sonarPulse {
		0% { transform: scale(0.8); opacity: 0.6; }
		50% { opacity: 0.3; }
		100% { transform: scale(2.5); opacity: 0; }
	}
	.welcome-fade :global(.welcome-greeting) {
		animation: fadeUp 0.8s ease-out 0.3s both;
	}
	.welcome-fade :global(blockquote) {
		animation: fadeUp 0.8s ease-out 0.6s both;
	}
	:global(.prompt-chip) {
		display: flex;
		align-items: center;
		padding: 0.75rem 1rem;
		border-radius: var(--radius-md);
		border: 1px solid var(--color-border);
		background: var(--color-bg-subtle);
		cursor: pointer;
		transition: border-color 0.2s, box-shadow 0.2s, background 0.2s;
		text-align: left;
	}
	:global(.prompt-chip:hover) {
		border-color: var(--color-accent);
		box-shadow: 0 0 16px color-mix(in srgb, var(--color-accent) 8%, transparent);
		background: var(--color-bg-muted);
	}
	:global(.prompt-chip-text) {
		font-size: 0.8125rem;
		color: var(--color-text-muted);
	}
	:global(.prompt-chip:hover .prompt-chip-text) {
		color: var(--color-text);
	}

	/* Mic-button recording state: soft outward pulse + subtle breathing
	   scale. Tighter and more "this is recording" than the old flashing
	   waveform; the timer badge over the icon does the precision. */
	.mic-recording-pulse {
		animation: mic-recording-breath 1.6s ease-in-out infinite;
	}
	@keyframes mic-recording-breath {
		0%, 100% {
			box-shadow: 0 0 0 4px color-mix(in srgb, var(--color-danger) 18%, transparent);
		}
		50% {
			box-shadow: 0 0 0 8px color-mix(in srgb, var(--color-danger) 6%, transparent);
		}
	}
</style>
