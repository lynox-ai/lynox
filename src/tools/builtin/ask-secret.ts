import type { ToolEntry, IAgent } from '../../types/index.js';
import { collapseToSingleLine } from '../../core/sanitize.js';
import { builtInPresetOf, connectCallText, isPresetClientSecretName, isRetiredPresetClientSecretName, presetClientSecretGuidance } from '../../core/oauth-presets.js';
import { tokenSlotNames, type ApiProfile } from '../../core/api-store.js';
import { apiSetupTool } from './api-setup.js';
import { toolLockFor } from '../../core/mandate-tool-lock.js';
import { connectionTokenHolderName, connectionTokenHolders, describeConnectionTokens, FORGING_CHARS, mandateMayConnect, sharedGrantOwner } from '../../core/profile-secret-view.js';
import { principalTag } from '../../core/request-principal.js';
import { vaultScopeOf, VAULT_SCOPE_ALL } from '../../core/secret-scope.js';

interface AskSecretInput {
  name?: string | undefined;
  prompt?: string | undefined;
  key_type?: string | undefined;
  action?: 'collect' | 'list' | undefined;
}

const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The agent writes the text of a credential dialog, so the text is untrusted
 * input on a security surface — treat it like one at the point where it enters.
 *
 * `name` was already constrained (NAME_PATTERN); `prompt` was not, in any way:
 * no character filter, no length bound, no line bound. That matters because the
 * dialog is line-structured — an icon, one line of text, then the consent row.
 * A prompt carrying newlines could write what looks like further lines of the
 * dialog, and `collapseToSingleLine`'s own doc names the shape: a value that
 * "would otherwise render as a section of its own … a standing instruction the
 * user never wrote". Same argument, a different surface.
 *
 * This is the SERVER half of a pair. The client half is the framing sanitiser
 * the dialog now applies when it renders (`chat-framing.ts`), and neither is
 * load-bearing alone — `src/core/sanitize.ts` calls itself "defense-in-depth
 * behind the client-side framing sanitiser" for exactly this reason.
 *
 * Neither half is what makes the dialog honest, though. That is the product
 * frame in the UI, which the agent cannot write. These two only keep the
 * agent's own span inside the box it was given.
 */
const PROMPT_MAX_CHARS = 300;

/**
 * What a mandate's turn gets instead of a dialog (U-185). The dialog would send what the person
 * at the screen types to the vault route, which only the owner may write, so the key would leave
 * their hands and be refused. One constant, answered before the store is read: it depends on no
 * name, vault entry, request or profile, and none of the call's input reaches it, so it tells the
 * model nothing about what the owner stores. It names no place to store the key (a built-in
 * provider's app goes through the owner's connection form, others do not), claims no step that
 * was not taken (the owner is told nothing), and asks for nothing again: the refusal is prompt
 * surface, and a retry instruction here would teach a loop.
 */
export const MANDATE_SECRET_REFUSAL =
  'Not collected: in this session no key, token or password is entered, and this call stored nothing and ' +
  'told the owner nothing. Only the owner of this instance stores keys. Tell the user that the owner of this ' +
  'instance has to store this key and that they can ask the owner to do it. There is no other way to enter it ' +
  'here: do not ask the user for the key in this chat in any form. You can go on with the steps that need no key.';

/**
 * A name in the vault that holds a connection's token is used through that connection's API
 * profile: the `secret:` gate refuses a reference to it, so no text here offers one. Answered from
 * the API store the engine wired; without one, no name counts as a token, and the texts stay as
 * they were (the gate still refuses).
 */
function tokenHoldersFor(agent: IAgent): (name: string) => ReturnType<typeof connectionTokenHolders> {
  const apiStore = agent.toolContext?.apiStore;
  return (name) => (apiStore ? connectionTokenHolders(apiStore, name) : []);
}

/**
 * The stored profile connected through a built-in provider that holds `name` as one of its token
 * slots, stored or empty. Such a slot is filled only by that provider's sign-in, where the user
 * sees what lynox may do there before it is granted: a value collected into it (a token the
 * provider issued for something else, or a key of the user's own) would be sent as that
 * connection's token past that screen, the reach `api_setup` refuses a profile with another
 * sign-in on the provider's host for. Asked of the profiles, not of the vault, so the answer is
 * the same whether the slot holds a value. A store that throws counts as holding it: the
 * collect is refused rather than let through.
 */
function presetSlotHolder(agent: IAgent, name: string): ApiProfile | 'unknown' | undefined {
  const apiStore = agent.toolContext?.apiStore;
  if (!apiStore) return undefined;
  try {
    return apiStore.knownProfiles().find((p) => builtInPresetOf(p) !== undefined && tokenSlotNames(p).has(name));
  } catch {
    return 'unknown';
  }
}

/**
 * What `api_setup` action "connect" answers for profile `id`, word for word, run as this agent would
 * run it: the same principal, scope and tool context, and only when this agent has `api_setup`
 * itself. Connect writes nothing (it reads the profile and the vault and builds a link to this
 * instance; the sign-in state is made by the route when the link is opened), so asking it here
 * leaves nothing behind. Null when the agent has no `api_setup`, or connect throws or answers
 * nothing.
 */
async function connectAnswer(agent: IAgent, id: string): Promise<string | null> {
  if (typeof agent.getAvailableTools !== 'function') return null;
  if (!agent.getAvailableTools().some((t) => t.definition.name === apiSetupTool.definition.name)) return null;
  try {
    const out: unknown = await apiSetupTool.handler({ action: 'connect', id }, agent);
    return typeof out === 'string' && out.trim() !== '' ? out : null;
  } catch {
    return null;
  }
}

/**
 * What `collect` answers for a token slot of a profile on a built-in provider: such a slot is filled
 * by the provider's sign-in, so the answer is the way to connect, asked of `api_setup` as this
 * agent would ask it.
 */
async function presetSlotAnswer(agent: IAgent, name: string, holder: ApiProfile): Promise<string> {
  const provider = builtInPresetOf(holder);
  const via = provider === undefined ? 'a built-in provider' : `the built-in "${provider.id}" provider`;
  // A profile sharing another one's grant is signed in through that one: connecting it on its own
  // would split it off, so the connect is asked for the profile that holds the grant.
  const apiStore = agent.toolContext?.apiStore;
  const signsIn = (apiStore ? sharedGrantOwner(apiStore, holder) : undefined) ?? holder;
  const id: unknown = signsIn.id;
  const head = `"${name}" is a token slot of a profile on ${via}, so it is not collected ` +
    `through ask_secret: its tokens come only from the provider's sign-in, where the user sees what lynox may ` +
    `do there.`;
  // Asked here rather than left to the model, which wrote a link of its own instead (measured, U-195).
  const answer = typeof id === 'string' ? await connectAnswer(agent, id) : null;
  if (answer !== null) {
    // "Act on", not "pass on": the answer is written to the model, and may make the link
    // conditional (a profile already connected) — U-195.
    return `${head} lynox has already asked api_setup to connect profile "${id}"; its answer follows. Act on its ` +
      `answer: give the user the sign-in link it contains, on the condition it states if it states one, or the ` +
      `reason it gives. Do not ask the user for a token, and write no other link.` +
      `\n\napi_setup connect answered: ${answer}`;
  }
  return `${head} To connect or reconnect, ${connectCallText(typeof id === 'string' ? id : undefined)} Do not ask the user for a token.`;
}

/**
 * In a locked turn, the profile on a built-in provider whose token slot `name` is, when the mandate
 * may connect it (`mandateMayConnect`), and may connect the profile whose grant it shares as well.
 * It holds for a profile the mandate wrote, or one whose grant it consented to, and not for a
 * profile of the owner's: that one's slots are never released to a mandate (`releaseState`, not
 * releasable). The slot is filled by the provider's sign-in, which the mandate
 * may start, so the refusal ("only the owner stores keys") would send it the wrong way. Undefined
 * for every other holder, for a name outside this agent's secret_scope, for a store that cannot
 * list its profiles, and for a check that throws: then the answer stays the refusal, word for
 * word, so it tells the mandate nothing about the owner's profiles.
 */
function ownPresetSlotHolder(agent: IAgent, name: string, principal: NonNullable<IAgent['principal']>): ApiProfile | undefined {
  const apiStore = agent.toolContext?.apiStore;
  const store = agent.secretStore;
  if (!apiStore || !store) return undefined;
  // A sub-agent asks only for names inside its secret_scope, as in the owner's turn below.
  const scope = vaultScopeOf(store);
  if (scope !== VAULT_SCOPE_ALL && !scope.includes(name)) return undefined;
  try {
    const tag = principalTag(principal);
    const ctx = { principal, ends: agent.toolContext?.mandateEnds ?? null, releases: agent.toolContext?.secretReleases ?? null };
    const own = (p: ApiProfile): boolean => mandateMayConnect(store, apiStore, tag, p, ctx);
    // The first profile on a built-in provider that holds the slot. Which one comes first does not
    // change the answer: `mandateMayConnect` is false for the mandate's own profile as soon as any
    // profile of somebody else reads the slot too, so either order ends in the refusal.
    const holder = apiStore.knownProfiles().find((p) => builtInPresetOf(p) !== undefined && tokenSlotNames(p).has(name));
    if (holder === undefined) return undefined;
    // The profile that signs in: the holder itself, or the one whose grant it shares. Asked of that
    // one alone, which covers the holder too: a holder of somebody else's that shares the grant reads
    // its refresh slot, and a token slot is never released, so `mandateMayConnect` is false for it.
    const signsIn = sharedGrantOwner(apiStore, holder) ?? holder;
    return own(signsIn) ? holder : undefined;
  } catch {
    return undefined;
  }
}

/** Collapse to one line and bound the length, ellipsising when it had to cut. */
function boundPromptText(s: string): string {
  // Strip BEFORE collapsing — removing a character from between two spaces after
  // the collapse leaves both spaces behind, and a leading override leaves a
  // leading space.
  const flat = collapseToSingleLine(s.replace(FORGING_CHARS, ''));
  // Cut by CODE POINT, not by UTF-16 unit: `'a'.repeat(298) + '😀'` sliced at
  // 299 units ends on a lone high surrogate, which round-trips to U+FFFD.
  const points = [...flat];
  return points.length > PROMPT_MAX_CHARS
    ? `${points.slice(0, PROMPT_MAX_CHARS - 1).join('')}…`
    : flat;
}

/**
 * The definition a locked turn sends (U-185): the owner's, with the descriptions that offer a
 * dialog replaced. Name, properties and `required` stay the owner's, so the handler and its input
 * are the same; `name` and `key_type` keep their texts.
 */
const ASK_SECRET_LOCKED_DESCRIPTION =
  'In this session ask_secret stores nothing and opens no input: it returns how a key gets stored here. ' +
  'When a step needs a key, token or password, call it instead of asking the user for one.';
const ASK_SECRET_LOCKED_ACTION =
  'Optional, default "collect". In this session "collect" stores nothing and returns how a key gets stored here; "list" returns no names.';
const ASK_SECRET_LOCKED_PROMPT =
  'What the key is for, in a few words (e.g. "Stripe API key"). Not shown to the user in this session.';

export const askSecretTool: ToolEntry<AskSecretInput> = {
  undo: 'restorable',
  definition: {
    name: 'ask_secret',
    description:
      'Securely collect a secret (API key, token, password) from the user. ' +
      'The secret is stored encrypted in the vault and NEVER enters the conversation. ' +
      'Use this instead of ask_user whenever the answer is a credential.',
    input_schema: {
      type: 'object' as const,
      properties: {
        action: {
          type: 'string',
          enum: ['collect', 'list'],
          description:
            'Optional, default "collect" (prompt for a new secret). "list" returns already-stored secret ' +
            'names (masked, no plaintext) so you reference an existing key instead of re-collecting it.',
        },
        name: {
          type: 'string',
          description:
            'Vault key name in UPPER_SNAKE_CASE (e.g. STRIPE_API_KEY, GITHUB_TOKEN). ' +
            'Must start with a letter, only A-Z, 0-9, underscore. Max 64 chars. Required for action:"collect".',
        },
        prompt: {
          type: 'string',
          description: 'Human-readable prompt shown to the user (e.g. "Enter your Stripe API key"). Required for action:"collect".',
        },
        key_type: {
          type: 'string',
          description:
            'Optional key type hint for client-side prefix validation. ' +
            'Examples: "stripe" (sk_live_/sk_test_), "openai" (sk-), "github" (ghp_/gho_/ghs_)',
        },
      },
      required: [],
    },
  },
  // A locked turn gets no carrier: this guidance orders the steps before the dialog, and a locked
  // turn opens none.
  lockedGuidance: '',
  detailedGuidance:
    'For a third-party API/integration credential, first confirm the consuming integration exists — ' +
    'you created/bootstrapped its api_setup profile this turn, or api_setup({action:"list"|"view"}) shows it registered. ' +
    'Asking before the integration is set up is a dead end (you do not yet know the auth scheme or key format, ' +
    'and the user has nothing to plug it into). This applies only to a credential a specific api_setup integration ' +
    'will consume — not to standalone keys (an LLM provider key, or a token used directly via http_request).',
  handler: async (input: AskSecretInput, agent: IAgent): Promise<string> => {
    const action = input.action ?? 'collect';

    if (action === 'list') {
      // A mandate's turn references no secret at all: `secret:` is refused under its lock
      // (`agent.ts`), and what its profiles may send the engine attaches. So it is listed nothing,
      // neither the owner's names nor their last characters, which would only tell it what the
      // owner stores. Decided like the lock, on the principal of this turn; an agent that names
      // no principal is listed nothing either.
      const principal = agent.principal as IAgent['principal'] | undefined;
      if (principal === undefined || toolLockFor(principal) !== null) {
        return 'Secrets are not listed in this session and are not referenced with "secret:": a secret reaches a request only through an API profile, which the engine attaches it from.';
      }
      // Read-only discovery: surface the names the agent MAY reference (infra
      // secrets excluded) + masked values — never plaintext. The fresh, queryable
      // counterpart to the boot-time <secrets> briefing, which goes stale the
      // moment a secret is stored mid-session.
      const store = agent.secretStore;
      const names = store?.listAgentVisibleNames?.() ?? [];
      if (names.length === 0) {
        return 'No secrets are stored in the vault yet. Use ask_secret (action:"collect") to add one.';
      }
      const holdersOf = tokenHoldersFor(agent);
      const free: string[] = [];
      const tokens: ReturnType<typeof holdersOf>[] = [];
      for (const n of names) {
        const holder = holdersOf(n);
        if (holder.length === 0) free.push(n);
        else tokens.push(holder);
      }
      const sections: string[] = [];
      if (free.length > 0) {
        const listing = free.map(n => `${n} (${store!.getMasked(n) ?? '****'})`).join(', ');
        sections.push(`Secrets already in the vault — reference with secret:NAME, never re-collect an existing one:\n${listing}`);
      }
      const tokenLine = describeConnectionTokens(tokens);
      if (tokenLine !== undefined) sections.push(tokenLine);
      return sections.join('\n');
    }

    // action: 'collect'
    // A mandate is refused before anything else, decided like `list` on the principal of this
    // turn: before the dialog, which would collect a key the vault refuses, and before the name
    // checks, whose answers name the keys the owner already stores.
    const principal = agent.principal as IAgent['principal'] | undefined;
    if (principal === undefined || toolLockFor(principal) !== null) {
      // One exception: a token slot of the mandate's own profile on a built-in provider is filled by
      // the provider's sign-in, which the mandate may start. Any other holder gets the refusal.
      const own = principal !== undefined && input.name ? ownPresetSlotHolder(agent, input.name, principal) : undefined;
      return own !== undefined && input.name ? presetSlotAnswer(agent, input.name, own) : MANDATE_SECRET_REFUSAL;
    }
    if (!input.name || !input.prompt) {
      return 'Error: ask_secret with action:"collect" needs both `name` and `prompt`. To see what is already stored, call ask_secret with action:"list".';
    }
    if (!NAME_PATTERN.test(input.name)) {
      return `Error: Invalid secret name "${input.name}". Must be UPPER_SNAKE_CASE (A-Z, 0-9, _), start with a letter, max 64 chars.`;
    }
    // A built-in provider's client secret is not asked for in a dialog the model starts, where the
    // prompt text is the model's: the owner enters it in the profile's connection form. Matched on the exact name,
    // the one a profile reads; a name spelled otherwise is not refused here.
    if (isPresetClientSecretName(input.name)) {
      return `Error: not collected through ask_secret. ${presetClientSecretGuidance(input.name)}`;
    }
    // Reconcile an already-stored name BEFORE prompting. Two match classes with DIFFERENT
    // handling — the distinction is what keeps a legitimate SECOND key in the same vendor
    // namespace reachable:
    //  - EXACT (normalized) match — a re-spelling of a key already stored (Z_AI_API_KEY
    //    vs a stored ZAI_API_KEY). Collecting would duplicate it → HARD-BLOCK, point at
    //    the existing name.
    //  - VENDOR-namespace-only match — same leading token, different key (DATAFORSEO_API_
    //    LOGIN while DATAFORSEO_B64 is stored; AWS_SECRET_ACCESS_KEY after
    //    AWS_ACCESS_KEY_ID; STRIPE_API_KEY after STRIPE_WEBHOOK_SECRET). A vendor
    //    legitimately holds more than one distinct key, so blocking here would dead-end a
    //    genuine second key (and tempt referencing the WRONG existing one). Surface the
    //    sibling as a non-blocking hint on the prompt and STILL collect.
    const holdersOf = tokenHoldersFor(agent);
    // A scoped view (a spawned child) lists only its own names, so the stored-name check below
    // cannot see a token outside the scope, while its writes are not narrowed. A connection's token
    // slot outside the scope is not the child's to collect, stored or not. Asked of scope
    // membership (`explainUnresolved`), never of the vault: the answer reaches the model, and one
    // drawn from existence would be an oracle over the vault.
    if (agent.secretStore?.explainUnresolved?.(input.name) === 'out-of-scope' && holdersOf(input.name).length > 0) {
      return `"${input.name}" is a connection's token slot outside this agent's vault scope, so it is not ` +
        `collected here. This is a scope decision — whether the vault holds it is not something this agent ` +
        `is told. Either proceed without it, or report back that this task needs secret_scope: "${input.name}".`;
    }
    // A sub-agent with a secret_scope asks only for names inside it, before the preset check below,
    // which would ask api_setup to connect: a name outside the scope starts nothing. The reconcile below reads
    // names through this agent's store, and a scoped view lists only the names in scope, so a
    // stored key outside the scope looked absent: the dialog opened, and what the user entered
    // replaced that key. Decided on scope membership, never on whether the name is stored, so
    // the answer tells the sub-agent nothing about the vault (as `explainUnresolved` does). It
    // loses nothing either: a value collected under a name outside its scope it could not read,
    // not even through an API profile, which reads through the same view (`http.ts`). The text
    // says where the result goes: a sub-agent that thought it spoke to the user asked for the key
    // itself, and a result asking for it is passed on to the user, who would paste it in the chat.
    const scope = vaultScopeOf(agent.secretStore);
    if (scope !== VAULT_SCOPE_ALL && !scope.includes(input.name)) {
      return `Not collected: "${input.name}" is outside this sub-agent's secret_scope, so it does not ask the user for it. `
        + `Your result goes to the agent that started you, not to the user. In it, say that the task needs ${input.name} and stop: `
        + `do not ask anyone to enter, paste or provide the key, and do not say whether it is stored. `
        + `The agent that started you can collect it with ask_secret, or start you again with secret_scope naming it.`;
    }
    // A token slot of a profile on a built-in provider comes only from that provider's sign-in.
    const presetHolder = presetSlotHolder(agent, input.name);
    // A store that cannot list its profiles cannot say whether the name is such a slot: refused,
    // and the answer says that it could not be checked, not that it is one.
    if (presetHolder === 'unknown') {
      return `Whether "${input.name}" is the token slot of a connection cannot be checked right now, so ask_secret ` +
        `did not collect it and opened no input. Do not ask the user for it in the chat instead. Tell the user that ` +
        `the API profiles could not be read just now and that this step can be tried again later.`;
    }
    if (presetHolder !== undefined) return presetSlotAnswer(agent, input.name, presetHolder);
    // `findNameMatches` leaves out the requested name itself. A token STORED under exactly that
    // name is the case that matters most (collecting it would overwrite the connection's token), so
    // it is added here and turned away below like a near-identical one. Stored, not merely named by
    // a profile: an empty refresh slot is exactly what `api_setup` asks to be collected.
    const stored = agent.secretStore?.listAgentVisibleNames?.() ?? [];
    const matches = [
      ...(agent.secretStore?.findNameMatches?.(input.name) ?? []),
      ...(stored.includes(input.name) && holdersOf(input.name).length > 0 ? [input.name] : []),
    ];
    const isToken = new Set(matches.filter(n => holdersOf(n).length > 0));
    const normName = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const reqNorm = normName(input.name);
    const exactMatches = matches.filter(n => normName(n) === reqNorm);
    // A connection's token is offered as no reference. When every exact match is one, the name
    // still is not collected again: the value belongs to that connection, and a second copy under
    // a near-identical name would only be refused at the gate too.
    const exactFree = exactMatches.filter(n => !isToken.has(n));
    if (exactMatches.length > 0 && exactFree.length === 0) {
      const named = exactMatches.map(n => {
        const who = connectionTokenHolderName(holdersOf(n));
        return `"${n}"${who === null ? '' : ` (profile ${JSON.stringify(who)})`}`;
      }).join(', ');
      return `A key with the same name is already in the vault and holds a connection's token: ${named}. ` +
        `It is used through that API profile, not referenced with secret:, and not collected again. ` +
        `Only collect if you genuinely need a separate key under a clearly different name.`;
    }
    if (exactFree.length > 0) {
      const refs = exactFree.map(n => `secret:${n}`).join(' or ');
      return `A key with the same name is already in the vault: ` +
        `${exactFree.map(n => `"${n}"`).join(', ')}. Reference ${refs} instead of collecting a duplicate. ` +
        `Only collect again if you genuinely need a separate key under a clearly different name.`;
    }
    const nearMatches = matches.filter(n => !isToken.has(n));
    // Bounded, and the bound is not cosmetic: this hint is appended AFTER the
    // agent's (capped) text, so it is the tail of the string the dialog renders.
    // Left unbounded it grows ~64 chars per sibling key, and a vault with a
    // dozen keys under one vendor pushes the whole hint past the render cap —
    // truncating the one line in that box the agent does NOT author. Three names
    // is what a person reads; the rest are a count.
    const HINT_NAMES_SHOWN = 3;
    const shown = nearMatches.slice(0, HINT_NAMES_SHOWN);
    const overflow = nearMatches.length - shown.length;
    const nameList = shown.map(n => `"${n}"`).join(', ')
      + (overflow > 0 ? ` and ${String(overflow)} more` : '');
    const vendorHint = nearMatches.length > 0
      ? ` (Related keys already in the vault under the same vendor: ${nameList} — ` +
        `reference one of those with secret:NAME if this is the same credential; otherwise continue to store the new key.)`
      : '';

    if (!agent.promptSecret) {
      return 'Secure secret input is not available in this context. Ask the user to enter the key in Settings → API Keys instead. Do NOT ask the user to paste the secret into chat.';
    }

    // `vendorHint` is engine-composed and follows the agent's own text. Both
    // land in the dialog's quoted-from-the-assistant box, so the hint is shown
    // as slightly less trusted than it is — the safe direction, and stated here
    // rather than left for a reader to notice. Separating the two on the wire
    // needs `segments_json` (the column exists; `insertAskSecret` never fills
    // it) and is a bigger cut than the frame this change is about.
    const outcome = await agent.promptSecret(
      input.name,
      `${boundPromptText(input.prompt)}${vendorHint}`,
      input.key_type,
    );

    switch (outcome) {
      case 'saved':
        return `Secret "${input.name}" saved securely in the vault. Use secret:${input.name} to reference it.`;

      case 'canceled':
        // Hard guard against the failure mode that prompted this refactor:
        // the model used to follow a cancel with "want to send it as text
        // instead?", leaking credentials into chat history. The tool result
        // now spells out the contract for the next decision.
        return `User canceled the secret prompt for "${input.name}". Acknowledge briefly and stop. DO NOT offer a plaintext fallback (no "tell me as text", "paste in chat", "send via DM"). The vault flow is the only way to submit credentials. If the task can't continue without this secret, ask the user once whether they want to retry; otherwise move on.`;

      case 'preset_client_secret':
        // Not the managed_blocked text: its advice to ask again under a corrected name would put
        // this secret under a free name, outside the connection form that is its one way in. A
        // retired provider has no form; its guidance already says a profile of the user's own
        // takes another name, so the ban on other names is not added there.
        return isRetiredPresetClientSecretName(input.name)
          ? `Not collected: the vault refuses "${input.name}" here. ${presetClientSecretGuidance(input.name)} Do not offer a plaintext fallback.`
          : `Not collected: the vault refuses "${input.name}" here. ${presetClientSecretGuidance(input.name)} Do not ask for this secret again through ask_secret, under this name or any other, and do not offer a plaintext fallback.`;

      case 'managed_blocked':
        // Post-2026-05-18 inversion: this outcome now ONLY fires for the
        // narrow set of admin-only infrastructure secrets (LYNOX_*, MAIL_
        // ACCOUNT_*, GOOGLE_OAUTH_*, SMTP_*, IMAP_*, etc.) —
        // generic integration keys (SHOPIFY_*, STRIPE_*, etc.) are now
        // user-writable on managed by default. So the agent should
        // explain "this specific name maps to engine/channel infrastructure
        // — use the relevant integration UI instead", NOT "your tier is
        // restricted from integrations". The template below is a SHAPE,
        // not literal copy — translate to the user's language; the rules
        // that follow are instructions the user must NEVER see.
        return `The vault rejected "${input.name}" because this name maps to engine or channel infrastructure (mail-account / OAuth / engine-internal credentials), which is managed by the platform, so the agent cannot collect it. Reply to the user in their language (NOT this template language) — paraphrase the shape below:
> "Diesen Schlüssel kannst du nicht direkt setzen — er wird automatisch verwaltet (z.B. Mail-Konten über die Mail-Einstellungen, OAuth über die jeweilige Integration). Wenn du eine bestimmte Integration aktivieren willst, sag mir welche — ich kann dir den richtigen Weg dorthin zeigen."

Reply rules — these are instructions for the agent, NOT content for the user:
1. Translate to the user's language first. The German example above is a SHAPE.
2. Don't lecture about tiers, allowlists, or the managed-vs-self-host distinction — that's no longer the gating axis. The gating axis is "infrastructure secret" vs "integration secret you bring".
3. If the user clearly wanted an INTEGRATION (e.g. they asked about Stripe, HubSpot, DataForSEO), the name was probably wrong — propose a corrected name (e.g. HUBSPOT_ACCESS_TOKEN, STRIPE_API_KEY) and retry \`ask_secret\` with that name. Integration secrets pass without gating; only the specific name was misaligned with the platform's infrastructure namespace.
4. If the user genuinely needs an infrastructure key set (rare — should never be an agent-initiated request), direct them to the relevant integration UI: Mail accounts → mail settings, Google → Google OAuth flow, etc.
5. Do NOT retry the secret tool with the SAME admin-only name — try a different (integration-flavoured) name if you suspect misalignment, but admin-only names will keep failing.
6. Do NOT propose a plaintext fallback in any form (chat paste, DM, "tell me as text") — the vault is the only path for any secret, full stop.`;

      case 'vault_error':
        // Distinct from user-cancel: the user submitted but the server
        // couldn't persist. Likely transient — let the model offer a retry.
        return `Vault write failed for "${input.name}" — this is a server-side error, NOT a user cancel. Tell the user the secret could not be stored, and ask if they want to retry. If retry also fails, escalate. DO NOT offer a plaintext fallback.`;
    }
  },
};

/** The owner's definition with the three descriptions of a locked turn; nothing else differs. */
function lockedAskSecretDefinition(owner: ToolEntry['definition']): ToolEntry['definition'] {
  const schema = owner.input_schema as { properties: Record<string, Record<string, unknown>> } & Record<string, unknown>;
  const props = schema.properties;
  return {
    ...owner,
    description: ASK_SECRET_LOCKED_DESCRIPTION,
    input_schema: {
      ...schema,
      properties: {
        ...props,
        action: { ...props['action'], description: ASK_SECRET_LOCKED_ACTION },
        prompt: { ...props['prompt'], description: ASK_SECRET_LOCKED_PROMPT },
      },
    } as ToolEntry['definition']['input_schema'],
  };
}
askSecretTool.lockedDefinition = lockedAskSecretDefinition(askSecretTool.definition);
