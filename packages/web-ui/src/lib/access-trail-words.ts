/**
 * The word a read in the owner's view of the actor trail gets, by the action the engine writes for
 * it (`GET <route template>`, `_recordedMandateRead`): a noun for what was read, since the kind
 * ("Read access") stands before it. Words as decided (U-306 B1(c), 2026-11-17). A route without a word
 * shows only its route, as before; the route stays next to every word, muted, as the proof.
 *
 * The settings pages share one form, "Settings: {page}", with the page's name read from the key
 * the settings index shows it under, so a renamed page is renamed here too.
 */

/** Word keys under `access_trail.read.`, by action. */
const WORDS: Readonly<Record<string, string>> = {
	'GET /api/triggers/paused-count': 'paused_plan_count',
	'GET /api/voice/info': 'voice_info',
	'GET /api/sessions/:id/pending-prompt': 'pending_prompt',
	'GET /api/onboarding/status': 'onboarding_status',
	'GET /api/threads/:id/messages': 'thread_messages',
	'GET /api/threads/:id/keyword-cards': 'keyword_cards',
	'GET /api/keyword-settings': 'keyword_settings',
	'GET /api/plugin-door-allows': 'plugin_door_allows',
	'GET /api/threads': 'threads',
	'GET /api/threads/:id': 'thread',
	'GET /api/knowledge/queue': 'knowledge_queue',
	'GET /api/knowledge/queue/count': 'knowledge_queue_count',
	'GET /api/runs/:runId/stream': 'run_stream',
	'GET /api/sessions/:id/changeset': 'changeset',
	'GET /api/artifacts': 'artifacts',
	'GET /api/usage/summary': 'usage_summary',
	'GET /api/vault/key': 'vault_key',
	'GET /api/history/stats': 'history_stats',
	'GET /api/history/runs': 'history_runs',
	'GET /api/workflows': 'workflows',
	'GET /api/bulk/runs': 'bulk_runs',
	// The same list, of the runs planned from one chat.
	'GET /api/threads/:id/bulk-runs': 'bulk_runs',
	'GET /api/merges': 'merges',
	'GET /api/bulk/runs/:id': 'bulk_run',
	'GET /api/bulk/runs/:id/targets': 'bulk_run_targets',
	'GET /api/bulk/runs/:id/spread-hosts': 'bulk_run_hosts',
	'GET /api/approvals': 'approvals',
	'GET /api/workflows/library': 'workflow_library',
	'GET /api/triggers': 'triggers',
	'GET /api/inbox/items': 'inbox_items',
	'GET /api/inbox/cold-start': 'inbox_cold_start',
	'GET /api/inbox/rules': 'inbox_rules',
	'GET /api/mail/accounts': 'mail_accounts',
	'GET /api/knowledge/entries': 'knowledge_entries',
	'GET /api/knowledge/blocks': 'knowledge_blocks',
	'GET /api/memory/:ns': 'memory_namespace',
	'GET /api/kg/stats': 'kg_stats',
	'GET /api/kg/entities': 'kg_entities',
	'GET /api/kg/graph': 'kg_graph',
	'GET /api/metrics': 'metrics',
	'GET /api/crm/contacts': 'crm_contacts',
	'GET /api/crm/deals': 'crm_deals',
	'GET /api/subjects': 'subjects',
	'GET /api/datastore/collections': 'datastore_collections',
	'GET /api/files': 'files',
	'GET /api/inbox/items/:id': 'inbox_item',
	'GET /api/inbox/items/:id/audit': 'inbox_item_audit',
	'GET /api/inbox/items/:id/full': 'inbox_item_full',
	'GET /api/inbox/items/:id/thread': 'inbox_item_thread',
	'GET /api/inbox/items/:id/context': 'inbox_item_context',
	'GET /api/threads/:id/debug-export': 'thread_export',
	'GET /api/history/runs/:id/tool-calls': 'run_tool_calls',
	'GET /api/files/read': 'file_read',
	'GET /api/files/download': 'file_download',
	'GET /api/workflows/:id': 'workflow',
	'GET /api/workflows/:id/steps': 'workflow_steps',
	'GET /api/artifacts/:id': 'artifact',
	'GET /api/kg/entities/:id': 'kg_entity',
	'GET /api/crm/contacts/:name/interactions': 'contact_interactions',
	'GET /api/crm/contacts/:name/deals': 'contact_deals',
	'GET /api/subjects/:id/footprint': 'subject_footprint',
	'GET /api/datastore/:collection': 'datastore_collection',
	'GET /api/auth/token': 'auth_token',
	'GET /api/push/vapid-key': 'vapid_key',
	'GET /api/access-trail': 'access_trail',
	'GET /api/config': 'config',
	'GET /api/runs/active': 'runs_active',
	'GET /api/tasks': 'tasks',
	'GET /api/providers/status': 'providers_status',
	'GET /api/provider/status': 'provider_status',
	'GET /api/history/cost/daily': 'history_cost_daily',
	'GET /api/secrets/status': 'secrets_status',
	'GET /api/secrets': 'secrets',
	'GET /api/inbox/counts': 'inbox_counts',
	'GET /api/approvals/count': 'approvals_count',
	'GET /api/inbox/undo/recent': 'inbox_undo_recent',
	'GET /api/inbox/contacts/:email': 'inbox_contact',
	'GET /api/history/runs/:id': 'history_run',
	'GET /api/usage/current': 'usage_current',
	'GET /api/thread-insights': 'thread_insights',
	'GET /api/transcribe/info': 'transcribe_info',
	'GET /api/crm/stats': 'crm_stats',
	'GET /api/workflows/stats/cost': 'workflows_stats_cost',
	'GET /api/workflows/stats/steps': 'workflows_stats_steps',
	'GET /api/workflows/:id/stamp-preview': 'workflow_stamp_preview',
	'GET /api/workflows/:id/takeover-preview': 'workflow_takeover_preview',
	'GET /api/workflows/:id/confirm-origin-preview': 'workflow_origin_preview',
	'GET /api/tasks/:id/stamp-preview': 'task_stamp_preview',
	'GET /api/triggers/:id/takeover-preview': 'trigger_takeover_preview',
	'GET /api/triggers/:id/confirm-recipients-preview': 'trigger_recipients_preview',
	'GET /api/triggers/webhook/:id/events': 'webhook_events',
	'GET /api/api-profiles': 'api_profiles',
	'GET /api/api-profiles/:id': 'api_profile',
	'GET /api/inbox/notification-prefs': 'notification_prefs',
	'GET /api/api-profiles/:id/client': 'api_profile_client',
	'GET /api/connections/records': 'connection_records',
	'GET /api/connections/erasures/:id': 'connection_erasure',
	'GET /api/oauth/connect/:id': 'oauth_connect',
	'GET /api/google/oauth-url': 'google_oauth_url',
};

/** The settings pages' reads, by action, to the key their page is named under in the settings index. */
const SETTINGS_PAGES: Readonly<Record<string, string>> = {
	'GET /api/llm/catalog': 'settings.config',
	'GET /api/tools/available': 'tools.heading',
	'GET /api/mail/presets': 'settings.channels.mail',
	'GET /api/google/status': 'settings.channels.google',
	'GET /api/search/reranker/capability': 'settings.channels.search',
	'GET /api/backups': 'settings.workspace.backups',
	'GET /api/backups/schedule': 'settings.workspace.backups',
	'GET /api/migration/preview': 'settings.account.migration',
};

/** What a word is built from: a key of its own, or the settings form with a page key. */
export type ReadWord = { readonly key: string } | { readonly settings: string };

/** The word of a read's action, or null for a route that has none (it then shows its route only). */
export function readWord(action: string): ReadWord | null {
	// A HEAD read is the GET route's, without the body: the engine writes `HEAD <route>` for it.
	const get = action.startsWith('HEAD ') ? `GET ${action.slice('HEAD '.length)}` : action;
	const own = WORDS[get];
	if (own !== undefined) return { key: `access_trail.read.${own}` };
	const page = SETTINGS_PAGES[get];
	return page === undefined ? null : { settings: page };
}

/** Every action with a word, for the test that holds the list to the engine's routes. */
export const WORDED_ACTIONS: readonly string[] = [...Object.keys(WORDS), ...Object.keys(SETTINGS_PAGES)];

/**
 * What a read returns, declared per route (U-306 N1): the word must not say less than the route
 * gives. `state` is a status, a count, a setting or a definition the person could not act on
 * alone; every other kind is content the owner must be told was read, and the word must name it
 * in both languages (`CARRY_TERMS`, held by `access-trail-words-routes.svelte.test.ts`). A new
 * route without a declaration fails that test, so it cannot arrive with a word that plays it down.
 */
export type Carry =
	| 'state' | 'messages' | 'mail' | 'other_mails' | 'task' | 'answer' | 'result' | 'io' | 'values'
	| 'content' | 'summary' | 'title' | 'interaction' | 'cost' | 'rows' | 'memory' | 'contact'
	| 'changes' | 'deals' | 'graph' | 'artifact' | 'file' | 'export' | 'names' | 'tasks' | 'rules'
	| 'steps' | 'workflow' | 'thinking' | 'address' | 'host' | 'terms';

/** The term a word must hold for each kind of content, DE and EN. */
export const CARRY_TERMS: Readonly<Record<Exclude<Carry, 'state'>, { readonly de: RegExp; readonly en: RegExp }>> = {
	messages: { de: /Nachrichten/, en: /messages/i },
	mail: { de: /Mail/, en: /email/i },
	other_mails: { de: /Weitere Mails/, en: /Other emails/ },
	task: { de: /Auftr(ag|äge)|Anweisung/, en: /instruction/i },
	answer: { de: /Antwort/, en: /answer/i },
	result: { de: /Ergebnis/, en: /result/i },
	io: { de: /Ein- und Ausgaben/, en: /inputs and outputs/ },
	values: { de: /Werte/, en: /values/ },
	content: { de: /Inhalt/, en: /content/i },
	summary: { de: /Zusammenfassung/, en: /summary/i },
	title: { de: /Titel/, en: /title/i },
	interaction: { de: /Interaktion|Verlauf/, en: /interaction|history|thread/i },
	cost: { de: /Kosten|Verbrauch/, en: /cost|usage/i },
	rows: { de: /Tabelle/, en: /table/i },
	memory: { de: /Gedächtnis/, en: /memor/i },
	contact: { de: /Kontakt/, en: /contact/i },
	changes: { de: /[äÄ]nderungen/, en: /change/i },
	deals: { de: /Geschäfte/, en: /deal/i },
	graph: { de: /Wissensgraph/, en: /knowledge graph/i },
	artifact: { de: /Artefakt/, en: /artifact/i },
	file: { de: /Datei/, en: /file/i },
	export: { de: /Export/, en: /export/i },
	names: { de: /Namen|Personen, Firmen/, en: /names|people, companies|its name|table's name/i },
	tasks: { de: /Aufgaben/, en: /tasks/i },
	rules: { de: /Regeln/, en: /rules/i },
	terms: { de: /Suchbegriff/, en: /search term/i },
	steps: { de: /Schritte/, en: /step/i },
	workflow: { de: /Workflow/, en: /workflow/i },
	thinking: { de: /Gedankengang/, en: /reasoning/i },
	// A person's address: a login, a mailbox. A service's address is `host`, and does not count here.
	address: { de: /Adressen?(?![a-zß]| de[rs] Dienste?s?)/, en: /(?<!service's |services' )address(?!es of services)/i },
	// A shop is the service a plugin route is on: its address is the host.
	host: { de: /Adressen? des Dienstes|Adressen der Dienste|ihrem Shop/, en: /service's address|services' addresses|addresses of services|its shop/ },
};

/** What each worded route returns (U-306 N1). Every key of `WORDS` and `SETTINGS_PAGES`, no other. */
export const CARRIES: Readonly<Record<string, readonly Carry[]>> = {
	'GET /api/triggers/paused-count': ['state'],
	'GET /api/voice/info': ['state'],
	'GET /api/sessions/:id/pending-prompt': ['answer'],
	'GET /api/onboarding/status': ['state'],
	'GET /api/threads/:id/messages': ['messages'],
	'GET /api/threads/:id/keyword-cards': ['terms'],
	'GET /api/keyword-settings': ['state'],
	'GET /api/plugin-door-allows': ['host'],
	'GET /api/threads': ['title', 'summary', 'cost', 'address'],
	'GET /api/threads/:id': ['title', 'summary', 'cost', 'address'],
	'GET /api/knowledge/queue': ['memory'],
	'GET /api/knowledge/queue/count': ['state'],
	'GET /api/runs/:runId/stream': ['answer', 'thinking', 'io', 'cost', 'workflow', 'steps', 'task', 'result', 'summary', 'memory'],
	'GET /api/sessions/:id/changeset': ['changes', 'file'],
	'GET /api/artifacts': ['artifact'],
	'GET /api/usage/summary': ['cost'],
	'GET /api/vault/key': ['state'],
	'GET /api/history/stats': ['cost'],
	'GET /api/history/runs': ['task', 'answer', 'cost'],
	'GET /api/workflows': ['workflow', 'result', 'cost'],
	'GET /api/bulk/runs': ['cost', 'names', 'values'],
	'GET /api/threads/:id/bulk-runs': ['cost', 'names', 'values'],
	'GET /api/merges': ['names'],
	'GET /api/bulk/runs/:id': ['cost', 'names', 'values'],
	'GET /api/bulk/runs/:id/targets': ['values'],
	'GET /api/bulk/runs/:id/spread-hosts': ['values'],
	'GET /api/approvals': ['mail'],
	'GET /api/workflows/library': ['workflow', 'steps', 'task'],
	'GET /api/triggers': ['task', 'result', 'host', 'values'],
	'GET /api/inbox/items': ['mail'],
	'GET /api/inbox/cold-start': ['state'],
	'GET /api/inbox/rules': ['rules'],
	'GET /api/mail/accounts': ['names', 'address', 'task'],
	'GET /api/knowledge/entries': ['memory'],
	'GET /api/knowledge/blocks': ['memory'],
	'GET /api/memory/:ns': ['content', 'memory'],
	'GET /api/kg/stats': ['state'],
	'GET /api/kg/entities': ['graph'],
	'GET /api/kg/graph': ['graph'],
	'GET /api/metrics': ['state'],
	'GET /api/crm/contacts': ['contact'],
	'GET /api/crm/deals': ['deals'],
	'GET /api/subjects': ['names'],
	'GET /api/datastore/collections': ['state'],
	'GET /api/files': ['file'],
	'GET /api/inbox/items/:id': ['mail'],
	'GET /api/inbox/items/:id/audit': ['mail'],
	'GET /api/inbox/items/:id/full': ['mail'],
	'GET /api/inbox/items/:id/thread': ['mail', 'interaction'],
	'GET /api/inbox/items/:id/context': ['other_mails'],
	'GET /api/threads/:id/debug-export': ['export', 'title', 'summary', 'messages', 'task', 'answer', 'io', 'cost', 'memory', 'tasks', 'address'],
	'GET /api/history/runs/:id/tool-calls': ['io', 'cost'],
	'GET /api/files/read': ['content', 'file'],
	'GET /api/files/download': ['file'],
	'GET /api/workflows/:id': ['workflow', 'steps', 'task', 'result', 'cost'],
	'GET /api/workflows/:id/steps': ['result', 'steps', 'cost'],
	'GET /api/artifacts/:id': ['artifact'],
	'GET /api/kg/entities/:id': ['graph'],
	'GET /api/crm/contacts/:name/interactions': ['contact', 'interaction'],
	'GET /api/crm/contacts/:name/deals': ['contact', 'deals'],
	'GET /api/subjects/:id/footprint': ['names', 'rows', 'title', 'summary', 'cost', 'memory', 'tasks', 'address'],
	'GET /api/datastore/:collection': ['content', 'rows'],
	'GET /api/auth/token': ['state'],
	'GET /api/push/vapid-key': ['state'],
	'GET /api/access-trail': ['state'],
	'GET /api/config': ['state'],
	'GET /api/runs/active': ['state'],
	'GET /api/tasks': ['tasks', 'address'],
	'GET /api/providers/status': ['state'],
	'GET /api/provider/status': ['state'],
	'GET /api/history/cost/daily': ['cost'],
	'GET /api/secrets/status': ['state'],
	'GET /api/secrets': ['names'],
	'GET /api/inbox/counts': ['state'],
	'GET /api/approvals/count': ['state'],
	'GET /api/inbox/undo/recent': ['state'],
	'GET /api/inbox/contacts/:email': ['contact', 'interaction'],
	'GET /api/history/runs/:id': ['task', 'answer', 'cost'],
	'GET /api/usage/current': ['cost'],
	'GET /api/thread-insights': ['title', 'cost'],
	'GET /api/transcribe/info': ['state'],
	'GET /api/crm/stats': ['deals'],
	'GET /api/workflows/stats/cost': ['workflow', 'cost'],
	'GET /api/workflows/stats/steps': ['workflow', 'steps', 'cost'],
	'GET /api/workflows/:id/stamp-preview': ['steps'],
	'GET /api/workflows/:id/takeover-preview': ['steps'],
	'GET /api/workflows/:id/confirm-origin-preview': ['steps'],
	'GET /api/tasks/:id/stamp-preview': ['task'],
	'GET /api/triggers/:id/takeover-preview': ['task', 'result'],
	'GET /api/triggers/:id/confirm-recipients-preview': ['task'],
	'GET /api/triggers/webhook/:id/events': ['state'],
	'GET /api/api-profiles/:id': ['task', 'address', 'host'],
	'GET /api/api-profiles/:id/client': ['state'],
	'GET /api/connections/records': ['state'],
	'GET /api/connections/erasures/:id': ['state'],
	'GET /api/oauth/connect/:id': ['state'],
	'GET /api/google/oauth-url': ['state'],
	'GET /api/llm/catalog': ['state'],
	'GET /api/tools/available': ['state'],
	'GET /api/mail/presets': ['state'],
	'GET /api/google/status': ['state'],
	'GET /api/search/reranker/capability': ['state'],
	'GET /api/inbox/notification-prefs': ['names', 'address'],
	'GET /api/api-profiles': ['task', 'address', 'host'],
	'GET /api/backups': ['state'],
	'GET /api/backups/schedule': ['state'],
	'GET /api/migration/preview': ['state'],
};

const HTTP_METHOD = /^(GET|HEAD|POST|PUT|PATCH|DELETE) /;

/**
 * The route a row names, once (U-306 B1(a)): the method with the concrete path when the action
 * is a route and the target its path, else the action with the target after it. A target that is
 * not a path (an http_request's host, a store) is not a second copy of the route, so it stays.
 */
export function routeText(action: string, target: string | null): string {
	const method = HTTP_METHOD.exec(action)?.[1];
	if (method !== undefined && target !== null && target.startsWith('/')) return `${method} ${target}`;
	return target === null || target === '' ? action : `${action} · ${target}`;
}

/** The action the engine writes for each read of a bulk run a person with delegated access planned. */
export const BULK_READ_ACTION = 'bulk:read';

/**
 * The word of a bulk run's read, by the GraphQL form its row names, each saying all the form
 * returns (shopify-graphql.ts, a fixed document or one built per call): `POST <host><path> <form> <value>`. A REST read (`GET <host><path>`)
 * gets none: its row cannot tell a list page from one record (the query is not kept), and only
 * its path says what kind of record was read, so it keeps its route.
 */
const BULK_READ_WORDS: Readonly<Record<string, string>> = {
	shopify_product_read: 'access_trail.bulk_read.product',
	shopify_media_read: 'access_trail.bulk_read.media',
	shopify_products_list: 'access_trail.bulk_read.products_list',
	shopify_media_list: 'access_trail.bulk_read.media_list',
	shopify_metafield_definition: 'access_trail.bulk_read.metafield_definition',
	shopify_metafield_read: 'access_trail.bulk_read.metafields',
	shopify_metafield_value_read: 'access_trail.bulk_read.metafield_values',
	shopify_translation_read: 'access_trail.bulk_read.translations',
	shopify_shop_locales: 'access_trail.bulk_read.shop_locales',
	shopify_webhook_subscriptions: 'access_trail.bulk_read.webhook_subscriptions',
};

/**
 * The action of a read of the shop's public catalog before search terms are proposed: its own
 * kind, not a bulk run (`CATALOG_READ_ACTION`, shop-catalog-terms.ts). Its one form has a word.
 */
export const CATALOG_READ_ACTION = 'catalog:read';
const CATALOG_READ_WORDS: Readonly<Record<string, string>> = {
	shopify_catalog_list: 'access_trail.bulk_read.catalog',
};

/**
 * What each form's query returns, field by field, as its word says it: held against the query
 * documents themselves (`access-trail-bulk-reads.svelte.test.ts`), so a field added there turns
 * the test red until the word says it too.
 */
export const BULK_READ_FIELDS: Readonly<Record<string, readonly string[]>> = {
	shopify_product_read: ['id', 'title', 'handle', 'descriptionHtml', 'productType', 'vendor', 'status', 'tags', 'seo', 'seo.title', 'seo.description'],
	shopify_media_read: ['id', 'alt'],
	shopify_products_list: ['id'],
	shopify_media_list: ['id', 'title', 'media', 'media.id', 'media.mediaContentType'],
	shopify_metafield_definition: ['namespace', 'key', 'ownerType', 'type', 'type.name'],
	shopify_metafield_read: ['id', 'title', 'handle', 'descriptionHtml', 'productType', 'vendor', 'tags', 'seo', 'seo.title', 'seo.description', 'metafield', 'metafield.key', 'metafield.value', 'metafield.compareDigest'],
	shopify_metafield_value_read: ['id', 'title', 'handle', 'metafield', 'metafield.key', 'metafield.value', 'metafield.compareDigest'],
	shopify_translation_read: ['resourceId', 'translatableContent', 'translatableContent.key', 'translatableContent.value', 'translatableContent.digest', 'translatableContent.locale', 'translations', 'translations.key', 'translations.value', 'translations.outdated', 'translations.locale'],
	shopify_shop_locales: ['locale', 'primary', 'published'],
	shopify_webhook_subscriptions: ['id'],
	shopify_catalog_list: ['id', 'title', 'productType', 'vendor', 'status', 'isGiftCard', 'onlineStoreUrl', 'category', 'category.name'],
};

/**
 * What the view says of a bulk run's read: its word key and the host it read from, or null for a
 * row whose address did not parse (the engine then writes `<unparsed url>` in its place).
 */
export interface BulkRead { readonly key: string; readonly host: string | null }

/** What the engine writes for an address that does not parse, in place of host and path. */
const UNPARSED_URL = '<unparsed url>';

/**
 * A bulk read as its row names it, or null for a row this view does not know: then it is shown
 * by its route, as before. The path, the form and the value stay out of the line (they are the
 * technical details); the host stays, as it says which system was read.
 */
export function bulkRead(action: string, target: string | null): BulkRead | null {
	const words = action === BULK_READ_ACTION ? BULK_READ_WORDS : action === CATALOG_READ_ACTION ? CATALOG_READ_WORDS : null;
	if (words === null || target === null) return null;
	const space = target.indexOf(' ');
	if (space < 0) return null;
	const method = target.slice(0, space);
	const rest = target.slice(space + 1);
	let host: string | null;
	let form: string | undefined;
	if (rest.startsWith(`${UNPARSED_URL} `)) {
		host = null;
		form = rest.slice(UNPARSED_URL.length + 1).split(' ')[0];
	} else {
		const pieces = rest.split(' ');
		const at = pieces[0] ?? '';
		const slash = at.indexOf('/');
		host = slash < 0 ? at : at.slice(0, slash);
		if (host === '') return null;
		form = pieces[1];
	}
	const key = method === 'POST' ? words[form ?? ''] : undefined;
	return key === undefined ? null : { key, host };
}
