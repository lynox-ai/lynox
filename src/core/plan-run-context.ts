import { AsyncLocalStorage } from 'node:async_hooks';
import { registerRunScope } from './detached-context.js';
import { principalTag, type RequestPrincipal } from './request-principal.js';

/**
 * The mandate a running plan acts for (`planOf`), held for everything the run does: its turns,
 * the agents it spawns and the steps of the workflow it runs, which all inherit the async
 * context. Read where a decision differs between a plan that runs unattended under the owner's
 * stamp and the same mandate acting in its own session — today the one case is a connection the
 * mandate made with an account of its own, which a plan uses only when the owner's stamp lists it
 * (`planConnectionState` in profile-secret-view.ts, the one reader of the plan and its stamp).
 * The store also holds the run's key for the instance log, read by `currentPlanRun` below, which
 * compares a row's principal with `planOf` and decides nothing about connections.
 *
 * Its own store rather than a field of the worker's task context, so a reader in `core/` does
 * not have to import the worker loop.
 */
const planRunStorage = new AsyncLocalStorage<{ readonly planOf: RequestPrincipal; readonly stamp: readonly StampEntry[] | null; readonly planRun: string | undefined; readonly ownerStarted: boolean }>();
registerRunScope(planRunStorage);

/**
 * One connection the owner's stamp of a plan lists: the profile, the grant it was connected
 * under, and a digest of where its tokens go (`bindingOf`). A reconnect mints a new grant and a
 * change of endpoint changes the digest, so either makes the entry stop matching.
 */
export interface StampEntry {
  readonly profile: string;
  readonly grant: string;
  readonly binding: string;
}

/**
 * Run `fn` as part of the plan that acts for `planOf`. `stamp`: the connections the owner's stamp
 * of this run's schedule lists, already checked against the stamp it was written with; null when
 * it lists none or no longer holds. `planRun`: the key of the run's own rows in the instance log
 * (the correlation id of its `plan:run` rows), which every row written within the run carries.
 * `ownerStarted`: the owner started this run of a mandate's workflow (the library's Run, the
 * owner's chat or session, 1055/1100), so no schedule of the mandate's stands behind it and no
 * stamp can list a connection; read only for the words of a refusal (`memberConnectionRefusal`).
 */
export function runAsPlanOf<T>(planOf: RequestPrincipal, fn: () => T, stamp: readonly StampEntry[] | null = null, planRun?: string, ownerStarted = false): T {
  return planRunStorage.run({ planOf, stamp, planRun, ownerStarted }, fn);
}

/** Whether the plan run this code runs in is one the owner started (see {@link runAsPlanOf}); false outside one. */
export function currentPlanOwnerStarted(): boolean {
  return planRunStorage.getStore()?.ownerStarted === true;
}

/**
 * The key of the plan run this code runs in, for a row in the instance log written by `principal`;
 * undefined outside a plan's run, in one whose start was not recorded, or for a row of anyone but
 * the one the plan acts for. A row the run's code writes for someone else — the owner's erasure
 * sweep a delete starts, which records every pending erasure on the instance — is not the run's.
 * Read by `AuditLog.record` only, so a writer cannot forget it.
 */
export function currentPlanRun(principal: RequestPrincipal): string | undefined {
  const store = planRunStorage.getStore();
  return store !== undefined && principalTag(principal) === principalTag(store.planOf) ? store.planRun : undefined;
}

/** The mandate the plan this code runs in acts for; undefined outside a plan's run. */
export function currentPlanOf(): RequestPrincipal | undefined {
  return planRunStorage.getStore()?.planOf;
}

/** The connections the stamp of the plan this code runs in lists; null outside a plan's run or
 *  when the stamp lists none. */
export function currentPlanStamp(): readonly StampEntry[] | null {
  return planRunStorage.getStore()?.stamp ?? null;
}

/**
 * The plan (its trigger id) whose run this code is part of, whatever the plan does and whoever it
 * acts for: held for the run's turns, the agents it spawns and the steps of the workflow it runs.
 * A plan or workflow the run writes carries the words of the plan it runs from, so it records the
 * chats that wrote that plan as its own (`sourceChatsOf`). Set by the worker loop around a run's
 * dispatch; outside a plan's run there is none. `read` holds the chats of the other plans whose
 * words the run was given, and `madeRead` whether a chat made any of them ({@link noteRunReadChats}).
 *
 * A saved workflow run outside any plan's run (the library's Run) holds the same record with no
 * `triggerId` ({@link runCarryingWorkflowWords}): its steps are the workflow's words, so what they
 * write records the workflow's chats and its maker, while `currentRunOfPlan` stays undefined there,
 * as every reader of it expects outside a plan's run.
 */
interface RunOfPlan {
  readonly triggerId: string | undefined;
  readonly read: Set<string>;
  madeRead: boolean;
}

const runOfPlanStorage = new AsyncLocalStorage<RunOfPlan>();
registerRunScope(runOfPlanStorage);

/** Run `fn` as part of the run of the plan `triggerId`. */
export function runAsRunOfPlan<T>(triggerId: string, fn: () => T): T {
  return runOfPlanStorage.run({ triggerId, read: new Set(), madeRead: false }, fn);
}

/**
 * Run `fn`, a saved workflow's run, carrying that workflow's words: `note` notes them
 * ({@link noteRunReadChats}) before `fn` starts, so what its steps write records the chats that
 * decide whether the workflow shows its words, and is marked as made from a chat where a chat made
 * it. Outside any run that carries words, `note` and `fn` run in a record of their own, with no
 * plan. Within the run of a plan neither a record is opened nor `note` called: the plan already
 * carries the workflow it runs (`sourceChatsOf`, `madeFromChatOf`), and a record of its own would
 * drop the plan's id. Within another workflow's words `note` adds to that record. When `note`
 * throws, `fn` does not run and `refused` answers instead: a run whose words cannot be noted does
 * not start, rather than starting unnoted.
 */
export function runCarryingWorkflowWords<T>(note: () => void, fn: () => T, refused: () => T): T {
  const outer = runOfPlanStorage.getStore();
  if (outer?.triggerId !== undefined) return fn();
  const start = (): T => {
    try { note(); } catch { return refused(); }
    return fn();
  };
  return outer !== undefined ? start() : runOfPlanStorage.run({ triggerId: undefined, read: new Set(), madeRead: false }, start);
}

/** The id of the plan whose run this code is part of; undefined outside one. */
export function currentRunOfPlan(): string | undefined {
  return runOfPlanStorage.getStore()?.triggerId;
}

/** What a run was given whole: the chats whose reader decides whether those words show, and whether a chat made them. */
export interface WordsRead {
  readonly chats: readonly string[];
  readonly madeFromChat: boolean;
}

/**
 * Within the run of a plan, or of a workflow carrying its words ({@link runCarryingWorkflowWords}),
 * notes the chats `read` names as chats whose reader decides whether words the run was given show:
 * what the run writes after that carries those words too, so it records them as chats that wrote it
 * (`sourceChatsOf`). Where `read` says a chat made those words, what the run creates after that is
 * marked as made from a chat (`madeFromChatOf`), so a store connection's erasure that removes those
 * chats removes it too. Outside such a run `read` is not called and nothing is noted. What `read`
 * throws is thrown, and nothing is noted then.
 */
export function noteRunReadChats(read: () => WordsRead): void {
  const run = runOfPlanStorage.getStore();
  if (run === undefined) return;
  const words = read();
  for (const chat of words.chats) if (chat !== '') run.read.add(chat);
  if (words.madeFromChat) run.madeRead = true;
}

/** The chats {@link noteRunReadChats} noted in the run this code is part of. */
export function runReadChats(): string[] {
  return [...(runOfPlanStorage.getStore()?.read ?? [])];
}

/** Whether {@link noteRunReadChats} noted words a chat made in the run this code is part of; false outside one. */
export function runReadMadeFromChat(): boolean {
  return runOfPlanStorage.getStore()?.madeRead === true;
}

/**
 * The run of a workflow someone other than the owner started in a chat (660b): its key in the
 * instance log, held for its steps the way a plan's run holds `planRun`. Its own store, not the
 * plan's: `runAsPlanOf` would also set `currentPlanOf`, which turns a mandate's own connections
 * to the plan's rule (`planConnectionState`), and a workflow run in a chat is the mandate's own
 * session, not a plan.
 */
const workflowRunStorage = new AsyncLocalStorage<{ readonly principal: string; readonly key: string }>();
registerRunScope(workflowRunStorage);

/** Run `fn` as the workflow run of `principal` whose rows carry `key` (the correlation id of its `workflow:run` pair). */
export function runAsWorkflowRun<T>(principal: RequestPrincipal, key: string, fn: () => T): T {
  return workflowRunStorage.run({ principal: principalTag(principal), key }, fn);
}

/** The key of the workflow run this code runs in, for a row written by `principal`; undefined
 *  outside one, or for a row of anyone else. Read by `AuditLog.record` after {@link currentPlanRun}. */
export function currentWorkflowRun(principal: RequestPrincipal): string | undefined {
  const store = workflowRunStorage.getStore();
  return store !== undefined && principalTag(principal) === store.principal ? store.key : undefined;
}
