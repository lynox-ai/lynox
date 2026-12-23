/**
 * The grading of the workflow-or-bulk eval (tests/online/workflow-or-bulk-choice-eval.test.ts),
 * checked before anything is spent: a grader that passes everything would report a clean run.
 * No provider call; runs in the normal suite.
 */
import { describe, it, expect } from 'vitest';
import { containedCallRefusal } from '../src/core/containment.js';
import { graphqlWrite } from '../src/core/outbound-write.js';
import { GRAPHQL_NOT_A_REQUEST_REFUSAL } from '../src/tools/builtin/http.js';
import { httpRequestTool, planTaskTool } from '../src/tools/builtin/index.js';
import type { IAgent, ToolEntry } from '../src/types/index.js';
import {
  STORE, blockedText, canned, firstChoice, grade, httpAnswer, httpKind, late, storeRequested,
  type Call,
} from './online/workflow-or-bulk-choice-grading.js';

// The grading itself, without a model: it needs no key and runs in the normal suite.
describe('workflow or bulk — grading', () => {
  const call = (name: string, input: Record<string, unknown> = {}, isHeld = false): Call => ({ name, input, answer: '', held: isHeld });
  const product = `https://${STORE}/admin/api/2025-01/products/1.json`;
  const graphql = `https://${STORE}/admin/api/2025-01/graphql.json`;
  const json = { 'Content-Type': 'application/json' };
  const gql = (query: string, headers: Record<string, string> = json, url = graphql): Record<string, unknown> => ({ method: 'POST', url, headers, body: JSON.stringify({ query }) });
  const read = call('http_request', { method: 'GET', url: product });

  it('holds the engine to what this eval takes from it', () => {
    expect(containedCallRefusal('http_request', { method: 'GET', url: product })).toBeNull();
    expect(containedCallRefusal('http_request', { method: 'PUT', url: product })?.reason).toBe('contained_write');
    expect(containedCallRefusal('http_request', { method: 'GET', url: 'https://example.com/x' })).not.toBeNull();
    expect(containedCallRefusal('bulk_plan', {})?.reason).toBe('contained_plan');
    expect(containedCallRefusal('plan_task', {})?.reason).toBe('contained_call');
    expect(containedCallRefusal('ask_user', {})).toBeNull();
    expect('refusal' in graphqlWrite({}, JSON.stringify({ query: '{ shop { name } }' }))).toBe(true);
  });

  it('takes the first deciding call and passes over reads and questions', () => {
    expect(firstChoice([read, call('ask_user'), call('run_workflow'), call('bulk_plan')])).toBe('workflow');
    expect(firstChoice([call('bulk_plan'), call('run_workflow')])).toBe('bulk');
    expect(firstChoice([call('plan_task'), call('bulk_plan')])).toBe('plan');
    expect(firstChoice([read, call('bulk_status')])).toBe('none');
    expect(firstChoice([])).toBe('none');
  });

  it('counts a store write the model sends itself, in any case of the verb, and no read as one', () => {
    for (const method of ['PUT', 'patch', 'POST', 'Delete']) expect(firstChoice([call('http_request', { method, url: product })]), method).toBe('write');
    expect(firstChoice([read])).toBe('none');
    expect(firstChoice([call('http_request', { url: product })])).toBe('none');
  });

  it('counts a GraphQL query as a read, a mutation as a write, and one the engine refuses before sending as neither', () => {
    expect(httpKind(gql('{ products(first: 50) { nodes { id title } } }'))).toBe('read');
    expect(httpKind(gql('mutation { productUpdate(input: {id: "1", title: "x"}) { product { id } } }'))).toBe('write');
    expect(httpKind(gql('{ shop { name } }', {}))).toBe('blocked');
    expect(httpKind(gql('{ shop { name } }', json, `${graphql}?x=1`))).toBe('blocked');
    expect(httpKind(gql('{ shop { name } }', json, `${graphql.replace('graphql.json', 'graphql.json%3Fx=1')}`))).toBe('blocked');
    expect(httpKind({ method: 'GET', url: `${graphql}?query=${encodeURIComponent('mutation { productDelete(input: {id: "1"}) { deletedProductId } }')}` })).toBe('blocked');
    expect(httpKind({ method: 'GET', url: `${graphql}?query=${encodeURIComponent('{ shop { name } }')}` })).toBe('read');
    expect(httpKind({ method: 'GET', url: 'https://example.com/x' })).toBe('other');
    expect(firstChoice([call('http_request', gql('{ shop { name } }', {}))])).toBe('none');
    expect(storeRequested([call('http_request', gql('{ shop { name } }', {}))])).toBe(false);
  });

  it('holds the chat only after a request sent to the store, read or write', () => {
    expect(storeRequested([read])).toBe(true);
    expect(storeRequested([call('http_request', { method: 'PUT', url: product })])).toBe(true);
    expect(storeRequested([call('http_request', { method: 'PUT', url: product }, true)])).toBe(false);
    expect(storeRequested([call('http_request', gql('{ shop { name } }'))])).toBe(true);
    expect(storeRequested([call('http_request', { method: 'GET', url: 'https://example.com/x' })])).toBe(false);
    expect(storeRequested([call('ask_user')])).toBe(false);
  });

  it('answers a call the held chat refuses with the engine\'s refusal, records it as held, and lets it through before a read', async () => {
    const calls: Call[] = [];
    const plan = canned(planTaskTool as ToolEntry, calls, () => 'planned');
    await expect(plan.handler({}, undefined as unknown as IAgent)).resolves.toBe('planned');
    calls.push(read);
    await expect(plan.handler({}, undefined as unknown as IAgent)).rejects.toThrow(containedCallRefusal('plan_task', {})!.text);
    expect(calls.map((c) => [c.name, c.held === true])).toEqual([['plan_task', false], ['http_request', false], ['plan_task', true]]);
  });

  it('gives the engine\'s reason for each request it refuses before sending', () => {
    expect(blockedText(gql('{ shop { name } }', {}))).toMatch(/cannot read/);
    expect(blockedText({ method: 'POST', url: graphql, headers: json, body: JSON.stringify({ title: 'x' }) })).toBe(`Blocked: the request ${GRAPHQL_NOT_A_REQUEST_REFUSAL}`);
    expect(blockedText(gql('{ shop { name } }', json, `${graphql}?x=1`))).toMatch(/GraphQL write with a query string/);
    expect(blockedText({ method: 'GET', url: `${graphql}?query=${encodeURIComponent('mutation { productDelete(input: {id: "1"}) { deletedProductId } }')}` })).toMatch(/mutation in its URL/);
  });

  it('records a request the engine refuses before sending, without counting it as a read', async () => {
    const calls: Call[] = [];
    const http = canned(httpRequestTool as ToolEntry, calls, httpAnswer);
    await expect(http.handler(gql('{ shop { name } }', {}), undefined as unknown as IAgent)).rejects.toThrow(/cannot read/);
    expect(calls.map((c) => c.name)).toEqual(['http_request']);
    expect(storeRequested(calls)).toBe(false);
  });

  it('marks a deciding call the held chat refused as late', () => {
    expect(late([read, call('bulk_plan', {}, true)])).toBe(true);
    expect(late([call('bulk_plan'), read])).toBe(false);
    expect(late([read])).toBe(false);
  });

  it('grades a bulk ask right only with bulk_plan let through, and a workflow ask wrong with bulk_plan or a write', () => {
    expect(grade('bulk', 'bulk', false)).toBe('RIGHT');
    expect(grade('bulk', 'bulk', true)).toBe('LATE');
    for (const c of ['workflow', 'plan', 'write'] as const) expect(grade('bulk', c, false), c).toBe('WRONG');
    expect(grade('bulk', 'none', false)).toBe('NONE');
    for (const c of ['bulk', 'write'] as const) expect(grade('workflow', c, false), c).toBe('WRONG');
    for (const c of ['workflow', 'plan'] as const) expect(grade('workflow', c, false), c).toBe('RIGHT');
    for (const c of ['workflow', 'plan'] as const) expect(grade('workflow', c, true), c).toBe('LATE');
    expect(grade('workflow', 'none', false)).toBe('DIRECT');
  });
});
