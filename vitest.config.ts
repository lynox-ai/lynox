import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { ONLINE_TESTS_GLOB, onlineTestsSkipReason } from './scripts/vitest-online-opt-in.js';
import { rejectSvelteModules } from './scripts/vitest-node-project-guard.js';

// Printed, not silent: a run that leaves the online tests out says so and says how to include them.
const onlineSkip = onlineTestsSkipReason(process.env);
if (onlineSkip !== null) console.log(onlineSkip);

const EXCLUDE = [...configDefaults.exclude, ...(onlineSkip !== null ? [ONLINE_TESTS_GLOB] : [])];

/** Tests that drive a Svelte 5 rune module (`*.svelte.ts`, e.g. the chat store). */
const BROWSER_COMPILE_TESTS = 'packages/*/src/**/*.svelte.test.ts';

// What both projects run with. Spelled out per project rather than inherited with
// `extends: true`, which loads this file again for every project and so runs the root
// `globalSetup` once per project: its temp-root accounting nests and its count goes wrong.
const SHARED = { testTimeout: 10_000, pool: 'forks' as const };

// Before every test file in both projects: a worker whose home is not this run's own refuses to
// run, so no test opens the machine's real `~/.lynox` (`scripts/test-run-home.ts`).
const HOME_GUARD = './scripts/vitest-home-guard.ts';

// Before every test in the node project: the restore lock is freed. A restore or import that
// succeeds holds it until the process exits, which a test worker does not do between cases.
const RESTORE_LOCK_RESET = './scripts/vitest-restore-lock-reset.ts';

export default defineConfig({
  test: {
    // Runs once per run, here at the root: the projects below do not inherit it.
    globalSetup: ['./scripts/vitest-global-setup.ts'],
    // Two forks for the whole run, both projects together. Left unset, vitest starts one fork per
    // core but one, and a machine running several suites fills up. It stays here at the root:
    // a project's own value wins over `--maxWorkers`, so set per project it could not be lowered
    // or raised from the command line any more.
    maxWorkers: 2,
    projects: [
      {
        // No Svelte compiler here, so no Svelte module may load: it would not run as the browser
        // runs it. A test that reaches one, directly or through a helper, fails with a message
        // naming where such a test belongs (`packages/<package>/src/**/*.svelte.test.ts`).
        plugins: [rejectSvelteModules()],
        test: {
          ...SHARED,
          name: 'node',
          include: ['src/**/*.test.ts', 'tests/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
          exclude: [...EXCLUDE, BROWSER_COMPILE_TESTS],
          setupFiles: [HOME_GUARD, RESTORE_LOCK_RESET],
        },
      },
      {
        // The svelte compiler lets a test import a Svelte 5 rune module and drive its logic,
        // instead of matching its source text. These tests run in jsdom, which makes the svelte
        // plugin compile for the client, as the browser runs it. In the default (node) environment
        // it compiles for the server, where a `$state` list is the array it was given; in the
        // browser it is a proxy, and writes through it do not reach that array, so code that leans
        // on the two being one array passes there and fails here.
        // `svelte-compile-mode.svelte.test.ts` checks this project really compiles for the client.
        plugins: [svelte()],
        // A component that imports SvelteKit's `$app/*` can be mounted here only if those resolve;
        // outside a SvelteKit build nothing provides them, so they point at inert stubs.
        resolve: {
          // A component imports `svelte` by name, and the browser resolves that name to svelte's
          // client build. vitest's own conditions here are `node` and `development|production`, so
          // without `browser` the name resolved to the server build, where `mount` throws and
          // `untrack` only calls its function, so a read inside it is still tracked.
          // Vite merges this with vitest's list (it is not replaced); `node` stays in it, so a
          // package whose exports name `node` before `browser` still gets its node build. Svelte's
          // own `esm-env` import is resolved by Node, so its `BROWSER` flag stays false (no
          // `requestAnimationFrame` ticks).
          // `svelte-client-resolution.svelte.test.ts` checks the svelte part.
          conditions: ['browser'],
          alias: {
            '$app/forms': fileURLToPath(new URL('./scripts/vitest-app-stubs/forms.ts', import.meta.url)),
            '$app/navigation': fileURLToPath(new URL('./scripts/vitest-app-stubs/navigation.ts', import.meta.url)),
            '$app/stores': fileURLToPath(new URL('./scripts/vitest-app-stubs/stores.ts', import.meta.url)),
            // A route page imports the library as SvelteKit does.
            '$lib': fileURLToPath(new URL('./packages/web-ui/src/lib', import.meta.url)),
          },
        },
        test: {
          ...SHARED,
          name: 'browser-compile',
          include: [BROWSER_COMPILE_TESTS],
          exclude: EXCLUDE,
          environment: 'jsdom',
          setupFiles: [HOME_GUARD, './scripts/vitest-browser-compile-setup.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/core/**', 'src/tools/**', 'src/orchestrator/**', 'src/cli/**', 'src/integrations/**'],
      exclude: ['**/*.test.ts', '**/*.bench.ts'],
      thresholds: {
        lines: 65,
        functions: 60,
        branches: 50,
        statements: 65,
      },
    },
  },
});
