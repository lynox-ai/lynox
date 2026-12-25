import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// The reason a question was closed travels to the page as the 410's `code`, and the page says a
// sentence for each code it knows. The two lists live in two packages: the engine's answer
// route (`CLOSED_PROMPT_MESSAGE`, one entry per `PromptClosedReason`) and the page's record of
// codes (`CODES` in the web UI). A code the page does not know falls back to the bare "expired"
// sentence, so the two lists are compared here, read from their sources.

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The keys of the object literal that starts right after `head`, up to its closing `};`. */
function keysAfter(source: string, head: string): string[] {
  const start = source.indexOf(head);
  expect(start, `${head} is in the source`).toBeGreaterThanOrEqual(0);
  const body = source.slice(start + head.length, source.indexOf('};', start));
  return [...body.matchAll(/(?:^|[\s,{])([a-z_]+):\s*(?:true|'|")/g)].map((m) => m[1]!).sort();
}

describe('the codes of a closed question', () => {
  const engine = keysAfter(read('./http-api.ts'), 'const CLOSED_PROMPT_MESSAGE: Readonly<Record<PromptClosedReason, string>> = {');
  const page = keysAfter(read('../../packages/web-ui/src/lib/stores/closed-question.ts'), 'export const CODES: Readonly<Record<ClosedCode, true>> = {');
  const store = read('../core/prompt-store.ts');
  const union = store.slice(store.indexOf('export type PromptClosedReason ='), store.indexOf(';', store.indexOf('export type PromptClosedReason =')));
  const reasons = [...union.matchAll(/\| '([a-z_]+)'/g)].map((m) => m[1]!).sort();

  it('the answer route names every reason the prompt store knows, and only those', () => {
    expect(reasons.length, 'the reasons were read').toBeGreaterThan(10);
    expect(engine).toEqual(reasons);
  });

  it('the page knows every code the answer route sends, and no other', () => {
    expect(page).toEqual(engine);
  });

  it('both lists carry the two codes of a lost run', () => {
    for (const code of ['run_lost_scheduled', 'run_lost_one_shot']) {
      expect(engine, code).toContain(code);
      expect(page, code).toContain(code);
    }
  });
});
