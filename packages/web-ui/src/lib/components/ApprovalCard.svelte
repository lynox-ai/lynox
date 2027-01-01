<script lang="ts">
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import { visibleText } from '../visible-text.js';
	import {
		approvalActionable, approvalClosable, approvalNeedsSecondClick, approvalNextStepKey, approvalOutcomeKey,
		approvalReopensInChat, approvalSendable, approvalSetupKind, approvalSetupName,
		type ApprovalAddress, type ApprovalCardData, type ApprovalViewer,
	} from './approvals.js';

	let { card, viewer, busy = false, onDecide, onMoveToChat, onReopenChat }: {
		card: ApprovalCardData;
		viewer: ApprovalViewer;
		busy?: boolean;
		onDecide: (card: ApprovalCardData, action: 'approve' | 'reject' | 'clear_unknown') => void;
		/** Moves the mail to chat to change it; without it, the card offers no such action. */
		onMoveToChat?: ((card: ApprovalCardData) => void) | undefined;
		/** Opens the chat on a draft moved there before, deciding nothing. */
		onReopenChat?: ((card: ApprovalCardData) => void) | undefined;
	} = $props();

	/** The second click's step, open only for a mail that needs one. */
	let confirming = $state(false);
	/** The step before closing an entry whose outcome is unclear. */
	let confirmingClose = $state(false);

	const outcomeKey = $derived(approvalOutcomeKey(card, viewer));
	const nextStepKey = $derived(approvalNextStepKey(card, viewer));
	const closable = $derived(approvalClosable(card, viewer));

	const actionable = $derived(approvalActionable(card));
	const sendable = $derived(approvalSendable(card));
	const mail = $derived(card.mail);
	/** Changing in chat is offered beside the card's actions, so only where it has them (a waiting
	 *  entry the owner may decide on), and only with a draft to load. */
	const movable = $derived(onMoveToChat !== undefined && mail !== null);
	const reopenable = $derived(onReopenChat !== undefined && approvalReopensInChat(card));
	const recipientCount = $derived(
		mail === null ? 0 : new Set([...mail.to, ...mail.cc, ...mail.bcc].map((a) => a.address.trim().toLowerCase())).size,
	);

	function when(iso: string): string {
		const d = new Date(iso);
		if (Number.isNaN(d.getTime())) return iso;
		return d.toLocaleString(getLocale() === 'de' ? 'de-CH' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
	}

	/** An address is not running text: every hidden character in it is shown, none taken as part of a word. */
	const ADDRESS = { inPlace: false } as const;
	const separator = (i: number): string => (i > 0 ? ', ' : '');

	function send(): void {
		if (!sendable) return;
		if (approvalNeedsSecondClick(card) && !confirming) { confirming = true; return; }
		confirming = false;
		onDecide(card, 'approve');
	}
</script>

<!-- Each recipient: the display name, if any, then the address in an element of its own. The
     address is what the mail goes to; the name is only a label and can look like an address. -->
{#snippet addresses(list: ApprovalAddress[])}
	{#each list as a, i (i)}{separator(i)}<span class="inline-block max-w-full" data-recipient>{#if a.name !== undefined && a.name !== ''}<span class="text-text-muted" data-address-name>{visibleText(a.name)}</span> &lt;{/if}<span class="font-medium text-text" data-address>{visibleText(a.address, ADDRESS)}</span>{#if a.name !== undefined && a.name !== ''}&gt;{/if}</span>{/each}
{/snippet}

{#snippet moveToChat()}
	{#if movable}
		<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted disabled:opacity-50" disabled={busy} onclick={() => onMoveToChat?.(card)} data-action="move-to-chat">{t('approvals.move_to_chat')}</button>
	{/if}
{/snippet}

<article class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4 space-y-3" data-approval-id={card.id}>
	<header class="flex flex-wrap items-baseline gap-2">
		<h2 class="text-sm font-medium text-text min-w-0 break-words flex-1">
			{mail !== null ? visibleText(mail.subject) : t('approvals.mail_gone')}
		</h2>
		<span class="text-[10px] rounded px-1.5 py-0.5 bg-bg-muted text-text-muted" data-status={card.status}>{t(card.status === 'rejected' && card.outcome === 'moved_to_chat' ? 'approvals.status.moved_to_chat' : `approvals.status.${card.status}`)}</span>
		{#if card.held !== null}
			<span class="text-[10px] rounded px-1.5 py-0.5 bg-bg-muted text-text-muted">{t(`approvals.held.${card.held}`)}</span>
		{/if}
	</header>

	{#if outcomeKey !== null}
		<p class="text-xs text-text" data-outcome={card.outcome ?? ''}>{t(outcomeKey)}{nextStepKey !== null ? ' ' : ''}{#if nextStepKey !== null}<span data-next-step>{t(nextStepKey)}</span>{/if}</p>
	{/if}

	<p class="text-xs text-text-subtle">
		{tf('approvals.created', { date: when(card.createdAt) })}
		{#if card.status === 'pending'} · {tf('approvals.expires', { date: when(card.expiresAt) })}{/if}
		{#if card.origin !== null}
			· {t(card.origin.source === 'task' ? 'approvals.origin_task' : card.origin.source === 'webhook' ? 'approvals.origin_webhook' : 'approvals.origin_workflow')}
			{#if card.origin.source === 'task' && card.origin.threadId}
				· <a class="text-accent-text hover:underline" href={`/app?thread=${encodeURIComponent(card.origin.threadId)}`}>{t('approvals.open_thread')}</a>
			{/if}
		{/if}
	</p>

	{#each card.setup as line}
		<p class="text-xs text-text-muted" data-setup={line.kind}>{tf(`approvals.setup.${approvalSetupKind(line, viewer)}`, { name: visibleText(approvalSetupName(line.name, { t })) })}</p>
	{/each}

	{#if card.massSend}
		<p class="text-xs text-text" data-note="mass-send">{tf('approvals.mass_send', { count: String(recipientCount) })}</p>
	{/if}
	{#if card.recipientDiffers}
		<p class="text-xs text-text" data-note="recipient-differs">{t('approvals.recipient_differs')}</p>
	{/if}
	{#if card.replyToElsewhere}
		<p class="text-xs text-text-muted" data-note="reply-to">{tf(card.replyToElsewhere.from.length > 0 ? 'approvals.reply_to_elsewhere' : 'approvals.reply_to_elsewhere_no_sender', {
			replyTo: card.replyToElsewhere.replyTo.map((a) => visibleText(a, ADDRESS)).join(', '),
			from: card.replyToElsewhere.from.map((a) => visibleText(a, ADDRESS)).join(', '),
		})}</p>
	{/if}
	{#if card.targetOrigin}
		<p class="text-xs text-text" data-note="target-origin">{visibleText(getLocale() === 'de' ? card.targetOrigin.de : card.targetOrigin.en)}</p>
	{/if}
	{#if card.afterUntrusted}
		<p class="text-xs text-text-muted" data-note="after-untrusted">{t(card.afterUntrustedBy === 'instruction' ? 'approvals.after_untrusted_instruction' : card.afterUntrustedBy === 'both' ? 'approvals.after_untrusted_both' : 'approvals.after_untrusted')}</p>
	{/if}

	{#if mail !== null}
		<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
			<dt class="text-text-subtle">{t('approvals.from')}</dt>
			<dd class="text-text break-all" data-from>{visibleText(mail.from, ADDRESS)}</dd>
			<dt class="text-text-subtle">{t('approvals.to')}</dt>
			<dd class="text-text break-all" data-addresses="to">{@render addresses(mail.to)}</dd>
			{#if mail.cc.length > 0}
				<dt class="text-text-subtle">{t('approvals.cc')}</dt>
				<dd class="text-text break-all" data-addresses="cc">{@render addresses(mail.cc)}</dd>
			{/if}
			{#if mail.bcc.length > 0}
				<dt class="text-text-subtle">{t('approvals.bcc')}</dt>
				<dd class="text-text break-all" data-addresses="bcc">{@render addresses(mail.bcc)}</dd>
			{/if}
		</dl>
		{#if mail.original}
			<p class="text-xs text-text-subtle">{tf('approvals.reply_to_original', {
				from: visibleText(mail.original.from, ADDRESS), subject: visibleText(mail.original.subject), date: mail.original.date === '' ? '' : visibleText(when(mail.original.date)),
			})}</p>
			{#if mail.original.senderCheck}
				<!-- A sender that is not confirmed blocks only with bexio connected (its contact checks are stored then); otherwise the line is information. -->
				<p class="text-xs {mail.original.senderCheck === 'confirmed' || mail.bexioContacts === undefined ? 'text-text-subtle' : 'text-warning'}" data-sender-check={mail.original.senderCheck}>{t(`approvals.sender_check_${mail.original.senderCheck}`)}</p>
			{/if}
			{#each mail.bexioContacts ?? [] as c, i (i)}
				<p class="text-xs break-words {c.found === 'contact' ? 'text-text-subtle' : 'text-warning'}" data-bexio-contact={c.found}>{tf(c.found === 'contact' && (c.names ?? []).length > 1 ? 'approvals.bexio_contact_contacts' : `approvals.bexio_contact_${c.found}`, {
					address: visibleText(c.address, ADDRESS), names: (c.names ?? []).map((n) => tf('approvals.bexio_contact_name', { name: visibleText(n) })).join(', '),
				})}</p>
			{/each}
		{/if}
		<!-- The whole mail, as it will go out: line breaks kept, scrolling after about twelve lines. -->
		<div class="whitespace-pre-wrap [overflow-wrap:anywhere] leading-[1.5] max-h-[calc(12*1.5em+1.5rem)] text-sm text-text bg-bg rounded-[var(--radius-sm)] border border-border p-3 overflow-y-auto" data-body>{visibleText(mail.bodyText)}</div>
	{/if}

	{#if actionable && !sendable}
		<div class="flex flex-wrap items-center gap-2">
			<p class="text-xs text-text-subtle flex-1 min-w-[12rem]" data-note="not-executable">{t('approvals.not_executable_note')}</p>
			<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted disabled:opacity-50" disabled={busy} onclick={() => onDecide(card, 'reject')} data-action="discard">{t('approvals.discard')}</button>
			{@render moveToChat()}
		</div>
	{:else if actionable}
		{#if confirming}
			<div class="flex flex-wrap items-center gap-2" data-confirm>
				<p class="text-xs text-text flex-1 min-w-[12rem]">{t('approvals.confirm_question')}</p>
				<button type="button" class="rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-xs text-white disabled:opacity-50" disabled={busy} onclick={send} data-action="confirm-send">{t('approvals.send_confirm')}</button>
				<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted" onclick={() => { confirming = false; }} data-action="cancel">{t('approvals.cancel')}</button>
			</div>
		{:else}
			<div class="flex flex-wrap gap-2">
				<button type="button" class="rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-xs text-white disabled:opacity-50" disabled={busy} onclick={send} data-action="send">{t('approvals.send')}</button>
				<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted disabled:opacity-50" disabled={busy} onclick={() => onDecide(card, 'reject')} data-action="discard">{t('approvals.discard')}</button>
				{@render moveToChat()}
			</div>
		{/if}
	{:else if closable}
		{#if confirmingClose}
			<div class="flex flex-wrap items-center gap-2" data-confirm-close>
				<p class="text-xs text-text flex-1 min-w-[12rem]">{t('approvals.close_question')}</p>
				<button type="button" class="rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-xs text-white disabled:opacity-50" disabled={busy} onclick={() => { confirmingClose = false; onDecide(card, 'clear_unknown'); }} data-action="confirm-close">{t('approvals.close')}</button>
				<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted" onclick={() => { confirmingClose = false; }} data-action="cancel-close">{t('approvals.cancel')}</button>
			</div>
		{:else}
			<div class="flex flex-wrap gap-2">
				<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted disabled:opacity-50" disabled={busy} onclick={() => { confirmingClose = true; }} data-action="close">{t('approvals.close')}</button>
			</div>
		{/if}
	{:else if card.status === 'pending' && card.checksum === undefined}
		<p class="text-xs text-text-subtle" data-note="read-only">{t('approvals.read_only')}</p>
	{:else if reopenable}
		<div class="flex flex-wrap gap-2">
			<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted disabled:opacity-50" disabled={busy} onclick={() => onReopenChat?.(card)} data-action="reopen-chat">{t('approvals.open_in_chat')}</button>
		</div>
	{/if}
</article>

