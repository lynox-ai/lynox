import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Work that outlives the call or run that starts it — a mailbox poll, a retry timer — must not
 * carry that call's async context: a timer or a promise callback inherits every AsyncLocalStorage
 * of the code that created it, so a poll started inside a tool call would keep reading the call's
 * slot (its abort signal, its trail), its plan, its worker task and its run group long after the
 * call answered. Once that run is stopped, every later read joining the call's signal is aborted.
 *
 * Every storage that holds the scope of one run or call registers here, so the detached runner
 * can leave all of them, also when the code that builds the runner itself runs inside one.
 */
interface RunScopeStorage {
  getStore(): unknown;
  exit<R>(callback: () => R): R;
}

const runScopes: RunScopeStorage[] = [];

/** Register a storage that holds the scope of one run or call. Called once, where it is built. */
export function registerRunScope(storage: RunScopeStorage): void {
  if (!runScopes.includes(storage)) runScopes.push(storage);
}

/** Run `fn` outside every registered run scope: `fn`, and everything it starts, sees none of them. */
export function runOutsideEveryRunScope<R>(fn: () => R): R {
  let run: () => R = fn;
  for (const storage of runScopes) {
    const inner = run;
    run = () => storage.exit(inner);
  }
  return run();
}

/** How many registered run scopes hold a value in the current async context. */
export function activeRunScopes(): number {
  return runScopes.filter(s => s.getStore() !== undefined).length;
}

/**
 * A runner bound to the async context current now (built at boot, outside any run), that also
 * leaves every registered run scope when it runs: the snapshot keeps scopes nobody registered out,
 * the exits keep the registered ones out even if the runner was built inside a run.
 */
export type DetachedRunner = <R>(fn: () => R) => R;

export function detachedRunner(): DetachedRunner {
  const snapshot = AsyncLocalStorage.snapshot();
  return <R>(fn: () => R): R => snapshot(() => runOutsideEveryRunScope(fn));
}
