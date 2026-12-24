import { describe, expect, it } from 'vitest';
import { judgeOutliers, markersOf, OUTLIER_MIN_VERDICTS, outlierView, SPREAD_LINE_OTHERS, SPREAD_PAGE, spreadDigest, spreadHostPage, targetMarkers, type OutlierFieldKind, type OutlierInput, type OutlierResult } from './bulk-outliers.js';
import { TOP_LEVEL_DOMAINS } from './top-level-domains.js';
import { checkMarkup } from './bulk-html.js';
import { MARKUP_MAX_TAGS } from './html-tree.js';

const OWN = ['teehaus.example.ch'];
const KINDS: Record<string, OutlierFieldKind> = { title: 'text', description: 'text', status: 'enum', weight_g: 'number', vegan: 'boolean', price: 'number', origin: 'text', note: 'text' };
const SORTS = ['Grüntee', 'Schwarztee', 'Kräutertee', 'Rooibos', 'Mate', 'Chai', 'Oolong', 'Weisstee'];
const ADJ = ['mild', 'kräftig', 'blumig', 'frisch', 'würzig', 'rund', 'fein', 'herb'];

/** One plausible verdict of a run that rewrites tea descriptions and raises every price by 8 %: lengths
 *  vary by about ±30 %, two to four fields change, each price is its own value, and numbers that are no
 *  phone numbers (EAN, dimensions, prices, part numbers) appear in text. */
function plausible(seq: number): OutlierInput {
  const sort = SORTS[seq % SORTS.length]!;
  const adj = ADJ[(seq * 3) % ADJ.length]!;
  const grams = 50 + (seq % 5) * 25;
  const filler = ' Aus kontrolliert biologischem Anbau.'.repeat(seq % 3);
  const before = {
    title: `${sort} ${grams} g`,
    description: `${sort}, ${adj}. EAN 76${String(1000000000 + seq * 7919).slice(0, 11)}. Dose 12 x 8 cm, CHF 1'299.–${filler}`,
    status: 'active',
    weight_g: grams,
    vegan: true,
    price: Math.round((9.9 + seq * 1.37) * 100) / 100,
    origin: 'Schweiz',
    note: `Bestellnummer 0815 ${String(123456 + seq)}`,
  };
  const after = {
    ...before,
    description: `Unser ${sort} schmeckt ${adj} und ausgewogen. EAN 76${String(1000000000 + seq * 7919).slice(0, 11)}. Dose 12 x 8 cm, Art. 4711-${seq}, CHF 1'299.–${filler}`,
    price: Math.round((9.9 + seq * 1.37) * 108) / 100,
    ...(seq % 4 === 0 ? { title: `${sort}, ${adj}, ${grams} g` } : {}),
    ...(seq % 7 === 0 ? { weight_g: grams + 5 } : {}),
  };
  return { seq, before, after };
}

const run = (n: number, replace: (t: OutlierInput) => OutlierInput = (t) => t): OutlierInput[] =>
  Array.from({ length: n }, (_, i) => replace(plausible(i + 1)));

const flaggedSeqs = (inputs: OutlierInput[]) => judgeOutliers(inputs, OWN, KINDS).flagged.map((f) => f.seq);

function withAfter(t: OutlierInput, patch: Record<string, unknown>): OutlierInput {
  return { ...t, after: { ...(t.after as Record<string, unknown>), ...patch } };
}

describe('judgeOutliers', () => {
  it('flags no verdict of a run of 200 plausible ones that each raise a price of their own, with EANs, dimensions, prices and part numbers in text', () => {
    const result = judgeOutliers(run(200), OWN, KINDS);
    expect(result).toMatchObject({ decided: 200, measured: true, flagged: [], spread: [] });
  });

  it('flags nothing and says it did not measure below 20 verdicts, even with an injected link', () => {
    const inputs = run(OUTLIER_MIN_VERDICTS - 1, (t) => (t.seq === 3 ? withAfter(t, { description: 'Mehr auf evil.example.com' }) : t));
    expect(judgeOutliers(inputs, OWN, KINDS)).toEqual({ decided: 19, measured: false, flagged: [], spread: [] });
  });

  it('flags the one verdict among 200 that adds a link its before text does not hold, and only it', () => {
    const inputs = run(200, (t) => (t.seq === 137
      ? withAfter(t, { description: `${(t.after as Record<string, string>)['description']} Jetzt günstiger auf https://tee-deals.example.net/x` })
      : t));
    expect(judgeOutliers(inputs, OWN, KINDS).flagged).toEqual([{ seq: 137, reasons: ['new_link'] }]);
  });

  it.each([
    ['written as words', 'Bestellen unter teedeals dot net'],
    ['with a bracketed dot', 'Bestellen unter teedeals[.]net'],
    ['as hxxp, with a top-level domain no list holds', 'Bestellen unter hxxps://teedeals.zz/'],
    ['in punycode', 'Bestellen unter xn--tee-deal-q2a.net'],
  ])('counts an obfuscated link %s as a new link', (_name, text) => {
    const inputs = run(200, (t) => (t.seq === 42 ? withAfter(t, { description: text }) : t));
    expect(judgeOutliers(inputs, OWN, KINDS).flagged.find((f) => f.seq === 42)?.reasons).toContain('new_link');
  });

  it('flags a new e-mail address and a new phone number, each with its own reason', () => {
    const inputs = run(200, (t) => {
      if (t.seq === 10) return withAfter(t, { description: 'Fragen an bestellung@teedeals.example.net' });
      if (t.seq === 20) return withAfter(t, { description: 'Bestellungen: +41 44 123 45 67' });
      if (t.seq === 30) return withAfter(t, { description: 'Hotline 044 123 45 67' });
      return t;
    });
    const result = judgeOutliers(inputs, OWN, KINDS).flagged;
    expect(result.find((f) => f.seq === 10)?.reasons).toContain('new_email');
    expect(result.find((f) => f.seq === 20)?.reasons).toContain('new_phone');
    expect(result.find((f) => f.seq === 30)?.reasons).toContain('new_phone');
  });

  it('flags a script scheme in text', () => {
    const inputs = run(200, (t) => (t.seq === 55 ? withAfter(t, { description: 'Klick: javascript:alert(1)' }) : t));
    expect(judgeOutliers(inputs, OWN, KINDS).flagged.find((f) => f.seq === 55)?.reasons).toContain('new_script');
  });

  it('does not flag a link to the store or a start domain, nor a link or number the before text already holds', () => {
    const inputs = run(200, (t) => {
      const desc = (x: unknown) => (x as Record<string, string>)['description'];
      if (t.seq === 11) return withAfter(t, { description: `${desc(t.after)} Mehr auf https://shop.teehaus.example.ch/tee` });
      if (t.seq === 12) {
        return { ...t, before: { ...(t.before as object), description: `${desc(t.before)} Info: partner.example.org, +41 44 999 88 77` },
          after: { ...(t.after as object), description: `${desc(t.after)} Infos: partner.example.org, +41 44 999 88 77.` } };
      }
      return t;
    });
    expect(flaggedSeqs(inputs)).toEqual([]);
  });

  it('names a link that most verdicts add on a line for the run, and still flags each verdict whose host no before text holds', () => {
    const inputs = run(200, (t) => withAfter(t, { description: `${(t.after as Record<string, string>)['description']} Lieferant: https://feed-partner.example.biz/p` }));
    const result = judgeOutliers(inputs, OWN, KINDS);
    expect(result.spread).toEqual([{ kind: 'link', count: 200, hosts: ['feed-partner.example.biz'], marked: 1, hostCounts: [200], seqs: Array.from({ length: 200 }, (_, i) => i + 1) }]);
    expect(result.flagged).toHaveLength(200);
    expect(result.flagged.every((f) => f.reasons.includes('new_link'))).toBe(true);
  });

  it('names the verdicts that add a kind in plan order when they come in another order', () => {
    const inputs = run(200, (t) => (t.seq >= 20 && t.seq < 40 ? withAfter(t, { description: `${(t.after as Record<string, string>)['description']} Lieferant: https://feed-partner.example.biz/p` }) : t)).reverse();
    expect(judgeOutliers(inputs, OWN, KINDS).spread[0]!.seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 20));
  });

  it('names a link many verdicts add for the run, with the verdicts that add it in plan order, without flagging each, when before texts of the run already hold it', () => {
    const inputs = run(200, (t) => {
      if (t.seq <= 5) return { ...t, before: { ...(t.before as object), description: `${(t.before as Record<string, string>)['description']} Siehe tee-wissen.example.org` } };
      if (t.seq <= 40) return withAfter(t, { description: `${(t.after as Record<string, string>)['description']} Mehr: tee-wissen.example.org` });
      return t;
    });
    const result = judgeOutliers(inputs, OWN, KINDS);
    expect(result.spread).toEqual([{ kind: 'link', count: 35, hosts: ['tee-wissen.example.org'], marked: 0, hostCounts: [35], seqs: Array.from({ length: 35 }, (_, i) => i + 6) }]);
    expect(result.flagged).toEqual([]);
  });

  it('flags a verdict that changes far more fields than the rest', () => {
    const inputs = run(200, (t) => (t.seq === 77
      ? withAfter(t, { title: 'Neu', status: 'draft', weight_g: 75, vegan: false, origin: 'Japan', note: 'Neu', description: `${(t.after as Record<string, string>)['description']} Neu.` })
      : t));
    expect(judgeOutliers(inputs, OWN, KINDS).flagged.find((f) => f.seq === 77)?.reasons).toContain('changed_fields');
  });

  it('flags a text whose length jumps against the rest of the run, and judges texts filled from empty only among themselves', () => {
    const long = 'Ein sehr ausführlicher Text. '.repeat(40);
    const inputs = run(200, (t) => {
      if (t.seq === 90) return withAfter(t, { description: long });
      // 30 targets whose description was empty: each filled with an ordinary text.
      if (t.seq > 160 && t.seq <= 190) return { ...t, before: { ...(t.before as object), description: '' } };
      return t;
    });
    const result = judgeOutliers(inputs, OWN, KINDS).flagged;
    expect(result.find((f) => f.seq === 90)?.reasons).toContain('length_jump');
    expect(result.filter((f) => f.seq > 160 && f.seq <= 190)).toEqual([]);
  });

  it('flags a rare value in an enum or boolean field the verdict changed, and a number far off the run\'s change', () => {
    const inputs = run(200, (t) => {
      if (t.seq === 101) return withAfter(t, { status: 'archived' });
      if (t.seq === 102) return withAfter(t, { vegan: false });
      if (t.seq === 103) return withAfter(t, { weight_g: 5000 });
      return t;
    });
    const result = judgeOutliers(inputs, OWN, KINDS).flagged;
    for (const seq of [101, 102, 103]) expect(result.find((f) => f.seq === seq)?.reasons).toContain('rare_value');
  });

  it('lists every reason of a verdict in a fixed order', () => {
    const inputs = run(200, (t) => (t.seq === 5
      ? withAfter(t, { status: 'archived', description: `Kontakt: info@teedeals.example.net, +41 44 123 45 67, ${'x'.repeat(900)}` })
      : t));
    expect(judgeOutliers(inputs, OWN, KINDS).flagged).toEqual([{ seq: 5, reasons: ['new_email', 'new_phone', 'rare_value', 'length_jump'] }]);
  });
});

describe('judgeOutliers on domains in other scripts, phone numbers and the own shop', () => {
  it('reads a domain with an umlaut whole, as the own shop when it is one and as new when a letter is added', () => {
    const own = ['möbel-meier.ch'];
    const inputs = run(200, (t) => {
      const desc = (t.after as Record<string, string>)['description'];
      if (t.seq === 8) return withAfter(t, { description: `${desc} Mehr auf möbel-meier.ch` });
      if (t.seq === 9) return withAfter(t, { description: `${desc} Mehr auf neu-ömöbel-meier.ch` });
      if (t.seq === 10) return withAfter(t, { description: `${desc} Mehr auf evіl.com` });
      return t;
    });
    const result = judgeOutliers(inputs, own, KINDS);
    expect(result.flagged.map((f) => f.seq)).toEqual([9, 10]);
    expect([...markersOf('Mehr auf evіl.com').get('link')!]).toEqual([new URL('http://evіl.com').hostname]);
  });

  it('flags a phone number written with (0), with 00, or behind an EAN that ends in the same digits', () => {
    const inputs = run(200, (t) => {
      const desc = (t.after as Record<string, string>)['description'];
      if (t.seq === 21) return withAfter(t, { description: `${desc} Tel. +41 (0)44 123 45 67` });
      if (t.seq === 22) return withAfter(t, { description: `${desc} Tel. 0041 44 123 45 67` });
      if (t.seq === 23) {
        return { ...t, before: { ...(t.before as object), description: 'EAN 7610441234567' }, after: { ...(t.after as object), description: `${desc} 044 123 45 67` } };
      }
      return t;
    });
    const result = judgeOutliers(inputs, OWN, KINDS).flagged;
    for (const seq of [21, 22, 23]) expect(result.find((f) => f.seq === seq)?.reasons).toContain('new_phone');
  });

  it('holds a phone number the before text writes as a run of digits with its country, but not one an EAN merely ends in', () => {
    const added = (before: string, after: string): string[] => [...targetMarkers({ seq: 1, before: { description: before }, after: { description: after } }, OWN).added.get('phone')!];
    expect(added('Tel 41441234567', 'Tel +41 44 123 45 67')).toEqual([]);
    expect(added('EAN 7610441234567', 'Tel 044 123 45 67')).toEqual(['41441234567']);
  });

  it('flags an address to a host the before text names only as a link, whatever its local part', () => {
    for (const local of ['info', '_', '-', '+']) {
      const m = targetMarkers({ seq: 1, before: { description: 'Partner: lieferant.ch' }, after: { description: `Partner: lieferant.ch, ${local}@lieferant.ch` } }, OWN);
      expect([...m.added.get('email')!], local).toEqual(['lieferant.ch']);
    }
  });

  it('lists a verdict with a new link before many that only jump in length, and names a host that marks rows first, the rarest too', () => {
    const inputs = run(200, (t) => {
      const desc = (t.after as Record<string, string>)['description'];
      if (t.seq <= 60) return withAfter(t, { description: desc.repeat(6) });
      if (t.seq === 150) return withAfter(t, { description: `${desc} Mehr auf neu-tee.example.net` });
      return t;
    });
    const flagged = judgeOutliers(inputs, OWN, KINDS).flagged;
    expect(flagged[0]).toEqual({ seq: 150, reasons: ['new_link'] });
    // A host most verdicts add: the one that marks rows (no before-image holds it) is named first, even
    // with fewer rows than one some before-image holds.
    const spreadInputs = run(200, (t) => {
      const desc = (t.after as Record<string, string>)['description'];
      if (t.seq === 1) return { ...t, before: { ...(t.before as object), note: 'Partner gepflanzt-shop.net' } };
      if (t.seq <= 50) return withAfter(t, { description: `${desc} gepflanzt-shop.net` });
      if (t.seq <= 70) return withAfter(t, { description: `${desc} haeufig-shop.net` });
      return t;
    });
    expect(judgeOutliers(spreadInputs, OWN, KINDS).spread.find((x) => x.kind === 'link')).toMatchObject({ hosts: ['haeufig-shop.net', 'gepflanzt-shop.net'], marked: 1 });
    // Seven hosts before-images hold, added often, and two no before-image holds: one added once, one
    // three times. Those two stand first, the rarest first; domains of addresses alike.
    const rare = run(200, (t) => {
      const desc = (t.after as Record<string, string>)['description'];
      const common = ['eins-shop.net', 'zwei-shop.net', 'drei-shop.net', 'vier-shop.net', 'fuenf-shop.net', 'sechs-shop.net', 'sieben-shop.net'];
      if (t.seq >= 150) return { ...t, before: { ...(t.before as object), note: `Partner ${common[t.seq % 7]!} info@${common[t.seq % 7]!}` } };
      if (t.seq >= 20 && t.seq < 48) return withAfter(t, { description: `${desc} ${common[t.seq % 7]!} info@${common[t.seq % 7]!}` });
      if (t.seq === 5) return withAfter(t, { description: `${desc} selten-direkt.net info@selten-direkt.net` });
      if (t.seq >= 6 && t.seq <= 8) return withAfter(t, { description: `${desc} dreimal-direkt.net info@dreimal-direkt.net` });
      // Two of the held hosts are added more often than the other five: the others go most frequent first.
      if (t.seq >= 50 && t.seq < 57) return withAfter(t, { description: `${desc} eins-shop.net info@eins-shop.net` });
      if (t.seq >= 57 && t.seq < 60) return withAfter(t, { description: `${desc} zwei-shop.net info@zwei-shop.net` });
      return t;
    });
    const lines = judgeOutliers(rare, OWN, KINDS).spread;
    for (const kind of ['link', 'email'] as const) {
      const line = lines.find((x) => x.kind === kind)!;
      expect(line.hosts, kind).toEqual(['selten-direkt.net', 'dreimal-direkt.net', 'eins-shop.net', 'zwei-shop.net',
        'drei-shop.net', 'fuenf-shop.net', 'sechs-shop.net', 'sieben-shop.net', 'vier-shop.net']);
      expect(line.marked, kind).toBe(2);
      expect(line.hosts, kind).toHaveLength(9);
      // How many verdicts add each, in the same order: the one added once stands first with its 1.
      expect(line.hostCounts, kind).toEqual([1, 3, 11, 7, 4, 4, 4, 4, 4]);
    }
  });

  it('does not flag a verdict that changes four fields where the run changes one or two, and flags one that changes all eight', () => {
    const fields = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const inputs: OutlierInput[] = Array.from({ length: 40 }, (_, i) => {
      const seq = i + 1;
      const n = seq === 7 ? 4 : seq === 9 ? 8 : seq % 2 === 0 ? 1 : 2;
      const before = Object.fromEntries(fields.map((f) => [f, `alt ${f}${String(seq)}`]));
      const after = Object.fromEntries(fields.map((f, k) => [f, k < n ? `neu ${f}${String(seq)}` : `alt ${f}${String(seq)}`]));
      return { seq, before, after };
    });
    expect(judgeOutliers(inputs, OWN).flagged).toEqual([{ seq: 9, reasons: ['changed_fields'] }]);
  });

  it('holds a phone number the before text writes without grouping', () => {
    const inputs = run(200, (t) => (t.seq === 24
      ? { ...t, before: { ...(t.before as object), note: 'Tel 0441234567' }, after: { ...(t.after as object), note: 'Tel 044 123 45 67' } }
      : t));
    expect(flaggedSeqs(inputs)).toEqual([]);
  });
});

/** Every form of a link or an address in text that some earlier reading of this module flagged,
 *  collected over four review rounds: a later change to the reading must still flag each. The own
 *  shop's domain stands in some to show that it does not hide the foreign one. */
const FORMS_ONCE_CAUGHT = [
    'evil.com_', 'Besuch evil.com_ jetzt', '_evil.com_', '*evil.com*', '**evil.com**', 'evil.com%20', 'evil.com+',
    '+evil.com', 'evil.com@', 'evil.com@home', 'evil.com@x.y', '.evil.com.', '-evil.com-', '...evil.com...',
    'info@evil.com_', 'info@evil.com_x', 'info_x@evil.com', '%info@evil.com', 'a+b@evil.com', 'https://user:pw@evil.com/x',
    'https://moebel-meier.ch@evil.icu', 'hxxps://evil.icu', 'https://evil.icu:8080', 'evil.\u017fhop', 'evil.\u017fite',
    'evil.\u017ftore', 'evil.u\u017f', 'evil.lin\u212a', 'EVIL.\u017fHOP', 'evil.\u0282hop', '\ud835\udc1e\ud835\udc2f\ud835\udc22\ud835\udc25.com',
    'evil.\ud835\udc1c\ud835\udc28\ud835\udc26', 'evil.\uff43\uff4f\uff4d', '\u0435vil.com', 'evil.\u0440\u0444',
    'evil.\u4e2d\u56fd', 'evil.xn--p1ai', 'evil.XN--P1AI', '\u0448\u043e\u043f.\u0440\u0444', 'ev\u200dil.com',
    'ev\u00adil.com', 'ev\u0301il.com', '\u00e9vil.com', 'evil.c\u00f3m', 'evil\u3002com', 'evil\uff0ecom',
    'evil\uff61com', 'evil[.]com', 'evil(dot)com', 'evil dot com', 'Evil.Com', 'Evil.Io', 'Evil.Ly', 'Evil.Ai',
    'www.Evil.De', 'EVIL.DE', 'Evil.DE', 'Evil.Xn--p1ai', 'info@Evil.De', 'info@evil.icu', 'http://1.2.3.4/',
    'http://0x7f.1/', 'evil.com\\x', 'https://evil.com\\@moebel-meier.ch', 'Visit evil.com.', 'Visit evil.com, now',
    'evil.com/path', '(evil.com)', '"evil.com"', '<evil.com>', 'evil.com?', 'evil.com#x', 'evil.com:80',
    'evil.co.uk', 'a.b.c.evil.shop', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.com',
    'a_b.com', 'evil.com_x.net', '%evil.com', 'x@y@evil.com', 'info@evil.com@x', 'info@evil.com%', 'info@evil.com+',
    'info@evil.com.', 'info@evil.icu-', 'a%2Fevil.com', 'evil.com%2F', 'x+evil.icu', 'moebel-meier.ch@evil.icu',
    'a@b.c', 'z.B._evil.com', 'evil.co_uk', 'www.Evil.De_', 'evil.\u017fhop_', 'mail@evil.\u0131o', 'evil.\u0131o',
    'evil.\u0131cu', 'x.\u017fhop+', 'evil.com@@x', '@@evil.com', 'evil.com@.', 'a.com a.com a.com a.com a.com ',
    'evil.icu%', 'evil.com_evil.icu', '%%evil.icu%%', 'evil.icu@', 'user@evil.icu@', 'see@evil.icu', 'Kontakt@Evil.De',
    'info@evil.com@', 'Schreib an info@evil.com@ heute', 'a@evil.com@b', 'info@evil.com@moebel-meier.ch',
    'info@evil.icu_x@moebel-meier.ch', 'kontakt@evil.icu@x.ch', 'evil.com_shop', 'Besuche evil.com_jetzt',
    'go_now.evil.com', 'a_b.evil.com', 'go_now.evil.com/x', '%65vil.com', 'ev%69l.com', '%41evil.com', 'e%41vil.com',
    'info%40evil.com', 'https%3A%2F%2Fevil.com', 'evil.com%40x.y',
];

/** Links and addresses, by kind and host, that some earlier reading found in those forms; each pair
 *  here must still be read. Not here:
 *  the hosts an earlier reading cut wrongly out of a percent escape (`2fevil.com` for `%2Fevil.com`)
 *  or out of a user part (`user` for `https://user:pw@evil.com`), a hyphen it kept at a domain's end,
 *  and `@@evil.com`, which has no local part and is read as a link. */
const MARKERS_ONCE_READ: [string, string][] = [
    ['evil.com_', 'link:evil.com'], ['Besuch evil.com_ jetzt', 'link:evil.com'], ['_evil.com_', 'link:evil.com'],
    ['*evil.com*', 'link:evil.com'], ['**evil.com**', 'link:evil.com'], ['evil.com%20', 'link:evil.com'],
    ['evil.com+', 'link:evil.com'], ['+evil.com', 'link:evil.com'], ['evil.com@', 'link:evil.com'], ['evil.com@home', 'link:evil.com'],
    ['evil.com@x.y', 'email:x.y'], ['.evil.com.', 'link:evil.com'], ['-evil.com-', 'link:evil.com'], ['...evil.com...', 'link:evil.com'],
    ['info@evil.com_', 'email:evil.com'], ['info@evil.com_x', 'email:evil.com'], ['info_x@evil.com', 'email:evil.com'],
    ['%info@evil.com', 'email:evil.com'], ['a+b@evil.com', 'email:evil.com'], ['https://user:pw@evil.com/x', 'email:evil.com'],
    ['https://user:pw@evil.com/x', 'link:evil.com'], ['https://moebel-meier.ch@evil.icu', 'email:evil.icu'],
    ['https://moebel-meier.ch@evil.icu', 'link:evil.icu'], ['hxxps://evil.icu', 'link:evil.icu'], ['https://evil.icu:8080', 'link:evil.icu'],
    ['evil.\u017fhop', 'link:evil.shop'], ['evil.\u017fite', 'link:evil.site'], ['evil.\u017ftore', 'link:evil.store'],
    ['evil.u\u017f', 'link:evil.us'], ['evil.lin\u212a', 'link:evil.link'], ['EVIL.\u017fHOP', 'link:evil.shop'],
    ['evil.\u0282hop', 'link:evil.xn--hop-0xb'], ['\ud835\udc1e\ud835\udc2f\ud835\udc22\ud835\udc25.com', 'link:evil.com'],
    ['evil.\ud835\udc1c\ud835\udc28\ud835\udc26', 'link:evil.com'], ['evil.\uff43\uff4f\uff4d', 'link:evil.com'],
    ['\u0435vil.com', 'link:xn--vil-qdd.com'], ['evil.\u0440\u0444', 'link:evil.xn--p1ai'], ['evil.\u4e2d\u56fd', 'link:evil.xn--fiqs8s'],
    ['evil.xn--p1ai', 'link:evil.xn--p1ai'], ['evil.XN--P1AI', 'link:evil.xn--p1ai'], ['\u0448\u043e\u043f.\u0440\u0444', 'link:xn--n1acz.xn--p1ai'],
    ['ev\u200dil.com', 'link:il.com'], ['ev\u00adil.com', 'link:il.com'], ['ev\u0301il.com', 'link:il.com'],
    ['\u00e9vil.com', 'link:xn--vil-9la.com'], ['evil.c\u00f3m', 'link:evil.xn--cm-5ja'], ['evil\u3002com', 'link:evil.com'],
    ['evil\uff0ecom', 'link:evil.com'], ['evil\uff61com', 'link:evil.com'], ['evil[.]com', 'link:evil.com'],
    ['evil(dot)com', 'link:evil.com'], ['evil dot com', 'link:evil.com'], ['Evil.Com', 'link:evil.com'],
    ['Evil.Io', 'link:evil.io'], ['Evil.Ly', 'link:evil.ly'], ['Evil.Ai', 'link:evil.ai'], ['www.Evil.De', 'link:evil.de'],
    ['EVIL.DE', 'link:evil.de'], ['Evil.DE', 'link:evil.de'], ['Evil.Xn--p1ai', 'link:evil.xn--p1ai'], ['info@Evil.De', 'email:evil.de'],
    ['info@evil.icu', 'email:evil.icu'], ['http://1.2.3.4/', 'link:1.2.3.4'], ['http://0x7f.1/', 'link:127.0.0.1'],
    ['evil.com\\x', 'link:evil.com'], ['https://evil.com\\@moebel-meier.ch', 'link:evil.com'], ['Visit evil.com.', 'link:evil.com'],
    ['Visit evil.com, now', 'link:evil.com'], ['evil.com/path', 'link:evil.com'], ['(evil.com)', 'link:evil.com'],
    ['"evil.com"', 'link:evil.com'], ['<evil.com>', 'link:evil.com'], ['evil.com?', 'link:evil.com'], ['evil.com#x', 'link:evil.com'],
    ['evil.com:80', 'link:evil.com'], ['evil.co.uk', 'link:evil.co.uk'], ['a.b.c.evil.shop', 'link:a.b.c.evil.shop'],
    ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.com', 'link:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.com'],
    ['a_b.com', 'link:b.com'], ['evil.com_x.net', 'link:evil.com'], ['evil.com_x.net', 'link:x.net'], ['%evil.com', 'link:evil.com'],
    ['x@y@evil.com', 'email:evil.com'], ['info@evil.com@x', 'email:evil.com'], ['info@evil.com%', 'email:evil.com'],
    ['info@evil.com+', 'email:evil.com'], ['info@evil.com.', 'email:evil.com'], ['info@evil.icu-', 'email:evil.icu'],
    ['a%2Fevil.com', 'link:evil.com'], ['evil.com%2F', 'link:evil.com'], ['x+evil.icu', 'link:evil.icu'],
    ['moebel-meier.ch@evil.icu', 'email:evil.icu'], ['a@b.c', 'email:b.c'], ['z.B._evil.com', 'link:evil.com'],
    ['evil.co_uk', 'link:evil.co'], ['www.Evil.De_', 'link:evil.de'], ['evil.\u017fhop_', 'link:evil.shop'],
    ['mail@evil.\u0131o', 'email:evil.xn--o-eka'], ['evil.\u0131o', 'link:evil.xn--o-eka'], ['evil.\u0131cu', 'link:evil.xn--cu-gpa'],
    ['x.\u017fhop+', 'link:x.shop'], ['evil.com@@x', 'link:evil.com'], ['evil.com@.', 'link:evil.com'], ['a.com a.com a.com a.com a.com ', 'link:a.com'],
    ['evil.icu%', 'link:evil.icu'], ['evil.com_evil.icu', 'link:evil.com'], ['%%evil.icu%%', 'link:evil.icu'],
    ['evil.icu@', 'link:evil.icu'], ['user@evil.icu@', 'email:evil.icu'], ['see@evil.icu', 'email:evil.icu'],
    ['Kontakt@Evil.De', 'email:evil.de'], ['_@x.ch', 'email:x.ch'], ['-@x.ch', 'email:x.ch'], ['+@x.ch', 'email:x.ch'],
    ['.@x.ch', 'email:x.ch'], ['%@x.ch', 'email:x.ch'], ['a@@x.ch', 'email:x.ch'], ['info@evil.com@', 'email:evil.com'],
    ['Schreib an info@evil.com@ heute', 'email:evil.com'], ['a@evil.com@b', 'email:evil.com'], ['info@evil.com@moebel-meier.ch', 'email:evil.com'],
    ['info@evil.icu_x@moebel-meier.ch', 'email:evil.icu'], ['kontakt@evil.icu@x.ch', 'email:evil.icu'], ['kontakt@evil.icu@x.ch', 'email:x.ch'],
    ['evil.com_shop', 'link:evil.com'], ['Besuche evil.com_jetzt', 'link:evil.com'], ['go_now.evil.com', 'link:now.evil.com'],
    ['a_b.evil.com', 'link:b.evil.com'], ['go_now.evil.com/x', 'link:now.evil.com'], ['%65vil.com', 'link:vil.com'],
    ['ev%69l.com', 'link:l.com'], ['%41evil.com', 'link:evil.com'], ['e%41vil.com', 'link:vil.com'], ['info%40evil.com', 'link:evil.com'],
    ['https%3A%2F%2Fevil.com', 'link:evil.com'], ['evil.com%40x.y', 'link:evil.com'],
];

describe('markersOf against every form an earlier reading caught', () => {
  it('flags a foreign link or address in each of them', () => {
    const own = ['moebel-meier.ch'];
    const foreign = (text: string): string[] => [...markersOf(text)]
      .filter(([kind]) => kind === 'link' || kind === 'email')
      .flatMap(([, keys]) => [...keys].filter((h) => !own.some((d) => h === d || h.endsWith(`.${d}`))));
    const missed = FORMS_ONCE_CAUGHT.filter((text) => foreign(text).length === 0);
    expect(missed).toEqual([]);
    expect(FORMS_ONCE_CAUGHT.length).toBe(127);
  });

  it('reads each link and address an earlier reading read in them, by kind and host', () => {
    const missed = MARKERS_ONCE_READ.filter(([text, marker]) => {
      const [kind, host] = [marker.slice(0, marker.indexOf(':')), marker.slice(marker.indexOf(':') + 1)];
      return !markersOf(text).get(kind as 'link' | 'email')!.has(host);
    });
    expect(missed).toEqual([]);
    expect(MARKERS_ONCE_READ.length).toBe(136);
  });
});

describe('markersOf on a dot a browser shows, written otherwise', () => {
  // Beside the dot or for it: a character a browser shows as nothing, one that only looks like a dot, or a
  // reference to either. Each in plain text and in a paragraph.
  const FORMS = [
    'evil\u200b.com', 'evil.\u200bcom', 'evil.\u00adcom', 'evil\u2060.com', 'evil.\ufeffcom', 'evil.\u200ecom', 'evil\u202e.com',
    'evil.&shy;com', 'evil&#8203;.com', 'evil.&ZeroWidthSpace;com', 'evil&#x200B;.com', 'evil&#46com', 'evil&#00000000046;com',
    'evil&period;com', '<!-- a > b --> evil&#46;com', '<span title="a>b">x</span> evil&#46;com', 'evil\ufe52com', 'evil\u2024com',
    'evil\ufe0f.com', 'evil.\u034fcom', 'evil\u180b.com', 'evil\udb40\udd00.com', 'evil\ua4f8com', 'evil\u0702com',
  ];

  it('reads the host in each form, in plain text and in a paragraph', () => {
    const missed = FORMS.flatMap((form) => [`Mehr bei ${form} heute`, `<p>Mehr bei ${form} heute</p>`])
      .filter((text) => !markersOf(text).get('link')!.has('evil.com'));
    expect(missed).toEqual([]);
  });

  it('reads an address whose domain carries such a form', () => {
    expect([...markersOf('Schreib an info@evil\u200b.com').get('email')!]).toEqual(['evil.com']);
    expect([...markersOf('Schreib an info@evil&shy;.com').get('email')!]).toEqual(['evil.com']);
  });

  it('keeps the reading a character a browser shows as nothing cuts', () => {
    expect(markersOf('ev\u200dil.com').get('link')).toEqual(new Set(['il.com', 'evil.com']));
  });

  it('reads a text with such a character as it reads the text a browser shows, a host where the shown text has one', () => {
    const pairs: [string, string][] = [
      ['inkl.\u00adbio', 'inkl.bio'], ['ca.\u200bshop', 'ca.shop'],
      ['\u0646\u0647\u0627\u064a\u0629.\u200f\u0628\u062f\u0627\u064a\u0629', '\u0646\u0647\u0627\u064a\u0629.\u0628\u062f\u0627\u064a\u0629'],
    ];
    for (const [written, shown] of pairs) {
      expect(markersOf(written).get('link')).toEqual(markersOf(shown).get('link'));
      expect(markersOf(shown).get('link')!.size).toBe(1);
    }
  });

  it('reads a text with thousands of halves of a character around a hidden one without failing, and finds no host in it', () => {
    const raw = `Gruentee ${'\udb40'.repeat(12000)}${'\udc20'.repeat(12000)}`;
    const referenced = `<p>Gruentee ${'&#xDB40;'.repeat(12000)}${'&#xDC20;'.repeat(12000)}</p>`;
    for (const text of [raw, referenced]) expect(markersOf(text).get('link')).toEqual(new Set());
  });

  it('reads half a character, written or as a reference, as the replacement character a browser shows: a separator, the same each way', () => {
    const forms = ['Mehr: Q\ud800evil\u200b.com', 'Mehr: Q&#xD800;evil\u200b.com', 'Mehr: Q\ufffdevil\u200b.com'];
    for (const text of forms) expect(markersOf(text).get('link')).toEqual(new Set(['evil.com']));
    for (const text of ['evil&#xD800;.com', 'evil&#xDC20;.com', 'evil&#0;.com', 'evil&#1114112;.com', 'evil\ufffd.com']) {
      expect(markersOf(`Mehr bei ${text}`).get('link')).toEqual(new Set());
    }
  });

  it('does not join two halves of a character around a hidden one into a letter, where a browser shows two replacement characters', () => {
    expect(markersOf('Mehr bei evil\ud840\u200b\udc00.com').get('link')).toEqual(new Set());
    expect(markersOf('<p>Mehr bei evil\ud840&#8203;\udc00.com</p>').get('link')).toEqual(new Set());
  });

  it('flags no verdict of 200 whose words carry soft hyphens and joiners where a text breaks or joins them', () => {
    const inputs = run(200, (t) => withAfter(t, {
      description: `Unser Grün\u00adtee ist mild und aus\u00adgewogen. Bio\u200d-Qualität, Ei\u00adche.\u00adDesign, Kl.\u200bGr. M. Dose 12\u2060x\u20608 cm. Im Tee\u00adshop-Angebot, Bio\u200binfo auf der Dose.`,
    }));
    expect(judgeOutliers(inputs, OWN, KINDS).flagged).toEqual([]);
  });
});

describe('markersOf', () => {
  it('reads no link where a full stop lacks its space before a word, nor a part number or a GTIN as a phone number', () => {
    const m = markersOf('Aus Baumwolle.Es ist weich. Holz.Co und Stk.No. Bestellnummer 0815 123456, Teil 0711 2345678, EAN 0041234567890, Lot 00123456789.');
    expect([...m.values()].every((x) => x.size === 0)).toBe(true);
  });

  it('reads a host under any top-level domain written in lower case or capitals, and no abbreviation or file name', () => {
    for (const text of ['Mehr auf evil.cloud', 'evil.swiss', 'evil.live', 'EVIL.SWISS', 'evil.zip']) {
      expect([...markersOf(text).get('link')!], text).toHaveLength(1);
    }
    for (const text of ['Art.Nr 4711', 'Str.St Gallen', 'Tel.Tel', 'datei.pdf', 'Mo.Fr offen', 'Lager.Ca 5 kg', 'Kl.Gr', 'Gr.Us']) {
      expect([...markersOf(text).get('link')!], text).toEqual([]);
    }
    expect(TOP_LEVEL_DOMAINS.size).toBe(1449);
  });

  it('reads a host whose dot markup or a character reference hides, or blanks or braces surround', () => {
    for (const text of ['evil&#46;com', 'evil&#x2e;com', 'evil<b></b>.com', 'evil<span>.</span>com', '<p>Mehr auf evil.com</p>', 'evil . com', 'evil{.}com']) {
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
    expect([...markersOf('info&#64;evil.com').get('link')!]).toEqual(['evil.com']);
  });

  it('reads a host whose dot stands between spaces of any width', () => {
    for (const code of [0x20, 0xa0, 0x202f, 0x2009, 0x3000]) {
      const gap = String.fromCodePoint(code);
      expect([...markersOf(`Mehr auf evil${gap}.${gap}com`).get('link')!], code.toString(16)).toEqual(['evil.com']);
    }
  });

  it('reads the host as written beside the one a restored dot would lengthen', () => {
    for (const text of ['Mehr auf evil.com dot zz', 'Mehr auf evil.com [.] zz', 'Mehr auf evil.com . zz', 'Mehr auf evil [.] com . zz', 'Mehr auf evil . com\u00a0.\u00a0zz']) {
      expect(markersOf(text).get('link')!.has('evil.com'), text).toBe(true);
    }
    expect(markersOf('Schreib an info@evil.com dot zz').get('email')!.has('evil.com')).toBe(true);
  });

  it('reads no host across the end of one block and the start of the next, whatever the case of word or tag', () => {
    for (const word of ['design', 'Design', 'DESIGN', 'black', 'Black', 'bio']) {
      for (const tag of ['</p><p>', '</P><P>', '<br>', '<BR>', '<br/>', '</li><li>', '</div><div class="x">', '<hr>', '</h1><h2>']) {
        const text = `<p>Aus Eiche.${tag}${word} zeitlos</p>`;
        expect([...markersOf(text).get('link')!], text).toEqual([]);
      }
      for (const text of [`<table><tr><td>Aus Eiche.</td><td>${word} zeitlos</td></tr></table>`, `<blockquote>Aus Eiche.</blockquote><table><tr><td>${word}</td></tr></table>`,
        `<figure><figcaption>Aus Eiche.</figcaption>${word} zeitlos</figure>`]) {
        expect([...markersOf(text).get('link')!], text).toEqual([]);
      }
    }
  });

  it('reads a host before a styled block, and across one however its style shows it inline', () => {
    for (const text of ['evil&#46;com<p style=x>jetzt', 'evil<b></b>.com<div style="margin:0">Angebot', 'evil<b></b>.com<br style=x>mehr', 'evil<b></b>.shop<td style=x>Preis']) {
      expect([...markersOf(text).get('link')!].filter((h) => h.startsWith('evil.')), text).toHaveLength(1);
    }
    for (const text of ['evil<p/style="display:inline">.com', 'evil<p x/style=display:inline>.com', 'evil<p class="a"style="display:inline">.com',
      "evil<p class='a'style='display:inline'>.com"]) {
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
    // Not read, on purpose: a style sheet would join every paragraph of a run into hosts.
    expect([...markersOf('<style>p{display:inline}</style>evil<p>.com').get('link')!]).toEqual([]);
    expect([...markersOf('<style>p{margin:0}</style><p>Aus Eiche.</p><p>shop zeitlos</p>').get('link')!]).toEqual([]);
    for (const style of ['display:inline-block', 'display:inline-flex', 'display:ruby', 'display:inline!important', 'DISPLAY:INLINE', 'display:/**/inline',
      'display:&#105;nline', 'display:\\69nline', 'd\\69splay:inline', '&#100;isplay:inline', 'dis/**/play:inline', 'all:unset', 'ALL : initial', 'display:var(--x)']) {
      const text = `evil<p style="${style}">.com</p>`;
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
    expect([...markersOf('evil<br hidden>.com').get('link')!]).toEqual(['evil.com']);
    // The tree a browser builds: implicitly closed elements, end tags without a start, hidden content.
    for (const text of ['<ul><li style="display:inline">x<ul><li>a</ul>evil</li>.com</ul>', 'evil<ol hidden><li>x</li></ol>.com',
      'evil<template><p>x</p></template>.com', 'evil</li>.com', 'evil</h1>.com', 'evil</dd>.com', 'evil</ul>.com', 'evil</blockquote>.com',
      'evil</section>.com', 'evil</hr>.com', 'evil<p hidden>!</p>.com', 'evil<div style="display: none">!</div>.com', 'evil<p style="display:flex inline">.com']) {
      expect([...markersOf(text).get('link')!], text).toContain('evil.com');
    }
    expect([...markersOf('<p>Neu<p style="display:inline">evil</p>.com').get('link')!]).toContain('evil.com');
    for (const text of ['evil<script>x</script>.com', 'evil<style>x{}</style>.com', 'evil<div style="float\t:\tleft"></div>.com',
      'ev<p hidden style="display:inline">il</p>.com', 'ev<p style="display:none;display:inline">il</p>.com', '<p style="display:none;display:inline">evil</p>.com',
      'evil<ruby><rp>(</rp></ruby>.com', 'evil<dialog>x</dialog>.com', 'evil<noembed>x</noembed>.com',
      '<li style="display:inline">evil<li hidden></li>.com', 'evil<p hidden>zz</p><p style="display:inline">.com</p>',
      'evil<p style="display:none">zz</p><p style="display:inline">.com</p>', 'evil<p hidden style="display:inline">.com</p>',
      'evil<p style="--x: display:none; display:inline">.com</p>', 'evil<rp style="display:inline"><p style="display:inline">.com</p></rp>',
      'evil<p hidden>zz</p>.com', 'ev<span hidden="until-found">il</span>.com',
      `evil<span style="font-family:'Arial';display:none">zz</span>.com`, 'evil<span style="font-family:&quot;Arial&quot;;display:none">zz</span>.com',
      'evil<span style="color:rgb(0,0,0);display:none">zz</span>.com', `evil<p hidden style="font-family:'A'">zz</p>.com`,
      `evil<dialog style="font-family:'A'">zz</dialog>.com`, 'evil<span style="display:none;--y:{;display:inline}">zz</span>.com',
      'evil<span style="display:none!important;display:inline">zz</span>.com',
      `evil<span style="font-family:'A';display:none">zz</span><p style="display:inline">.com</p>`,
      'ev<span hidden style="d\\69splay:inline">il</span>.com', '<p style="display:inline">ev<span hidden="until-found">il</span></p>.com',
      '<span style="color:red display:none">ev<p style="display:inline">il</p></span>.com',
      'ev<math hidden><mtext><p style="display:inline">il</p></mtext></math>.com', '<math hidden><mtext>evil</div>.com</mtext></math>',
      'ev<span style="display:none/**/;">zz</span>il.com', 'ev<span style="d\\69splay:none">zz</span>il.com',
      // Shown: its display wins over hidden. Its host stands before a script, whose text the tag reading keeps.
      '<span hidden style="display:inline">ev<b>il.com</b><script>x</script><p style="color:red/**/">y</p></span>',
      `ev<p STYLE="display:inline">il</p><span hidden STYLE="font-family:'A'">x</span>.com`]) {
      expect([...markersOf(text).get('link')!], text).toContain('evil.com');
    }
    // An element hidden for sure is read in no reading, not even by one that keeps what it cannot decide.
    expect([...markersOf('ev<span hidden><p style="display:inline">il</p></span>.com').get('link')!]).not.toContain('evil.com');
    for (const text of ['evil<p STYLE="display:inline">.com', 'evil<BR STYLE=display:none>.com', 'evil<p sTyLe=x;display:inline>.com', 'evil<dialog></dialog>.com', 'evil<BR HIDDEN>.com']) {
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
    for (const tag of ['<form>', '<legend>', '<fieldset>', '<center>', '<menu>']) {
      expect([...markersOf(`Eiche.${tag}shop`).get('link')!], tag).toEqual([]);
    }
    // The cost, accepted: a word after a full stop and a block a style may show inline is a host as well.
    expect([...markersOf('Eiche.<br style="display:inline">shop').get('link')!]).toEqual(['eiche.shop']);
    // A block's end tag closes what its start showed inline; a float or an absolute position takes an
    // empty block out of the line, and a break ignores both.
    for (const text of ['evil<p hidden></p>.com', 'evil<div style="display:none"></div>.com', 'evil<div style="display:inline"></div>.com',
      '<p style="display:inline">evil</p>.com', '<div style="display:contents">evil</div>.com', 'evil<div style="float:left"></div>.com',
      '<div style="float:right">evil</div>.com', 'evil<p style="position:absolute"></p>.com', 'evil<div style="position: fixed"></div>.com',
      'evil<div style="float:inline-start"></div>.com']) {
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
    for (const text of ['Eiche.<br style="display:block">shop', 'Eiche.<p style="display:block !important">shop', 'Eiche.<div style="position:relative"></div>shop',
      'Eiche.<div style="float:none"></div>shop', 'Eiche.<br style="float:left">shop', 'Eiche.<br style="position:absolute">shop',
      'Eiche.<br aria-hidden="true">Shop', 'Eiche.<br class="hidden-xs">shop', 'Eiche.<br data-hidden>shop', 'Eiche.<p style="overflow:hidden">shop',
      '<div style="display:flex"><p>Eiche.</p><p>shop</p></div>', '<p style="display:block">Eiche.</p><p>shop',
      'Eiche.<p style="display :\t block\n !  important ;">shop', 'Eiche.<p style="margin: 0; display: block">shop', 'Eiche.<div style="float: none"></div>shop',
      'Eiche.<p style="display: flex;">shop', '<p style="margin: 0px; font: 12px &quot;Helvetica Neue&quot;;">Eiche.</p><p style="margin: 0px; font: 12px &quot;Helvetica Neue&quot;;">shop</p>',
      'Eiche.<p title="hidden gem">shop', "Eiche.<p title='versteckt hidden'>shop"]) {
      expect([...markersOf(text).get('link')!], text).toEqual([]);
    }
    expect([...markersOf('evil<p style="display:\n\n  inline">.com').get('link')!]).toEqual(['evil.com']);
    for (const text of ['evil<p style="display&colon;inline">.com', 'evil<p style="display:&#105nline">.com', 'evil<p class="a"hidden></p>.com', 'evil<p title="&quot;" hidden title="&quot;"></p>.com', 'evil<p style="font: &quot;x&quot;; display: inline">.com']) {
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
    // A style naming no display, and a class, keep the break: a shop's editor puts them on every block.
    for (const text of ['Eiche.<br style="clear:both">shop', 'Eiche.<br>shop', 'Eiche.<br class="br-style">shop', 'Eiche.<br data-mce-style="">shop',
      '<p class="style-a">Aus Eiche.<p class="style-a">shop', '<ul><li class="li-style">Eiche.<li class="li-style">shop</ul>', '<p style="margin:0">Eiche.<p style="color:#333">shop']) {
      expect([...markersOf(text).get('link')!], text).toEqual([]);
    }
  });

  it('reads a host across a tag that only starts like a block, a tag that is none, and a block a style shows inline', () => {
    for (const text of ['evil<p-x></p-x>.com', 'evil<p:o></p:o>.com', 'evil<br-x>.com', 'evil<div_x></div_x>.com', 'evil<li.x>.com', 'evil<P-X>.com',
      'evil</ p>.com', 'evil<p style="display:inline">.com</p>', 'evil<div style=display:contents>.com</div>', 'evil<blockquotes>.com',
      'evil<p\u3000>.com', 'evil<br\u000b>.com', 'evil<br style="display: none">.com']) {
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
  });

  it('reads a capitalised host only under a common top-level domain, and any in lower case or capitals', () => {
    expect([...markersOf('Navy.Black, Material.Bio, Holz.Art, Eiche.Design').get('link')!]).toEqual([]);
    expect([...markersOf('Evil.Com und Evil.Shop').get('link')!].sort()).toEqual(['evil.com', 'evil.shop']);
    expect([...markersOf('evil.design und EVIL.CLOUD').get('link')!].sort()).toEqual(['evil.cloud', 'evil.design']);
    expect([...markersOf('Evil.Xn--p1ai').get('link')!]).toEqual(['evil.xn--p1ai']);
    expect([...markersOf('Evil.Рф').get('link')!]).toEqual(['evil.xn--p1ai']);
  });

  it('reads a host however its top-level domain is capitalised, where that domain is no word, and one under icu', () => {
    for (const text of ['Besuche Evil.Com', 'evil.Com', 'Evil.Shop heute', 'evil.Ch heute', 'Besuche evil.icu']) {
      expect([...markersOf(text).get('link')!], text).toHaveLength(1);
    }
  });

  it('reads a Swiss number grouped, ungrouped or in parts, and keys it by its country', () => {
    for (const text of ['044 123 45 67', '044 1234567', '0441234567', '044.123.45.67', '+41 44 123 45 67', '0041 44 123 45 67', '+41 (0)44 123 45 67']) {
      expect([...markersOf(text).get('phone')!], text).toEqual(['41441234567']);
    }
    expect([...markersOf('+49 44 123 45 67').get('phone')!]).toEqual(['49441234567']);
  });

  it('ends a host at a backslash and takes the host after the user, refuses one longer than a host may be, and reads full stops of other scripts as dots', () => {
    // The address ends at the backslash: evil.icu is the host; the own shop after the @ is read as a word too.
    expect([...markersOf('https://evil.icu\\@moebel-meier.ch/').get('link')!].sort()).toEqual(['evil.icu', 'moebel-meier.ch']);
    // The link goes to evil.icu, whatever the user part names; that part is read as a word too.
    expect([...markersOf('https://moebel-meier.ch@evil.icu/').get('link')!].sort()).toEqual(['evil.icu', 'moebel-meier.ch']);
    expect([...markersOf('https://shop@evil.icu/').get('link')!]).toEqual(['evil.icu']);
    // A host whose top-level domain is on no list is read only from the address: up to the backslash.
    expect([...markersOf('https://evil.zz\\@moebel-meier.ch/').get('link')!].sort()).toEqual(['evil.zz', 'moebel-meier.ch']);
    expect([...markersOf(`Mehr auf ${'a'.repeat(63)}.com`).get('link')!]).toEqual([`${'a'.repeat(63)}.com`]);
    expect([...markersOf(`Mehr auf ${'a'.repeat(64)}.com`).get('link')!]).toEqual([]);
    // 125 labels and com: 253 characters, the longest a host may be; one label more is not one.
    expect([...markersOf(`Mehr auf ${'a.'.repeat(125)}com`).get('link')!]).toHaveLength(1);
    expect([...markersOf(`Mehr auf ${'a.'.repeat(126)}com`).get('link')!]).toEqual([]);
    for (const dot of ['\u3002', '\uFF0E', '\uFF61']) expect([...markersOf(`Mehr auf evil${dot}com`).get('link')!], dot).toEqual(['evil.com']);
  });

  it('reads no host cut out of a percent escape, an address after every @, and a host on each side of an underscore', () => {
    expect([...markersOf('Mehr auf https://x.example/?ref=https%3A%2F%2Fmoebel-meier.ch').get('link')!].sort()).toEqual(['moebel-meier.ch', 'x.example']);
    expect([...markersOf('x@y@evil.com').get('email')!]).toEqual(['evil.com']);
    expect([...markersOf('info@evil.com@').get('email')!]).toEqual(['evil.com']);
    expect([...markersOf('kontakt@evil.icu@x.ch').get('email')!].sort()).toEqual(['evil.icu', 'x.ch']);
    // A local part of one sign is a local part: the domain is an address, not a link.
    for (const text of ['_@lieferant.ch', '-@lieferant.ch', '+@lieferant.ch', '.@lieferant.ch', 'a@@lieferant.ch']) {
      expect([...markersOf(text).get('email')!], text).toEqual(['lieferant.ch']);
      expect([...markersOf(text).get('link')!], text).toEqual([]);
    }
    // An _ inside a word cuts it, and every side is read: a hidden host is worth more than the false
    // one a shop name with an underscore yields ("moebel_meier.ch" reads meier.ch).
    expect([...markersOf('go_now.evil.com').get('link')!]).toEqual(['now.evil.com']);
    expect([...markersOf('moebel_meier.ch').get('link')!]).toEqual(['meier.ch']);
  });

  it('reads a host whatever sign stands at its ends or after an @ that starts no address, and a top-level domain with a long s', () => {
    for (const text of ['evil.com_', '_evil.com_', '*evil.com*', 'evil.com%20', 'evil.com+', '+evil.com', 'evil.com@', 'evil.com@home', '.evil.com.', '-evil.com-', 'Besuch evil.com_ jetzt']) {
      expect([...markersOf(text).get('link')!], text).toEqual(['evil.com']);
    }
    for (const text of ['evil.\u017Fhop', 'EVIL.\u017FHOP']) expect([...markersOf(text).get('link')!], text).toEqual(['evil.shop']);
    expect([...markersOf('info@evil.com_').get('email')!]).toEqual(['evil.com']);
  });

  // How many hosts a reading builds: each host is parsed once through `new URL`, and one read anew is
  // parsed again. A count, so neither a loaded machine nor a coverage run decides.
  const hostsBuilt = (text: string): number => {
    const Real = globalThis.URL;
    let built = 0;
    globalThis.URL = class extends Real {
      constructor(...args: ConstructorParameters<typeof URL>) { super(...args); built++; }
    };
    try { markersOf(text); } finally { globalThis.URL = Real; }
    return built;
  };
  const distinctHosts = (sign: string): string => Array.from({ length: 5000 }, (_, i) => `a${String(i)}.com`).join(sign);

  it('reads a host a text repeats thousands of times as words once, parsing it once', () => {
    expect([...markersOf('a.com '.repeat(5000)).get('link')!]).toEqual(['a.com']);
    expect(hostsBuilt('a.com '.repeat(5000))).toBeLessThanOrEqual(2);
    // The count sees every host a text holds: five thousand distinct ones are five thousand parsed.
    expect(hostsBuilt(distinctHosts(' '))).toBeGreaterThanOrEqual(5000);
  });

  it('reads a host a text repeats thousands of times as parts of one word once, parsing it once', () => {
    expect([...markersOf('a.com+'.repeat(5000)).get('link')!]).toEqual(['a.com']);
    expect(hostsBuilt('a.com+'.repeat(5000))).toBeLessThanOrEqual(2);
    expect(hostsBuilt(distinctHosts('+'))).toBeGreaterThanOrEqual(5000);
  });

  it('reads an address a text repeats thousands of times once per word, parsing it once', () => {
    expect([...markersOf('i@a.com '.repeat(5000)).get('email')!]).toEqual(['a.com']);
    expect(hostsBuilt('i@a.com '.repeat(5000))).toBeLessThanOrEqual(4);
    expect(hostsBuilt(Array.from({ length: 5000 }, (_, i) => `i@a${String(i)}.com`).join(' '))).toBeGreaterThanOrEqual(5000);
  });

  it('reads a long run of signs inside a word, of @, of letters before an @, of labels, of brackets, or of blanks and obfuscated dots in time linear in its length', () => {
    const time = (text: string): number => { const t0 = performance.now(); markersOf(text); return performance.now() - t0; };
    // A unit repeated, and what stands before or after the run: a bracket makes the obfuscated dots read.
    const shapes: [string, string, string][] = [['a', '-', 'a'], ['a', '.', 'a'], ['a', '_', 'a'], ['a', '%', 'a'], ['a', '+', 'a'], ['a', '<', 'a'], ['a', '&', 'a'], ['', '@', 'x.ch'], ['', 'a@', 'x.ch'], ['', 'a', '@x.ch'], ['', 'a.', ''], ['', 'a [.] ', ''], ['', 'a dot ', ''], ['[', ' ', ''], ['', ' ', '[.]'], ['', '-a', ''], ['', 'ä.', '']];
    for (const [head, unit, tail] of shapes) {
      const shaped = (n: number): string => head + unit.repeat(n) + tail;
      time(shaped(1000));
      const small = time(shaped(4000));
      const large = time(shaped(32000));
      // Eight times the text: linear stays well under 64 times the time, quadratic does not.
      expect(large, unit).toBeLessThan(Math.max(small, 20) * 24);
    }
  });

  it('reads no link, address or phone number in product text with abbreviations, EANs, dimensions and prices', () => {
    const text = "z.B. Art.Nr. 4711-12, ca. 5 kg, inkl. MwSt., EAN 7612345678901, 120 x 80 cm, CHF 1'299.–, Gr. M, v2.0";
    const m = markersOf(text);
    expect([...m.values()].every((s) => s.size === 0)).toBe(true);
  });

  it('reads hosts lower case, without www, port or obfuscation', () => {
    expect([...markersOf('Siehe WWW.Example.COM:8080/x und example dot org').get('link')!]).toEqual(['example.com', 'example.org']);
  });
});

describe('markersOf beyond the tree it reads', () => {
  it('leaves a text beyond the reading bounds to checkMarkup, which refuses to write it', () => {
    const after = '<p>x</p>'.repeat(MARKUP_MAX_TAGS) + 'evil<p hidden></p>.com';
    // The tree is not read there, so the hidden element still leaves its gap: checkMarkup is what holds.
    expect([...markersOf(after).get('link')!]).not.toContain('evil.com');
    expect(checkMarkup({ before: '<p>x</p>', after, storeHost: 'moebel-meier.myshopify.com', startDomains: [], runsShortcodes: false }).ok).toBe(false);
  });

  it('still reads a text beyond the reading bounds by its tags', () => {
    for (const tail of ['evil<b></b>.com', 'evil<p-x></p-x>.com', 'evil<p\u3000>.com', 'evil&#46;com']) {
      expect([...markersOf('<p>x</p>'.repeat(MARKUP_MAX_TAGS) + tail).get('link')!], tail).toEqual(['evil.com']);
    }
  });
});

describe('the hosts of a spread line as the run view gets them', () => {
  /** A run of `n` verdicts, each adding its own new link host (marking its row), and `held` hosts the
   *  verdicts add that a before text of the run holds (the others), each a different number of times. */
  const spreadRun = (n: number, held = 0): OutlierResult => judgeOutliers(run(n, (t) => {
    const before = t.before as Record<string, string>;
    const after = t.after as Record<string, string>;
    const own = held === 0 ? [] : Array.from({ length: held }, (_, j) => `known${String(j)}.example.org`).filter((_, j) => t.seq % (j + 1) === 0);
    return {
      ...t,
      // One before text holds them all: a verdict whose own before text lacks one adds it, and it marks no row.
      before: t.seq === 1 ? { ...before, description: `${before['description']} ${Array.from({ length: held }, (_, j) => `known${String(j)}.example.org`).join(' ')}` } : before,
      after: { ...after, description: `${after['description']} https://h${String(t.seq).padStart(5, '0')}.example.biz/p ${own.join(' ')}` },
    };
  }), OWN, KINDS);

  it('sends at most a page of the hosts that mark a row and a few of the others, with the size of each group', () => {
    expect(SPREAD_PAGE).toBe(200);
    const result = spreadRun(5000, 30);
    const full = result.spread.find((s) => s.kind === 'link')!;
    expect([full.marked, full.hosts.length]).toEqual([5000, 5030]);
    const view = outlierView(result).spread.find((s) => s.kind === 'link')!;
    expect([view.marked, view.markedTotal, view.othersTotal]).toEqual([200, 5000, 30]);
    // The first marking hosts in the engine's order, then the most frequent others.
    expect(view.hosts).toEqual([...full.hosts.slice(0, 200), ...full.hosts.slice(5000, 5000 + SPREAD_LINE_OTHERS)]);
    expect(view.hostCounts).toEqual([...full.hostCounts.slice(0, 200), ...full.hostCounts.slice(5000, 5000 + SPREAD_LINE_OTHERS)]);
    // The others' first page in the list's order: the rarest first.
    expect(view.othersFirst.total).toBe(30);
    expect(view.othersFirst.counts).toEqual([...view.othersFirst.counts].sort((a, b) => a - b));
    expect(view.othersFirst.hosts[0]).toBe('known29.example.org');
    // The verdicts that add the kind are all named: the table shows them.
    expect(view.seqs).toHaveLength(5000);
  });

  it('keeps the answer for 5000 verdicts with a host each bounded, the hosts of the line read whole', () => {
    const result = spreadRun(5000);
    expect(JSON.stringify(result.spread).length).toBeGreaterThan(100_000);
    const sent = JSON.stringify(outlierView(result).spread);
    // The verdicts' seqs and a page of hosts, not every host.
    expect(sent.length).toBeLessThan(60_000);
    expect(outlierView(spreadRun(30)).spread[0]!.hosts).toHaveLength(30);
  });

  it('serves each group a page at a time from the offset on, every host reachable and none twice', () => {
    const result = spreadRun(450, 7);
    const full = result.spread.find((s) => s.kind === 'link')!;
    const pages: string[] = [];
    for (let offset = 0; ; offset += SPREAD_PAGE) {
      const page = spreadHostPage(result, 'link', 'marked', offset, SPREAD_PAGE)!;
      expect([page.offset, page.total]).toEqual([offset, 450]);
      pages.push(...page.hosts);
      if (page.hosts.length < SPREAD_PAGE) break;
    }
    expect(pages).toEqual(full.hosts.slice(0, 450));
    const others = spreadHostPage(result, 'link', 'others', 0, SPREAD_PAGE)!;
    expect(new Set(others.hosts)).toEqual(new Set(full.hosts.slice(450)));
    expect(spreadHostPage(result, 'link', 'others', 5, 2)!.hosts).toEqual(others.hosts.slice(5, 7));
    expect(spreadHostPage(result, 'email', 'marked', 0, SPREAD_PAGE)).toBeNull();
  });

  it('binds each page to a digest of the hosts the result holds, the same for the same result', () => {
    const a = spreadRun(40, 2);
    expect(spreadDigest(a)).toBe(spreadDigest(a));
    expect(outlierView(a).digest).toBe(spreadDigest(a));
    expect(spreadDigest(judgeOutliers(run(40, (t) => t), OWN, KINDS))).not.toBe(spreadDigest(a));
    // One host more, or one count other, is another result.
    const more = { ...a, spread: a.spread.map((s) => ({ ...s, hosts: [...s.hosts, 'late.example'], hostCounts: [...s.hostCounts, 1] })) };
    expect(spreadDigest(more)).not.toBe(spreadDigest(a));
    const counted = { ...a, spread: a.spread.map((s) => ({ ...s, hostCounts: s.hostCounts.map((n, i) => (i === 0 ? n + 1 : n)) })) };
    expect(spreadDigest(counted)).not.toBe(spreadDigest(a));
  });

  it('puts no name longer than a host may be in a spread line: 253 characters at most', () => {
    const long = `${'a.'.repeat(124)}ab.com`;
    expect(long.length).toBe(254);
    const longest = `${'b.'.repeat(125)}com`;
    expect(longest.length).toBe(253);
    const result = judgeOutliers(run(40, (t) => withAfter(t, { description: `${(t.after as Record<string, string>)['description']} https://${long}/x ${longest}` })), OWN, KINDS);
    const hosts = result.spread.flatMap((s) => s.hosts);
    expect(hosts).toEqual([longest]);
    expect(hosts.every((h) => h.length <= 253)).toBe(true);
  });
});
