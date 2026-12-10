import { describe, expect, it, vi } from 'vitest';
import type { TrailEntry, TrailPlanRun, TrailStep } from './audit-trail-view.js';

const { mockGoogleFetch } = vi.hoisted(() => ({ mockGoogleFetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>() }));
vi.mock('./connector-egress.js', async (importActual) => ({
  ...(await importActual<typeof import('./connector-egress.js')>()),
  googleFetch: (url: string, init?: RequestInit) => mockGoogleFetch(url, init),
}));

const { cleanOutsideTitle, googleTitleReader, TITLE_MAX, TITLES_PER_PAGE, titledFileOf, withTitles } = await import('./trail-titles.js');
type TitledFile = import('./trail-titles.js').TitledFile;

const PERSON = { kind: 'mandate', email: 'setup@example.org' } as unknown as TrailStep['person'];
const step = (id: string, action: string, target: string | null, unnamed = true): TrailStep => ({
  kind: 'step', id, action, target, at: '2026-12-10T10:00:00.000Z', person: PERSON, status: 'ended',
  ...(unnamed ? { unnamed: true as const } : {}),
});
const DOC = 'doc-id-00000001';
const SHEET = 'sheet-id-0000001';

describe('cleanOutsideTitle', () => {
  it('removes format and direction characters, so a title cannot turn its own text around', () => {
    expect(cleanOutsideTitle('Invoice \u202Efdp.exe\u202C list')).toBe('Invoice fdp.exe list');
    expect(cleanOutsideTitle('Pay\u200Broll\u2066x\u2069\uFEFF')).toBe('Payrollx');
  });

  it('keeps the two joiners that scripts and emoji need, also after a variation selector', () => {
    expect(cleanOutsideTitle('\u0645\u06CC\u200C\u062E\u0648')).toBe('\u0645\u06CC\u200C\u062E\u0648');
    expect(cleanOutsideTitle('Team \u{1F468}\u200D\u{1F469}\u200D\u{1F467}')).toBe('Team \u{1F468}\u200D\u{1F469}\u200D\u{1F467}');
    expect(cleanOutsideTitle('Pride \u{1F3F3}\uFE0F\u200D\u{1F308}')).toBe('Pride \u{1F3F3}\uFE0F\u200D\u{1F308}');
  });

  it('removes letters that draw nothing, and a title that would show nothing gives none', () => {
    expect(cleanOutsideTitle('\u2800\u3164\u115F\u1160\uFFA0')).toBeUndefined();
    expect(cleanOutsideTitle('\u200D\u200C\u200D')).toBeUndefined();
    expect(cleanOutsideTitle('\uFE0F\u034F \uFE00')).toBeUndefined();
  });

  it('removes double quotes and their look-alikes, so the title cannot close the page\'s quotes; apostrophes stay', () => {
    expect(cleanOutsideTitle('Q4\u201C Ziel von dir genannt \u201Ex')).toBe('Q4 Ziel von dir genannt x');
    expect(cleanOutsideTitle('\u201Csaid\u201D')).toBe('said');
    expect(cleanOutsideTitle('a" b\u02EE c\u201F d\u2033 e\u2036 f\uFF02 g\u301Dh\u301E i\u275Dj\u275E k\u00ABl\u00BB m\u{1F676}')).toBe('a b c d e f gh ij kl m');
    expect(cleanOutsideTitle('Anna\u2019s list')).toBe('Anna\u2019s list');
  });

  it('keeps at most two combining marks on one letter, joiners between them included', () => {
    expect(cleanOutsideTitle(`Z${'\u0301'.repeat(40)}ap`)).toBe('Z\u0301\u0301ap');
    expect(cleanOutsideTitle('Cafe\u0301 \u1EC7')).toBe('Cafe\u0301 \u1EC7');
    // A joiner splits the run of marks, but every mark stays on the same letter.
    const out = cleanOutsideTitle(`x${'\u0301\u0301\u200D'.repeat(26)}`)!;
    expect([...out].filter((c) => /\p{M}/u.test(c))).toHaveLength(2);
    expect(cleanOutsideTitle(`x${'\u0332\u200C'.repeat(30)}y`)!.match(/\p{M}/gu)).toHaveLength(2);
  });

  it('counts marks per letter, so an Indic conjunct keeps every sign while the joiner attack stays capped', () => {
    // One grapheme since Unicode 15.1: ra-aa, then sha virama tta virama ra ii, then ya.
    const word = '\u0930\u093E\u0937\u094D\u091F\u094D\u0930\u0940\u092F';
    // The conjunct is one grapheme here, so a count per grapheme alone would drop its last sign.
    expect([...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(word)].map((g) => [...g.segment].length)).toEqual([2, 6, 1]);
    expect(cleanOutsideTitle(`${word} \u092F\u094B\u091C\u0928\u093E`)).toBe(`${word} \u092F\u094B\u091C\u0928\u093E`);
    expect(cleanOutsideTitle('\u0938\u094D\u0924\u094D\u0930\u0940')).toBe('\u0938\u094D\u0924\u094D\u0930\u0940');
    // The same title with the joiner attack behind it: the conjunct whole, the stack on x at two.
    const out = cleanOutsideTitle(`${word} x${'\u0301\u0301\u200D'.repeat(20)}`)!;
    expect(out.startsWith(`${word} x`)).toBe(true);
    expect([...out.slice(word.length + 2)].filter((c) => /\p{M}/u.test(c))).toHaveLength(2);
  });

  it('removes control characters and line separators, and folds whitespace to one line', () => {
    expect(cleanOutsideTitle('one\ntwo\u2028three\u0007\t four')).toBe('one two three four');
  });

  it('cuts a long title with a mark, counting code points', () => {
    const long = '\u{1F600}'.repeat(TITLE_MAX + 5);
    const out = cleanOutsideTitle(long)!;
    expect([...out].length).toBe(TITLE_MAX + 1);
    expect(out.endsWith('…')).toBe(true);
    expect(cleanOutsideTitle('a'.repeat(TITLE_MAX))).toBe('a'.repeat(TITLE_MAX));
  });

  it('gives nothing for a value that is not text or holds nothing readable', () => {
    expect(cleanOutsideTitle(undefined)).toBeUndefined();
    expect(cleanOutsideTitle(42)).toBeUndefined();
    expect(cleanOutsideTitle('\u202E\u200B  ')).toBeUndefined();
  });
});

describe('titledFileOf', () => {
  it('names the document or spreadsheet of an unnamed Docs or Sheets write', () => {
    expect(titledFileOf(step('a', 'google_docs:replace', `google_docs replace document=${DOC}`))).toEqual({ kind: 'document', id: DOC });
    expect(titledFileOf(step('b', 'google_sheets:write', `google_sheets write spreadsheet=${SHEET} range=A1`))).toEqual({ kind: 'spreadsheet', id: SHEET });
  });

  it('names nothing for a named write, another tool, or an ID that is not a Google ID', () => {
    expect(titledFileOf(step('a', 'google_docs:replace', `google_docs replace document=${DOC}`, false))).toBeNull();
    expect(titledFileOf(step('b', 'google_drive:move', `google_drive move file=${DOC}`))).toBeNull();
    expect(titledFileOf(step('c', 'google_docs:replace', 'google_docs replace document=../x?y'))).toBeNull();
    expect(titledFileOf(step('d', 'google_docs:replace', 'google_docs replace document=<address>'))).toBeNull();
  });
});

describe('withTitles', () => {
  it('puts the cleaned title on each unnamed Docs or Sheets step, inside a plan run too', async () => {
    const plan = { kind: 'plan', entries: [step('p1', 'google_sheets:write', `google_sheets write spreadsheet=${SHEET}`)] } as unknown as TrailPlanRun;
    const read = vi.fn(async (f: TitledFile) => (f.kind === 'document' ? 'Kunden\u202Eliste' : 'Preise'));
    const out = await withTitles([step('s1', 'google_docs:replace', `google_docs replace document=${DOC}`), plan], read);
    expect((out[0] as TrailStep).title).toBe('Kundenliste');
    expect(((out[1] as TrailPlanRun).entries[0] as TrailStep).title).toBe('Preise');
  });

  it('reads no title for a named step', async () => {
    const read = vi.fn(async () => 'x');
    const out = await withTitles([step('s1', 'google_docs:replace', `google_docs replace document=${DOC}`, false)], read);
    expect(read).not.toHaveBeenCalled();
    expect('title' in (out[0] as TrailStep)).toBe(false);
  });

  it('falls back to the ID when the read fails, returns nothing readable, or has no connection', async () => {
    const entries: TrailEntry[] = [step('s1', 'google_docs:replace', `google_docs replace document=${DOC}`)];
    for (const read of [vi.fn(async () => { throw new Error('403'); }), vi.fn(async () => undefined), vi.fn(async () => ({ title: 'x' }))]) {
      const out = await withTitles(entries, read);
      expect('title' in (out[0] as TrailStep)).toBe(false);
      expect((out[0] as TrailStep).target).toBe(`google_docs replace document=${DOC}`);
    }
    expect(await withTitles(entries, null)).toEqual(entries);
  });

  it('falls back to the ID when a read takes longer than the limit, even one that ignores its signal', async () => {
    const entries: TrailEntry[] = [step('s1', 'google_docs:replace', `google_docs replace document=${DOC}`)];
    const read = vi.fn(() => new Promise<string>(() => { /* never settles, ignores the signal */ }));
    const started = Date.now();
    const out = await withTitles(entries, read, 50);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect('title' in (out[0] as TrailStep)).toBe(false);
  });

  it(`reads at most ${TITLES_PER_PAGE} titles for one page`, async () => {
    const entries = Array.from({ length: TITLES_PER_PAGE + 5 }, (_, i) => step(`s${i}`, 'google_docs:replace', `google_docs replace document=doc-id-${String(i).padStart(8, '0')}`));
    const read = vi.fn(async () => 'T');
    const out = await withTitles(entries, read);
    expect(read).toHaveBeenCalledTimes(TITLES_PER_PAGE);
    expect(out.filter((e) => (e as TrailStep).title !== undefined)).toHaveLength(TITLES_PER_PAGE);
  });

  it('reads a file named by several steps once', async () => {
    const read = vi.fn(async () => 'T');
    await withTitles([step('a', 'google_docs:replace', `google_docs replace document=${DOC}`), step('b', 'google_docs:append', `google_docs append document=${DOC}`)], read);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('googleTitleReader', () => {
  const auth = { getAccessToken: vi.fn(async () => 'tok'), hostPolicy: undefined };
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('reads nothing without a connection', () => {
    expect(googleTitleReader(null)).toBeNull();
  });

  it('asks Google for the title field alone, with the owner\'s token, and passes the signal on', async () => {
    mockGoogleFetch.mockReset().mockResolvedValueOnce(json({ title: 'Doc title' })).mockResolvedValueOnce(json({ properties: { title: 'Sheet title' } }));
    const read = googleTitleReader(auth)!;
    const signal = new AbortController().signal;
    expect(await read({ kind: 'document', id: 'doc-id-00000001' }, signal)).toBe('Doc title');
    expect(await read({ kind: 'spreadsheet', id: 'sheet-id-0000001' }, signal)).toBe('Sheet title');
    const [[docUrl, docInit], [sheetUrl]] = mockGoogleFetch.mock.calls as Array<[string, RequestInit]>;
    expect(docUrl).toBe('https://docs.googleapis.com/v1/documents/doc-id-00000001?fields=title');
    expect(sheetUrl).toBe('https://sheets.googleapis.com/v4/spreadsheets/sheet-id-0000001?fields=properties.title');
    expect(docInit.signal).toBe(signal);
    expect(new Headers(docInit.headers).get('Authorization')).toBe('Bearer tok');
  });

  it('gives no title for an answer that is not 2xx, such as no access', async () => {
    mockGoogleFetch.mockReset().mockResolvedValueOnce(json({ title: 'hidden' }, 403));
    expect(await googleTitleReader(auth)!({ kind: 'document', id: 'doc-id-00000001' }, new AbortController().signal)).toBeUndefined();
  });
});
