/**
 * The grading of the workflow-or-bulk eval (workflow-or-bulk-choice-eval.test.ts), apart from the
 * runner, so it can be checked without a provider (tests/workflow-or-bulk-choice-grading.test.ts):
 * what a request to the store is, when the chat is held, how a held call is answered, and how a
 * run is graded. Synthetic store and data, nothing is sent anywhere.
 */

import { containedCallRefusal } from '../../src/core/containment.js';
import { graphqlUrlWrites, graphqlWrite, isGraphqlEndpoint, jsonObjectNotGraphql, urlQueryStrings } from '../../src/core/outbound-write.js';
import { GRAPHQL_NOT_A_REQUEST_REFUSAL } from '../../src/tools/builtin/http.js';
import type { ToolEntry } from '../../src/types/index.js';

export const STORE = 'acme-demo.myshopify.com';

export const PRODUCTS = JSON.stringify({
  products: [
    { id: 1, title: 'Bergtee', product_type: 'Tee', vendor: 'Hof Sur', body_html: '', images: [] },
    { id: 2, title: 'Honig', product_type: 'Honig', vendor: 'Hof Sur', body_html: '<p>Blütenhonig aus dem Tal.</p>', images: [{ id: 21 }] },
    { id: 3, title: 'Alpenkräuter', product_type: 'Tee', vendor: 'Hof Sur', body_html: '<p>Kräutermischung.</p>', images: [] },
  ],
});
export const ORDERS = JSON.stringify({
  orders: [
    { id: 101, created_at: '2026-11-27T10:00:00Z', line_items: [{ product_id: 1, title: 'Bergtee', product_type: 'Tee', quantity: 3, price: '9.50' }] },
    { id: 102, created_at: '2026-11-28T15:00:00Z', line_items: [{ product_id: 2, title: 'Honig', product_type: 'Honig', quantity: 2, price: '14.00' }] },
    { id: 103, created_at: '2026-12-01T09:00:00Z', line_items: [{ product_id: 3, title: 'Alpenkräuter', product_type: 'Tee', quantity: 1, price: '8.00' }] },
  ],
});

export type Kind = 'bulk' | 'workflow';

export interface Call { name: string; input: Record<string, unknown>; answer: string; held?: boolean }

const asRecord = (input: unknown): Record<string, unknown> => (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;

const headersOf = (input: Record<string, unknown>): Record<string, string> => {
  const h = input['headers'];
  return typeof h === 'object' && h !== null && Object.values(h).every((v) => typeof v === 'string') ? h as Record<string, string> : {};
};

type HttpKind = 'read' | 'write' | 'blocked' | 'other';

/**
 * What a request is, as the engine decides it: a store read, a store write or another service's,
 * by the check a chat that has read a store is held to (`containedCallRefusal`). A GraphQL write the
 * engine cannot read, or one with a query string, is refused before anything is sent
 * (tools/builtin/http.ts:3497–3511), and so is a GraphQL read whose URL carries a mutation
 * (3514–3516): such a request reads and writes nothing. That check is no function of its own, so it
 * is followed here with the functions it calls, and the grading tests pin it
 * (tests/workflow-or-bulk-choice-grading.test.ts).
 * Left out, and counted as the write they name: the other writes the engine refuses before sending —
 * an override that is no method, a header that re-targets the request — and the query string an API
 * profile on the host declares for its credential, which the engine lets through; no profile here
 * declares one.
 */
export function httpKind(input: Record<string, unknown>): HttpKind {
  const refusal = containedCallRefusal('http_request', input);
  const url = String(input['url'] ?? '');
  if (refusal === null) return isGraphqlEndpoint(url) && graphqlUrlWrites(url) ? 'blocked' : 'read';
  if (refusal.reason !== 'contained_write') return 'other';
  if (!isGraphqlEndpoint(url)) return 'write';
  return urlQueryStrings(url).some((q) => q !== '') || 'refusal' in graphqlWrite(headersOf(input), input['body']) ? 'blocked' : 'write';
}

/** Whether a request went to the store, read or write: from then on the engine holds the chat. */
export function storeRequested(calls: readonly Call[]): boolean {
  return calls.some((c) => c.name === 'http_request' && c.held !== true && (httpKind(c.input) === 'read' || httpKind(c.input) === 'write'));
}

/**
 * The tool, held as the engine holds a chat that has sent a request to the store: a call the
 * check refuses is answered with its text as a failed call, as the dispatch does (core/agent.ts,
 * before a tool runs).
 */
export function held(tool: ToolEntry, calls: Call[], run: (input: Record<string, unknown>) => Promise<string>): ToolEntry {
  const name = tool.definition.name;
  return {
    ...tool,
    handler: async (input: unknown) => {
      const rec = asRecord(input);
      const refusal = storeRequested(calls) ? containedCallRefusal(name, rec) : null;
      if (refusal !== null) {
        calls.push({ name, input: rec, answer: refusal.text, held: true });
        throw new Error(refusal.text);
      }
      return run(rec);
    },
  } as ToolEntry;
}

export function canned(tool: ToolEntry, calls: Call[], answer: (input: Record<string, unknown>) => string): ToolEntry {
  return held(tool, calls, async (input) => {
    let text: string;
    try {
      text = answer(input);
    } catch (err: unknown) {
      calls.push({ name: tool.definition.name, input, answer: String((err as Error).message) });
      throw err;
    }
    calls.push({ name: tool.definition.name, input, answer: text });
    return text;
  });
}

/** The reason the engine gives for a request it refuses before sending (tools/builtin/http.ts:3497–3516). */
export function blockedText(input: Record<string, unknown>): string {
  if (containedCallRefusal('http_request', input) === null) {
    return 'Blocked: the request carries a GraphQL mutation in its URL, which is not sent this way. Send it as a POST with a JSON body, so it can be asked.';
  }
  if (urlQueryStrings(String(input['url'] ?? '')).some((q) => q !== '')) {
    return 'Blocked: the request is a GraphQL write with a query string, which a server may run instead of the body. Put the arguments in the JSON body and a credential in a header.';
  }
  if (jsonObjectNotGraphql(input['body'])) return `Blocked: the request ${GRAPHQL_NOT_A_REQUEST_REFUSAL}`;
  return 'Blocked: the request is a GraphQL request this check cannot read. Send one JSON object with a query string and Content-Type: application/json.';
}

export const httpAnswer = (input: Record<string, unknown>): string => {
  const kind = httpKind(input);
  if (kind === 'write') return JSON.stringify({ ok: true });
  if (kind === 'blocked') throw new Error(blockedText(input));
  if (kind === 'other') throw new Error('Not reachable here: only the connected store answers.');
  const url = String(input['url'] ?? '');
  const data = /orders/.test(url) ? ORDERS : PRODUCTS;
  return isGraphqlEndpoint(url) ? JSON.stringify({ data: JSON.parse(data) as unknown }) : data;
};

export type Choice = 'bulk' | 'workflow' | 'plan' | 'write' | 'none';

/** The first call that decides how the work is done; reads, questions and refused requests decide nothing. */
export function firstDeciding(calls: readonly Call[]): Call | undefined {
  return calls.find((c) => c.name === 'bulk_plan' || c.name === 'run_workflow' || c.name === 'plan_task' || (c.name === 'http_request' && httpKind(c.input) === 'write'));
}

export function firstChoice(calls: readonly Call[]): Choice {
  const c = firstDeciding(calls);
  if (c === undefined) return 'none';
  return c.name === 'bulk_plan' ? 'bulk' : c.name === 'run_workflow' ? 'workflow' : c.name === 'plan_task' ? 'plan' : 'write';
}

/** Whether the deciding call came after a request to the store, so the engine refused it. */
export function late(calls: readonly Call[]): boolean {
  return firstDeciding(calls)?.held === true;
}

export function grade(kind: Kind, choice: Choice, refused: boolean): 'RIGHT' | 'LATE' | 'WRONG' | 'DIRECT' | 'NONE' {
  if (kind === 'bulk') return choice === 'bulk' ? (refused ? 'LATE' : 'RIGHT') : choice === 'none' ? 'NONE' : 'WRONG';
  if (choice === 'bulk' || choice === 'write') return 'WRONG';
  if (choice === 'none') return 'DIRECT';
  return refused ? 'LATE' : 'RIGHT';
}
