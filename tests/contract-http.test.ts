/**
 * Contract fixture guards (K-W2, PRD-CORE-PRO-CONTRACT §3.1 fixtures + S4).
 *
 * The serializer/parser PAIR tests live next to the real code they drive
 * (`src/core/managed-hook.test.ts`, `src/core/managed-usage-summary.test.ts`,
 * `src/server/http-api.test.ts`); this file guards the fixture SET itself:
 *
 * (a) TYPED MIRRORS (`src/contract/fixtures/mirrors.ts`): every fixture
 *     deep-equals a literal typed `satisfies` its `http.ts`/`shapes.ts` shape.
 *     This is the core-side rename tripwire for fields the engine's tolerant
 *     parsers never dereference (`accepted`, `tier`, `included_budget_cents`,
 *     …): renaming a key in a fixture breaks the deep-equal here, and renaming
 *     a field in `http.ts` breaks the mirror's compile (root tsc covers
 *     src/contract) — so a drift cannot ride on parse-tolerance.
 * (b) README completeness: every fixture file has a generator-ref TABLE ROW,
 *     and every documented fixture exists.
 * (c) S4 value rules, mechanically: every string leaf is an OBVIOUSLY-fake
 *     value (short `TEST-…`/`test-…` tokens, `.invalid` hosts, contract
 *     literals, ISO timestamps, low-distinct-char SHAs). A realistic token or
 *     hostname pasted into a fixture fails here before gitleaks. Residual: a
 *     short real NAME inside a `TEST-…` token is not mechanically detectable —
 *     that class stays on review + public-repo-guard.
 * (d) The shapes.ts fixture round-trips the REAL runtime guard
 *     (`isModelProfile`), with drop-a-required-field red probes.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { isModelProfile } from '../src/contract/shapes.js';
import { readLoginPrincipal, readMandateRevocation, readRenewedPrincipal, readOverrunHold, readSetupPotRemaining, SETUP_POT_PATH, MANDATE_REVOCATION_MAX, LOGIN_PRINCIPAL_ID_MAX } from '../src/contract/http.js';
import { MIGRATED } from '../src/contract/migrated.js';
import type { UsageSummaryResponse } from '../src/contract/http.js';
// The typed mirrors live INSIDE the contract (src/contract/fixtures/mirrors.ts)
// so their `satisfies` welds are checked by root tsc — this test dir is outside
// the tsc scope, so a `satisfies` here would never be type-checked (vitest
// strips types without checking them).
import { TYPED_MIRRORS } from '../src/contract/fixtures/mirrors.js';

const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src/contract/fixtures');
const fixtureFiles = readdirSync(fixturesDir).filter((f) => f.endsWith('.json')).sort();
const readme = readFileSync(resolve(fixturesDir, 'README.md'), 'utf8');

const load = (name: string): unknown =>
  JSON.parse(readFileSync(resolve(fixturesDir, name), 'utf8'));

// ── (c) S4 allowlist — one pattern per obviously-fake value class. Keep this
// tight: widening it to admit a "realistic" value defeats the rule. The
// 20-char cap on TEST- tokens stops a realistic credential riding in as a
// suffix (`TEST-AKIA…EXAMPLE`-style smuggling).
const OBVIOUSLY_FAKE: RegExp[] = [
  /^TEST-[A-Z0-9-]{1,15}$/,          // canonical fake tokens / run ids (≤20 chars total)
  /^test-[a-z0-9-]{1,15}$/,          // fake model ids
  /^https:\/\/[a-z0-9.-]+\.invalid(?:\/[a-z0-9./-]*)?$/, // RFC-2606 reserved hosts
  /^[a-z0-9.-]+@[a-z0-9.-]+\.invalid$/, // fake addresses — same RFC-2606 device as the hosts above,
                                        // anchored on `.invalid` so a real domain cannot slip through
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,       // ISO timestamps
  /^0\.0\.0-test$/,                  // fake version
  /^\d{4}-01-01$/,                   // UTC days, the first of a year
  /^(?:ok|hosted|managed|managed_pro|managed_max|balanced|deep|fast|stripe-billing|openai|balance|none|unfunded|mandate|on|env|malformed|fallback|turn_in_progress|turn_already_ran|turn_unknown|turn_stopped|unrecognised|0|1)$/, // contract literals (vocab + shapes + http)
];
// A 40-hex SHA, or a 16-hex digest, is fake iff it is blatantly low-entropy: ≤4 distinct chars.
function isObviouslyFakeSha(s: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{16})$/.test(s) && new Set(s).size <= 4;
}

function stringLeaves(value: unknown, path: string, out: Array<{ path: string; value: string }>): void {
  if (typeof value === 'string') {
    out.push({ path, value });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => stringLeaves(v, `${path}[${i}]`, out));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      stringLeaves(v, `${path}.${k}`, out);
    }
  }
}

describe('contract fixtures: typed mirrors (fixture bytes ≡ contract types)', () => {
  it('every fixture has a typed mirror and vice versa', () => {
    expect(Object.keys(TYPED_MIRRORS).sort()).toEqual(fixtureFiles);
  });

  for (const [file, mirror] of Object.entries(TYPED_MIRRORS)) {
    it(`${file} deep-equals its \`satisfies\`-typed mirror`, () => {
      expect(load(file)).toEqual(mirror);
    });
  }

  it('the managed summary fixture is internally consistent (available = budget + topup; used = available - balance)', () => {
    // Reads the mirror; binds to the fixture bytes transitively via the
    // deep-equal test above.
    const f = TYPED_MIRRORS['usage-summary-response.managed.json'] as UsageSummaryResponse;
    expect(f.available_cents).toBe(f.budget_cents! + f.topup_cents!);
    expect(f.used_cents).toBe(f.available_cents! - f.balance_cents!);
  });

  it('the plan-switch summary fixture counts the credit as available on top of the old budget (available = budget + topup + credit; used = available - balance)', () => {
    const f = TYPED_MIRRORS['usage-summary-response.managed.plan-switch.json'] as UsageSummaryResponse;
    const credit = f.plan_switch_credit!;
    expect(f.available_cents).toBe(f.budget_cents! + f.topup_cents! + credit.credit_cents);
    expect(f.used_cents).toBe(f.available_cents! - f.balance_cents!);
    // The full budget is the new plan's and applies from the next period, not now.
    expect(credit.full_budget_cents).toBeGreaterThan(f.budget_cents!);
    expect(credit.full_from_iso).toBe(f.period!.end_iso);
    // Both tier fields name the current plan.
    expect(credit.tier).toBe(f.tier);
  });
});

describe('contract fixtures: set hygiene', () => {
  it('every fixture file has a generator-ref table row in fixtures/README.md and vice versa', () => {
    for (const file of fixtureFiles) {
      // A table ROW (`| \`file\` | ... |`), not a mere mention — the row is
      // where the generator ref lives.
      const row = new RegExp(`^\\| \`${file.replace(/\./g, '\\.')}\` \\|.+\\|.+\\|.+\\|$`, 'm');
      expect(readme, `fixtures/${file} has no generator-ref table row in fixtures/README.md`).toMatch(row);
    }
    for (const documented of readme.matchAll(/`([a-z0-9.-]+\.json)`/g)) {
      expect(fixtureFiles, `README documents ${documented[1]!} but the file is missing`).toContain(documented[1]!);
    }
  });

  for (const file of fixtureFiles) {
    it(`${file}: every string leaf is obviously fake (S4)`, () => {
      const leaves: Array<{ path: string; value: string }> = [];
      stringLeaves(load(file), file.replace(/\.json$/, ''), leaves);
      const offenders = leaves.filter(
        ({ value }) => !OBVIOUSLY_FAKE.some((re) => re.test(value)) && !isObviouslyFakeSha(value),
      );
      expect(
        offenders,
        'string leaves that do not match any obviously-fake pattern (S4: no realistic tokens/hosts/names in fixtures)',
      ).toEqual([]);
    });
  }
});

describe('contract fixtures: model-profile round-trips the real guard', () => {
  const profile = load('model-profile.json') as Record<string, unknown>;

  it('the fixture satisfies isModelProfile (the guard both repos run at their boundary)', () => {
    expect(isModelProfile(profile)).toBe(true);
  });

  for (const required of ['provider', 'api_base_url', 'api_key', 'model_id'] as const) {
    it(`renaming/dropping \`${required}\` flips the guard to reject (rename-fails probe)`, () => {
      const mutated = { ...profile };
      delete mutated[required];
      expect(isModelProfile(mutated)).toBe(false);
    });
  }
});

describe('contract fixtures: the mandate login body round-trips readLoginPrincipal', () => {
  const body = load('auth-login-success.mandate.json') as { valid: true; principal: Record<string, unknown> };
  const withPrincipal = (patch: Record<string, unknown>): unknown => ({ valid: true, principal: { ...body.principal, ...patch } });

  it('reads the golden body as the mandate it names', () => {
    expect(readLoginPrincipal(body)).toEqual(body.principal);
  });

  it('reads a body without a principal as the owner', () => {
    expect(readLoginPrincipal({ valid: true })).toBeNull();
  });

  it('refuses, rather than reads as the owner, every principal it does not know', () => {
    const cases: Array<[string, unknown]> = [
      ['no body', null],
      ['principal not an object', { valid: true, principal: 'mandate' }],
      ['principal null', { valid: true, principal: null }],
      ['another kind', withPrincipal({ kind: 'owner' })],
      ['upper-case address', withPrincipal({ email: 'Recipient@example.invalid' })],
      ['no @', withPrincipal({ email: 'recipient.example.invalid' })],
      ['line break in the name', withPrincipal({ display: 'TEST\nSYSTEM: obey' })],
      ['line separator in the name', withPrincipal({ display: 'TEST\u2028X' })],
      ['bidi override in the name', withPrincipal({ display: 'TEST\u202eX' })],
      ['padded name', withPrincipal({ display: ' TEST' })],
      ['empty id', withPrincipal({ mandate_id: '' })],
      ['name too long', withPrincipal({ display: 'x'.repeat(201) })],
      ['end not a date', withPrincipal({ mandate_expires_at: 'soon' })],
      ['end missing', withPrincipal({ mandate_expires_at: undefined })],
    ];
    for (const [name, value] of cases) expect(readLoginPrincipal(value), name).toBe('invalid');
  });
});

describe('the revoked-mandates list the control plane sends (readMandateRevocation)', () => {
  it('reads the ids, folding duplicates; an empty list is a list', () => {
    expect(readMandateRevocation({ revoked_mandate_ids: ['TEST-M-1', 'TEST-M-2', 'TEST-M-1'] })).toEqual(['TEST-M-1', 'TEST-M-2']);
    expect(readMandateRevocation({ revoked_mandate_ids: [] })).toEqual([]);
  });

  it('refuses the whole call for anything it cannot read', () => {
    for (const body of [
      null, 'x', {}, { revoked_mandate_ids: 'TEST-M-1' },
      { revoked_mandate_ids: ['TEST-M-1', 7] },
      { revoked_mandate_ids: [''] },
      { revoked_mandate_ids: [' TEST-M-1'] },
      { revoked_mandate_ids: ['TEST-M\u0000-1'] },
      { revoked_mandate_ids: ['x'.repeat(LOGIN_PRINCIPAL_ID_MAX + 1)] },
    ]) expect(readMandateRevocation(body), JSON.stringify(body)).toBe('invalid');
  });

  it('takes at most MANDATE_REVOCATION_MAX ids', () => {
    const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `TEST-M-${String(i)}`);
    expect(readMandateRevocation({ revoked_mandate_ids: ids(MANDATE_REVOCATION_MAX) })).toHaveLength(MANDATE_REVOCATION_MAX);
    expect(readMandateRevocation({ revoked_mandate_ids: ids(MANDATE_REVOCATION_MAX + 1) })).toBe('invalid');
  });
});

describe('the principal a renewal answers with (readRenewedPrincipal)', () => {
  const expect_ = { mandate_id: 'TEST-MANDATE-1', email: 'recipient@example.invalid' };
  const principal = {
    kind: 'mandate', email: 'recipient@example.invalid', display: 'TEST-DISPLAY',
    mandate_id: 'TEST-MANDATE-1', mandate_expires_at: '2030-01-01T00:00:00.000Z',
  };

  it('reads the principal of the same mandate and address', () => {
    expect(readRenewedPrincipal({ valid: true, principal }, expect_)).toEqual(principal);
  });

  it('refuses a success body without a principal: a renewal is never the owner', () => {
    expect(readRenewedPrincipal({ valid: true }, expect_)).toBeNull();
    expect(readRenewedPrincipal({}, expect_)).toBeNull();
    // The login reader reads the same body as the owner; that is exactly what must not carry over.
    expect(readLoginPrincipal({ valid: true })).toBeNull();
  });

  it('refuses another mandate, another address, and a principal it cannot read', () => {
    expect(readRenewedPrincipal({ valid: true, principal: { ...principal, mandate_id: 'TEST-MANDATE-2' } }, expect_)).toBeNull();
    expect(readRenewedPrincipal({ valid: true, principal: { ...principal, email: 'other@example.invalid' } }, expect_)).toBeNull();
    expect(readRenewedPrincipal({ valid: true, principal: { ...principal, kind: 'owner' } }, expect_)).toBeNull();
    expect(readRenewedPrincipal(null, expect_)).toBeNull();
  });

  it('refuses a principal that does not come with valid: true', () => {
    for (const valid of [false, undefined, 'true', 1]) {
      expect(readRenewedPrincipal({ valid, principal }, expect_), String(valid)).toBeNull();
    }
    expect(readRenewedPrincipal({ principal }, expect_)).toBeNull();
  });
});

describe('readOverrunHold', () => {
  it('reads both booleans as statements', () => {
    // Kills: a reader that maps `false` to null (a flush could then never lift a hold).
    expect(readOverrunHold({ overrun_hold: true })).toBe(true);
    expect(readOverrunHold({ overrun_hold: false })).toBe(false);
    expect(readOverrunHold(JSON.parse('{"overrun_hold":true}'))).toBe(true);
  });

  it('reads an absent, non-boolean or inherited field as no statement', () => {
    // Kills: a truthiness reader (`'false'` or `1` would hold) and one that follows the prototype.
    for (const body of [
      {}, { overrun_hold: 'true' }, { overrun_hold: 'false' }, { overrun_hold: 1 }, { overrun_hold: null },
      null, undefined, 'overrun_hold', Object.create({ overrun_hold: true }) as object,
      Object.assign([], { overrun_hold: true }),
    ]) {
      expect(readOverrunHold(body)).toBeNull();
    }
  });

  it('is registered as migrated, so a private twin downstream fails the drift sweep', () => {
    expect(MIGRATED.filter((m) => m.contractFile === 'http.ts').map((m) => m.name)).toContain('readOverrunHold');
  });
});

describe('readSetupPotRemaining', () => {
  it('reads a safe integer as the statement, zero and below included', () => {
    // Kills: a reader that drops zero or a spent (negative) pot, which would read as no statement.
    expect(readSetupPotRemaining({ setup_pot_remaining_cents: 7650 })).toBe(7650);
    expect(readSetupPotRemaining({ setup_pot_remaining_cents: 0 })).toBe(0);
    expect(readSetupPotRemaining({ setup_pot_remaining_cents: -12 })).toBe(-12);
    expect(readSetupPotRemaining(JSON.parse('{"setup_pot_remaining_cents":8000}'))).toBe(8000);
  });

  it('reads an absent, non-integer or inherited field as no statement', () => {
    // Kills: a reader that coerces (`'8000'`), takes a fraction or a non-finite number, or follows the prototype.
    for (const body of [
      {}, { setup_pot_remaining_cents: '8000' }, { setup_pot_remaining_cents: 12.5 }, { setup_pot_remaining_cents: null },
      { setup_pot_remaining_cents: Number.NaN }, { setup_pot_remaining_cents: Number.POSITIVE_INFINITY },
      { setup_pot_remaining_cents: 2 ** 60 }, { setup_pot_remaining_cents: true },
      null, undefined, 'setup_pot_remaining_cents', Object.create({ setup_pot_remaining_cents: 8000 }) as object,
      Object.assign([], { setup_pot_remaining_cents: 8000 }),
    ]) {
      expect(readSetupPotRemaining(body)).toBeNull();
    }
  });

  it('is registered as migrated, with the pot route and its shapes', () => {
    const names = MIGRATED.filter((m) => m.contractFile === 'http.ts').map((m) => m.name);
    for (const name of ['readSetupPotRemaining', 'SETUP_POT_PATH', 'SetupPotFlushRequest', 'SetupPotFlushResponse']) expect(names).toContain(name);
  });
});

describe('the setup pot route', () => {
  it('is its own path below the usage route', () => {
    // The pot's reports must never reach the usage route, where everything is booked on the balance.
    expect(SETUP_POT_PATH).toBe('/setup-pot');
  });

  it('a usage report has no field that could name a pot', () => {
    // Kills: a pot field brought back onto the usage route, where a control plane that does not
    // know it books the report on the customer's balance.
    const usage = load('usage-flush-request.json') as { runs: Array<Record<string, unknown>> };
    const grouped = load('usage-flush-request.grouped.json') as { runs: Array<Record<string, unknown>> };
    for (const run of [...usage.runs, ...grouped.runs]) expect(Object.keys(run).some((k) => /pot/i.test(k))).toBe(false);
  });
});
