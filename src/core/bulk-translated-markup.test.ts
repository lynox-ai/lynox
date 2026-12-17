/**
 * A translated product description against the text it translates (`checkTranslatedMarkup`): the
 * target keeps the source's markup and adds none, and what passes is written as the serialisation
 * of the tree that was checked. The store keeps a translation byte for byte and filters nothing,
 * so this rule is the only bound on what a translation run writes into the shop.
 */
import { describe, it, expect, vi } from 'vitest';
import { defaultTreeAdapter } from 'parse5';
import { checkTranslatedMarkup, droppedTagsOf } from './bulk-html.js';
import { MARKUP_MAX_BYTES } from './html-tree.js';

const SOURCE = '<p>Kaltgepresstes <strong>Olivenöl</strong> &amp; Kräuter\u00a0aus Kreta.</p>\n'
  + '<ul>\n<li>500 ml</li>\n<li>Ernte 2026</li>\n</ul>\n'
  + '<p><a href="https://example.com/x?a=1&amp;b=2" title="Mehr erfahren">Mehr</a><br><img src="https://cdn.shopify.com/s/files/x.png" alt="Flasche"></p><!-- intern -->\n'
  + '<p class="lead">Ende &amp; Schluss</p>';
const TARGET = '<p>Huile d\'<strong>olive</strong> pressée à froid &amp; herbes\u00a0de Crète.</p>\n'
  + '<ul>\n<li>500 ml</li>\n<li>Récolte 2026</li>\n</ul>\n'
  + '<p><a href="https://example.com/x?a=1&amp;b=2" title="En savoir plus">Plus</a><br><img src="https://cdn.shopify.com/s/files/x.png" alt="Bouteille"></p>\n'
  + '<p class="lead">Fin &amp; conclusion</p>';

const reason = (source: string, target: string): string | null => {
  const r = checkTranslatedMarkup(source, target);
  return r.ok ? null : r.reason;
};

describe('a translated description against its source', () => {
  it('passes a translation that keeps the source\'s markup and translates its text, title and alt', () => {
    const r = checkTranslatedMarkup(SOURCE, TARGET);
    // The serialisation spells a no-break space as `&nbsp;`; the store keeps those bytes.
    expect(r).toEqual({ ok: true, serialized: TARGET.replace('\u00a0', '&nbsp;') });
  });

  it('writes the serialisation of the tree it checked, never the value as given, and no comment', () => {
    const r = checkTranslatedMarkup('<p class="lead">Ende &amp; Schluss</p><!-- intern -->', '<P CLASS=lead>Fin &#x26; conclusion</P><!-- glissé -->');
    expect(r).toEqual({ ok: true, serialized: '<p class="lead">Fin &amp; conclusion</p>' });
  });

  it('passes the spaces French typography puts before punctuation, which the source does not hold', () => {
    expect(reason('<p>Preis: 10 CHF</p>', '<p>Prix\u00a0: 10\u202fCHF</p>')).toBeNull();
  });

  it('passes two sentences drawn into one paragraph the source has, and a relative link it holds', () => {
    expect(reason('<p>Eins. Zwei.</p><p><a href="/products/x">Mehr</a></p>', '<p>Un et deux.</p><p><a href="/products/x">Plus</a></p>')).toBeNull();
  });

  it('passes the layout attributes and editor marks a store writes, where the source holds them byte for byte', () => {
    expect(reason('<p data-mce-fragment="1">Text</p>', '<p data-mce-fragment="1">Texte</p>')).toBeNull();
    const table = (cell: string): string => `<table border="1" cellpadding="4"><caption>${cell}</caption><colgroup><col width="50%"></colgroup><tbody><tr><td align="center" valign="top" scope="row">${cell}</td></tr></tbody></table>`;
    expect(reason(table('Menge'), table('Quantité'))).toBeNull();
  });

  it('passes a mail and a phone link the source holds, and a style of colours only', () => {
    expect(reason('<p><a href="mailto:info@example.com">Mail</a> <a href="tel:+41441234567">Tel</a></p>', '<p><a href="mailto:info@example.com">Courriel</a> <a href="tel:+41441234567">Tél</a></p>')).toBeNull();
    expect(reason('<p style="color:rgb(0, 0, 0)">Text</p>', '<p style="color:rgb(0, 0, 0)">Texte</p>')).toBeNull();
  });
});

describe('what no translation may carry, even where its source does', () => {
  it('refuses a script, a frame, a form, a template or an inline SVG the source holds too', () => {
    for (const el of ['<script>x()</script>', '<iframe src="https://example.com"></iframe>', '<form></form>', '<template><p>x</p></template>', '<svg><a href="https://example.com">x</a></svg>']) {
      expect(reason(`<p>Text</p>${el}`, `<p>Texte</p>${el}`)).toBe('element_not_allowed');
    }
  });

  it('refuses an event handler, srcdoc or formaction the source holds too', () => {
    expect(reason('<p onclick="x()">Text</p>', '<p onclick="x()">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" onerror="x()"></p>', '<p><img src="https://cdn.shopify.com/x.png" onerror="x()"></p>')).toBe('attribute_not_allowed');
    expect(reason('<p srcdoc="x">Text</p>', '<p srcdoc="x">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<p formaction="https://example.com">Text</p>', '<p formaction="https://example.com">Texte</p>')).toBe('attribute_not_allowed');
  });

  it('refuses an editor mark the editor turns back into a link, a source or a style, the source holding it too', () => {
    expect(reason('<p data-mce-style="color:red">Text</p>', '<p data-mce-style="color:red">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<p><a href="/x" data-mce-href="/x">Mehr</a></p>', '<p><a href="/x" data-mce-href="/x">Plus</a></p>')).toBe('attribute_not_allowed');
  });

  it('refuses an attribute with a prefix or one a browser reads for loading, the source holding it too', () => {
    expect(reason('<p><a xlink:href="https://example.com">Mehr</a></p>', '<p><a xlink:href="https://example.com">Plus</a></p>')).toBe('attribute_not_allowed');
    expect(reason('<p><img srcset="https://example.com/x.png 1x"></p>', '<p><img srcset="https://example.com/x.png 1x"></p>')).toBe('attribute_not_allowed');
  });

  it('refuses a script URL or a data URL the source holds too', () => {
    expect(reason('<p><a href="javascript:x()">Mehr</a></p>', '<p><a href="javascript:x()">Plus</a></p>')).toBe('url_scheme');
    expect(reason('<p><img src="data:image/svg+xml,x"></p>', '<p><img src="data:image/svg+xml,x"></p>')).toBe('url_scheme');
    expect(reason('<p><a href="https://exa&#1;mple.com">Mehr</a></p>', '<p><a href="https://exa&#1;mple.com">Plus</a></p>')).toBe('url_scheme');
  });

  it('refuses a style that loads or escapes, the source holding it too', () => {
    expect(reason('<p style="background:url(https://example.com/x.png)">Text</p>', '<p style="background:url(https://example.com/x.png)">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<p style="background:u\\72l(x)">Text</p>', '<p style="background:u\\72l(x)">Texte</p>')).toBe('attribute_not_allowed');
    const set = '<p style=\'background-image:image-set("https://example.com/p.png" 1x)\'>T</p>';
    expect(reason(set, set)).toBe('attribute_not_allowed');
    const fade = '<p style=\'background-image:cross-fade("https://example.com/a.png", "https://example.com/b.png", 50%)\'>T</p>';
    expect(reason(fade, fade)).toBe('attribute_not_allowed');
  });
});

describe('markup beyond the source', () => {
  it('refuses an inline element or a link the source does not hold', () => {
    expect(reason('<p>Olivenöl</p>', '<p><strong>Huile</strong></p>')).toBe('markup_beyond_source');
    expect(reason('<p><a href="https://example.com/x">Mehr</a></p>', '<p><a href="https://evil.example/x">Plus</a></p>')).toBe('markup_beyond_source');
  });

  it('refuses a link whose URL differs from the source\'s in any byte, a language path included', () => {
    expect(reason('<p><a href="https://example.com/de/x">Mehr</a></p>', '<p><a href="https://example.com/fr/x">Plus</a></p>')).toBe('markup_beyond_source');
  });

  it('refuses a translated attribute where the source has none of that name', () => {
    expect(reason('<p><img src="https://cdn.shopify.com/x.png"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"></p>')).toBe('markup_beyond_source');
    expect(reason('<p><a href="https://example.com/x">Mehr</a></p>', '<p><a href="https://example.com/x" title="Voir">Plus</a></p>')).toBe('markup_beyond_source');
    // The source's title is no alt: a translated attribute keeps its name.
    expect(reason('<p><img title="Flasche" width="40"></p>', '<p><img alt="Bouteille" width="40"></p>')).toBe('markup_beyond_source');
  });

  it('refuses a block the source does not hold, a split paragraph, or blocks in another order', () => {
    expect(reason('<p>Eins. Zwei.</p>', '<p>Un.</p><p>Deux.</p>')).toBe('block_structure');
    expect(reason('<h2>Titel</h2><p>Text</p>', '<p>Texte</p><h2>Titre</h2>')).toBe('block_structure');
    expect(reason('<p>Text</p>', '<p class="lead">Texte</p>')).toBe('block_structure');
  });

  it('refuses an inline element moved out of the block the source has it in', () => {
    expect(reason('<p><strong>Eins</strong></p><p>Zwei</p>', '<p>Un</p><p><strong>Deux</strong></p>')).toBe('inline_moved');
  });

  it('refuses a hidden character the source does not hold as often', () => {
    const zwsp = String.fromCodePoint(0x200b);
    expect(reason('<p>Olivenöl</p>', `<p>Huile${zwsp} d'olive</p>`)).toBe('hidden_char');
    expect(reason(`<p>Oliven${zwsp}öl</p>`, `<p>Hui${zwsp}le d'oli${zwsp}ve</p>`)).toBe('hidden_char');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>', `<p><img src="https://cdn.shopify.com/x.png" alt="Bou${zwsp}teille"></p>`)).toBe('hidden_char');
    expect(reason('<p><a href="https://example.com/x" title="Mehr">Mehr</a></p>', `<p><a href="https://example.com/x" title="Pl${zwsp}us">Plus</a></p>`)).toBe('hidden_char');
  });

  it('refuses a hidden character the source holds in its text when it moves into an attribute', () => {
    expect(reason('<p>Oli&shy;ven</p><p><img src="https://cdn.shopify.com/x.png" alt="F"></p>', '<p>Olive</p><p><img src="https://cdn.shopify.com/x.png" alt="B&shy;ou"></p>')).toBe('hidden_char');
  });

  it('takes nothing from what the source holds inside a template', () => {
    expect(reason('<template><a href="https://example.com/x">x</a></template><p>T</p>', '<p><a href="https://example.com/x">x</a>T</p>')).toBe('markup_beyond_source');
  });

  it('refuses a URL, a www. or an address in a translated attribute that the source does not state', () => {
    const src = '<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>';
    expect(reason(src, '<p><img src="https://cdn.shopify.com/x.png" alt="Voir www.evil.example"></p>')).toBe('attribute_text_mark');
    expect(reason(src, '<p><img src="https://cdn.shopify.com/x.png" alt="Écrivez à a@evil.example"></p>')).toBe('attribute_text_mark');
    expect(reason(src, '<p><img src="https://cdn.shopify.com/x.png" alt="Voir https://evil.example/x"></p>')).toBe('attribute_text_mark');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="Flasche von www.example.com"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille de www.example.com"></p>')).toBeNull();
    expect(reason('<p><a href="https://example.com/x" title="Mehr">Mehr</a></p>', '<p><a href="https://example.com/x" title="Voir www.evil.example">Plus</a></p>')).toBe('attribute_text_mark');
  });

  it('refuses a tag opener in a translated attribute beyond what the source\'s attributes of that name hold', () => {
    const src = '<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"><a href="https://example.com/x" title="Mehr">Mehr</a></p>';
    expect(reason(src, '<p><img src="https://cdn.shopify.com/x.png" alt="<img src=x onerror=y()>"><a href="https://example.com/x" title="Plus">Plus</a></p>')).toBe('attribute_text_mark');
    for (const opener of ['<b', '</b', '<!x', '<?x']) {
      expect(reason(src, `<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"><a href="https://example.com/x" title="a ${opener} c">Plus</a></p>`)).toBe('attribute_text_mark');
    }
    // A `<` before a space or a digit opens no tag, in the source as in the target.
    expect(reason(src, '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"><a href="https://example.com/x" title="a > b, 1 <2">Plus</a></p>')).toBeNull();
    const young = '<p><img src="https://cdn.shopify.com/x.png" alt="für Kinder < 3 Jahre"></p>';
    expect(reason(young, '<p><img src="https://cdn.shopify.com/x.png" alt="<img src=x onerror=alert(1) "></p>')).toBe('attribute_text_mark');
    // The source's openers in a title vouch for none in an alt.
    const titled = '<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"><a href="https://example.com/x" title="Tipp: <b>neu</b>">Mehr</a></p>';
    expect(reason(titled, '<p><img src="https://cdn.shopify.com/x.png" alt="<b>neu</b>"><a href="https://example.com/x" title="Plus">Plus</a></p>')).toBe('attribute_text_mark');
    expect(reason(titled, '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"><a href="https://example.com/x" title="Astuce : <b>nouveau</b>">Plus</a></p>')).toBeNull();
    // The source's tags vouch for the same tags only, with what they carry.
    expect(reason(titled, '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"><a href="https://example.com/x" title="Astuce : <b onmouseover=alert(1)>nouveau</b>">Plus</a></p>')).toBe('attribute_text_mark');
    expect(reason(titled, '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"><a href="https://example.com/x" title="Astuce : <b-x>nouveau</b>">Plus</a></p>')).toBe('attribute_text_mark');
    expect(reason(titled, '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"><a href="https://example.com/x" title="Astuce : </ x>nouveau">Plus</a></p>')).toBe('attribute_text_mark');
    // A tag the source's attribute holds as raw text vouches for none that runs.
    const raw = '<p><img src="https://cdn.shopify.com/x.png" alt="Code: <textarea><img src=x onerror=alert(1)></textarea>"></p>';
    expect(reason(raw, '<p><img src="https://cdn.shopify.com/x.png" alt="<img src=x onerror=alert(1)>"></p>')).toBe('attribute_text_mark');
    expect(reason(raw, '<p><img src="https://cdn.shopify.com/x.png" alt="Code : <textarea><img src=x onerror=alert(1)></textarea>"></p>')).toBe('attribute_text_mark');
    // A quote opens a value only right after `=`.
    const unquoted = `<p><a href="https://example.com/x" title="Tipp: <b a='x' b=y'z c=&quot;w>q&quot; d='>neu</b>">Mehr</a></p>`;
    expect(reason(unquoted, `<p><a href="https://example.com/x" title="<b a='x' b=y'z c=&quot;w>q&quot; d='>' onmouseover=alert(1) x>neu</b>">Plus</a></p>`)).toBe('attribute_text_mark');
    // A quoted `>` ends no tag.
    const quoted = '<p><a href="https://example.com/x" title="Tipp: <b title=&quot;x>y&quot;>neu</b>">Mehr</a></p>';
    expect(reason(quoted, '<p><a href="https://example.com/x" title="Astuce : <b title=&quot;x>y&quot;>nouveau</b>">Plus</a></p>')).toBeNull();
    expect(reason(quoted, '<p><a href="https://example.com/x" title="<b title=&quot;x>&quot; onmouseover=alert(1) x=&quot;&quot;>neu</b>">Plus</a></p>')).toBe('attribute_text_mark');
    expect(reason(titled, '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"><a href="https://example.com/x" title="<img src=x onerror=alert(1)><x">Plus</a></p>')).toBe('attribute_text_mark');
    // A bracket in the text is no attribute's: the text is escaped when serialised.
    expect(reason('<p>a &lt;b&gt; c</p>', '<p>a &lt;b&gt; c</p>')).toBeNull();
  });

  it('refuses a host named without a scheme, and one that merely begins a host the source names', () => {
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Commandez sur evil-shop.example/fr"></p>')).toBe('attribute_text_mark');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="Flasche https://shop.example.com/x"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille https://shop.example.co"></p>')).toBe('attribute_text_mark');
  });

  describe('reads a host in each form a reader follows', () => {
    const src = '<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>';
    const alt = (text: string): string => `<p><img src="https://cdn.shopify.com/x.png" alt="${text}"></p>`;
    const ch = (cp: number): string => String.fromCodePoint(cp);
    const forms: Array<[string, string]> = [
      ['an elision', "Commandez sur l'evil-shop.example"],
      ['an Italian elision', "Ordina dall'evil-shop.example"],
      ['an arrow before it', `Commande ${ch(0x2192)}evil-shop.example`],
      ['a dash before it', `Commande ${ch(0x2014)}evil-shop.example`],
      ['a colon before it', 'Info:evil.example'],
      ['a scheme without slashes', 'Voir https:evil.example'],
      ['slashes without a scheme', 'Voir //evil.example/x'],
      ['an IPv4 address with a path', 'Voir 203.0.113.7/x'],
      ['one-letter labels without a path', 'Voir x.co'],
      ['full-width letters', `Voir ${'evil'.split('').map((c) => ch(c.codePointAt(0)! + 0xFEE0)).join('')}.example`],
      ['an ideographic dot', `Voir evil${ch(0x3002)}example`],
      ['an internationalised host', `Voir ${ch(0xE9)}vil.example`],
      ['a punycode top label', 'Voir evil.xn--p1ai'],
      ['a slash before it', 'siehe/evil.example'],
    ];
    for (const [name, text] of forms) {
      it(`refuses one with ${name} the source does not name, and passes it where the source does`, () => {
        expect(reason(src, alt(text))).toBe('attribute_text_mark');
        expect(reason(alt(text), alt(text))).toBeNull();
      });
    }
  });

  it('refuses a foreign host joined after one the source names, for every character that may join them', () => {
    const src = '<p><img src="https://cdn.shopify.com/x.png" alt="Flasche shop.example.com"></p>';
    const alt = (text: string): string => `<p><img src="https://cdn.shopify.com/x.png" alt="${text}"></p>`;
    const joins = [0x2192, 0x21D2, 0x2013, 0x2014, 0x2019, 0x2018, 0x2022].map((cp) => String.fromCodePoint(cp))
      .concat(["'", '\\', '|', ',', '(', ')', '?', '&', '=', ';', '+', '*', '~', '!', '_', '%', '$']);
    for (const join of joins) {
      expect(reason(src, alt(`Bouteille shop.example.com${join}evil.example`)), `join ${join}`).toBe('attribute_text_mark');
    }
    expect(reason(src, alt('Bouteille shop.example.com'))).toBeNull();
  });

  it('takes a word with a dot before a letter in a translated attribute only from the source, in every script and spelling', () => {
    const src = '<p><img src="https://cdn.shopify.com/x.png" alt="Olivenöl-Flasche, z.B. 0.5l"></p>';
    const alt = (text: string): string => `<p><img src="https://cdn.shopify.com/x.png" alt="${text}"></p>`;
    const dot = String.fromCodePoint(0x3002);
    // A host before a Chinese full stop and the next sentence, or with an ellipsis or a full-width
    // or ideographic dot at its end.
    for (const text of [`访问 evil.example${dot}产自克里特岛`, `访问evil.example${dot}产自克里特岛`, `evil.example${dot}`, `Mehr unter evil.example${String.fromCodePoint(0x2026)}`,
      `evil.example${String.fromCodePoint(0xFF0E)}`, `evil${String.fromCodePoint(0xFF0E)}example`, `evil${String.fromCodePoint(0xFF61)}example`, `evil${String.fromCodePoint(0x2024)}example`,
      `购买 evil${dot}xn--p1ai`, `見て${dot}evil.рф`, `${String.fromCodePoint(0x915, 0x902, 0x92A, 0x928, 0x940)}.${String.fromCodePoint(0x92D, 0x93E, 0x930, 0x924)}`,
      'evil-.example', '//evil', 'a@evil', 'javascript:x', '10.0.0.1']) {
      expect(reason(src, alt(text)), text).toBe('attribute_text_mark');
    }
    // Two sentences joined by an ideographic full stop read as one word: the check does not tell
    // them from a host, and refuses what the source does not hold.
    expect(reason(src, alt(`オリーブオイルのボトル${dot}クレタ島産`))).toBe('attribute_text_mark');
    expect(reason(src, alt(`オリーブオイルのボトル${dot} クレタ島産`))).toBeNull();
    // An abbreviation the source holds passes, one it does not is refused; a decimal is no mark.
    expect(reason(src, alt('Flasche, z.B. 0.5l'))).toBeNull();
    expect(reason(src, alt('Bouteille, p.ex. 0.5l'))).toBe('attribute_text_mark');
    expect(reason(src, alt('Bouteille 0,5 l, 1.5l'))).toBeNull();
    // A label before a colon names no scheme; an ellipsis between words joins no labels.
    expect(reason(src, alt('Technical Data: 0.5l'))).toBeNull();
    expect(reason(src, alt('Tel: 044 000 00 00'))).toBeNull();
    expect(reason(src, alt(`香浓${String.fromCodePoint(0x2026, 0x2026)}回味无穷`))).toBeNull();
    expect(reason(src, alt(`Mehr${String.fromCodePoint(0x2026)}entdecken`))).toBeNull();
    // A script scheme counts whatever follows its colon, in any case and spelling.
    for (const text of ['javascript:;alert(1)', 'javascript: alert(1)', 'javascript:&#9;alert(1)', 'JavaScript:alert(1)', 'VBSCRIPT: x', 'javascript&#58;alert(1)', 'vbscript:', 'Mehr:javascript:x']) {
      expect(reason(src, alt(text)), text).toBe('attribute_text_mark');
    }
    // No source vouches for a script scheme, one naming the language included.
    const course = '<p>Kurs: JavaScript für Einsteiger, javascript:</p><p><img src="https://cdn.shopify.com/x.png" alt="javascript: Buch"></p>';
    expect(reason(course, '<p>Cours : JavaScript pour débutants, javascript:</p><p><img src="https://cdn.shopify.com/x.png" alt="JavaScript: alert(1)"></p>')).toBe('attribute_text_mark');
    expect(reason(course, '<p>Cours : JavaScript pour débutants, javascript:</p><p><img src="https://cdn.shopify.com/x.png" alt="javascript: Livre"></p>')).toBe('attribute_text_mark');
    // A URL parser drops a tab, a line feed and a carriage return; so does this reading, for a
    // scheme, `//` and `@`.
    expect(reason(src, alt('java&#9;script:alert(1)'))).toBe('attribute_text_mark');
    expect(reason(src, alt('java&#10;script:alert(1)'))).toBe('attribute_text_mark');
    expect(reason(src, alt('/&#9;/evil'))).toBe('attribute_text_mark');
    // A line break after a sentence joins no host.
    const sentences = '<p><img src="https://cdn.shopify.com/x.png" alt="Kaltgepresst.&#10;Aus Kreta."></p>';
    expect(reason(sentences, alt('Pressée à froid.&#10;De Crète.'))).toBeNull();
  });

  it('passes a mark the source names, wrapped in other punctuation', () => {
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="Flasche https://shop.example.com/x."></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille (https://shop.example.com/x)"></p>')).toBeNull();
    expect(reason('<p>Mehr auf shop.example.com</p><p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>', '<p>Plus sur shop.example.com</p><p><img src="https://cdn.shopify.com/x.png" alt="Bouteille, shop.example.com"></p>')).toBeNull();
  });
});

describe('Liquid and shortcodes, as the bytes written spell them', () => {
  it('refuses a Liquid opener the source does not hold, also one spelled with character references', () => {
    expect(reason('<p>Olivenöl</p>', '<p>Huile {{ shop.name }}</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl</p>', '<p>Huile &#123;&#123; shop.name &#125;&#125;</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl</p>', '<p>Huile &lbrace;% if x %&rbrace;</p>')).toBe('template_syntax');
    // Left open, so no Liquid tag is read: the opener alone counts.
    expect(reason('<p>Olivenöl</p>', '<p>Huile &#123;&#123; shop.name</p>')).toBe('template_syntax');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille {{ shop.name }}"></p>')).toBe('template_syntax');
  });

  it('counts what the source\'s bytes spell, a comment that splits an opener joining nothing', () => {
    expect(reason('<p>{<!-- -->{ shop.name }}</p>', '<p>{{ shop.name }}</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl</p>', '<p>Huile &#91;gallery&#93;</p>')).toBe('template_syntax');
  });

  it('takes from the source only a tag it runs: none spelled with character references, none where nothing runs it', () => {
    const tag = '{{ shop.secret }}';
    const target = `<p>Huile ${tag}</p>`;
    // Spelled with references in the stored bytes, so inert there; written raw by the target.
    expect(reason('<p>Olivenöl &#123;&#123; shop.secret &#125;&#125;</p>', target)).toBe('template_syntax');
    expect(reason('<p>Olivenöl &lbrace;&lbrace; shop.secret &rbrace;&rbrace;</p>', target)).toBe('template_syntax');
    // Inside a Liquid raw or comment block, also one left open to the end.
    expect(reason(`<p>Olivenöl {% raw %}${tag}{% endraw %}</p>`, target)).toBe('template_syntax');
    expect(reason(`<p>Olivenöl {%- comment -%}${tag}{%- endcomment -%}</p>`, target)).toBe('template_syntax');
    expect(reason(`<p>Olivenöl {% raw %}${tag}</p>`, target)).toBe('template_syntax');
    // Inside an HTML comment, a template's content, or raw text.
    expect(reason(`<p>Olivenöl <!-- ${tag} --></p>`, target)).toBe('template_syntax');
    expect(reason(`<p>Olivenöl</p><template><p>${tag}</p></template>`, target)).toBe('template_syntax');
    expect(reason(`<p>Olivenöl</p><script>var t = "${tag}";</script>`, target)).toBe('template_syntax');
    expect(reason(`<p>Olivenöl</p><textarea>${tag}</textarea>`, target)).toBe('template_syntax');
    // A closing inside an attribute ends no template: what follows stays inert.
    expect(reason(`<p>Olivenöl</p><template><p title="</template>">${tag}</p></template>`, target)).toBe('template_syntax');
    // A shortcode in the same places.
    expect(reason('<p>Olivenöl <!-- [gallery] --></p>', '<p>Huile [gallery]</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl &#91;gallery&#93;</p>', '<p>Huile [gallery]</p>')).toBe('template_syntax');
    // Where the source runs it, the target may keep it.
    expect(reason(`<p>Olivenöl ${tag}</p>`, target)).toBeNull();
    expect(reason(`<p>Olivenöl <!-- intern --> ${tag}</p>`, target)).toBeNull();
    expect(reason(`<p>Olivenöl {% raw %}x{% endraw %}</p><p>${tag}</p>`, `<p>Huile {% raw %}x{% endraw %}</p><p>${tag}</p>`)).toBeNull();
  });

  it('drops a source tag whose opener stands where nothing runs, with everything the tag holds', () => {
    // Liquid reads `{% # … %}` as one comment; its opener is in an HTML comment, so cutting the
    // comment out first would leave `{{ evil }}` standing as a tag of the source.
    expect(reason('<p><!-- {% # -->{{ evil }} %}</p>', '<p>{{ evil }}</p>')).toBe('template_syntax');
    expect(reason('<p><img alt="<!--">{% # x -->{{ evil }} %}</p>', '<p>{{ evil }}</p>')).toBe('template_syntax');
    // A shortcode opened in raw text runs to the first `]`, the one of the tag after it.
    expect(reason('<p><script>[x </script>[evil]</p>', '<p>[evil]</p>')).toBe('template_syntax');
    // An opener inside such a tag counts for nothing either.
    expect(reason('<p><!-- {% # -->{{ shop %}</p>', '<p>Huile {{ shop</p>')).toBe('template_syntax');
    // What an end tag carries is dropped by the browser.
    expect(reason('<p>a</p [evil]>', '<p>[evil]</p>')).toBe('template_syntax');
  });

  it('takes the source\'s template tags in their order, none dropped, none added, none moved', () => {
    const tag = '{{ product.title }}';
    // A Liquid block keeps its tags around what it holds.
    expect(reason(`<p>Olivenöl {% comment %}intern{% endcomment %} ${tag}</p>`, `<p>Huile {% comment %}interne{% endcomment %} ${tag}</p>`)).toBeNull();
    expect(reason(`<p>Olivenöl {% comment %}intern{% endcomment %} ${tag}</p>`, `<p>Huile ${tag}</p>`)).toBe('template_syntax');
    expect(reason(`<p>Olivenöl {% comment %}${tag}{% endcomment %}</p>`, `<p>Huile {% comment %}{% endcomment %}${tag}</p>`)).toBe('template_syntax');
    // A tag lifted out of the block that keeps it from running.
    expect(reason('<p>{% if false %}{{ shop.secret }}{% endif %} Olivenöl</p>', '<p>{{ shop.secret }} Huile</p>')).toBe('template_syntax');
    expect(reason('<p>{% if false %}{{ shop.secret }}{% endif %} Olivenöl</p>', '<p>{% if false %}{% endif %}{{ shop.secret }} Huile</p>')).toBe('template_syntax');
    expect(reason('<p>{% if false %}{{ shop.secret }}{% endif %} Olivenöl</p>', '<p>{% if false %}{{ shop.secret }}{% endif %} Huile</p>')).toBeNull();
    // Reordered, dropped, or one more of the same.
    expect(reason('<p>[a] Olivenöl [b]</p>', '<p>[b] Huile [a]</p>')).toBe('template_syntax');
    expect(reason('<p>[a] Olivenöl [b]</p>', '<p>[a] Huile</p>')).toBe('template_syntax');
    expect(reason('<p>[a] Olivenöl</p>', '<p>[a] Huile [a]</p>')).toBe('template_syntax');
    // A comment tag with words after its name, and a `doc` block: what they hold stays inside.
    expect(reason(`<p>{% comment note %}${tag}{% endcomment %} Olivenöl</p>`, `<p>${tag} Huile</p>`)).toBe('template_syntax');
    expect(reason(`<p>{% doc %}${tag}{% enddoc %} Olivenöl</p>`, `<p>${tag} Huile</p>`)).toBe('template_syntax');
  });

  it('reads every Liquid span of the source, also one in a comment, raw text or an escape, and no shortcode from such places', () => {
    // An `{% if %}` hidden in comments keeps the output between them inside its block.
    expect(reason('<p><!-- {% if false %} -->{{ evil }}<!-- {% endif %} --></p>', '<p>{{ evil }}</p>')).toBe('template_syntax');
    expect(reason(`<p>[${'[ {% if false %} ]'}]{{ evil }}[${'[ {% endif %} ]'}]</p>`, '<p>{{ evil }}</p>')).toBe('template_syntax');
    // A source with Liquid where the browser shows nothing vouches for no Liquid: comments are never
    // written, so the one that keeps the comment is refused too; one with no Liquid passes.
    expect(reason('<p><!-- {% if false %} -->{{ evil }}<!-- {% endif %} --></p>', '<p><!-- {% if false %} -->{{ evil }}<!-- {% endif %} --></p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl <!-- {{ x }} --></p>', '<p>Huile {{ x }}</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl <!-- {{ x }} --></p>', '<p>Huile</p>')).toBeNull();
    expect(reason('<p>Olivenöl</p><template><p>{{ x }}</p></template>', '<p>Huile {{ x }}</p>')).toBe('template_syntax');
    // A shortcode pair around raw text: WordPress reads the raw text as text and runs the pair.
    expect(reason('<p><textarea>[hide]</textarea>[evil]<textarea>[/hide]</textarea></p>', '<p>[evil]</p>')).toBe('template_syntax');
    // WordPress takes every stretch from a `<` to the next `>` for markup, and runs no shortcode in
    // one it cannot read as a tag; one in an attribute runs filtered.
    expect(reason('<p>Kinder <12 Jahre: [rabatt]</p>', '<p>[rabatt] pour les enfants de moins de 12 ans</p>')).toBe('template_syntax');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="Größe [gallery] > 5"></p>', '<p>[gallery] Taille 5 <img src="https://cdn.shopify.com/x.png" alt="Taille"></p>')).toBe('template_syntax');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="[gallery]"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Taille > 5 [gallery]"></p>')).toBe('template_syntax');
    expect(reason('<p><img src="https://cdn.shopify.com/x.png" alt="[gallery]"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="[gallery]"></p>')).toBe('template_syntax');
    // An escaped enclosing shortcode runs to its own escaped closing, past a `]]` inside it.
    expect(reason(`<p>[${'[code]a'}]] [evil] [/code]] Olivenöl</p>`, '<p>Huile [evil] [/code]</p>')).toBe('template_syntax');
  });

  it('vouches for no tag in a source Liquid cannot read, or in a WordPress escape, and writes no escape', () => {
    // An output that ends at its first `}`, and an opener without its closer.
    expect(reason('<p>{{ a } {% # }}{{ evil }} %}</p>', '<p>{{ evil }}</p>')).toBe('template_syntax');
    expect(reason('<p>{% # {{ evil }}</p>', '<p>{{ evil }}</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl</p>', '<p>Huile {{ shop</p>')).toBe('template_syntax');
    // A shortcode in doubled brackets is shown, not run; with one closing bracket fewer it runs. An
    // escaped block runs nothing inside.
    const shown = `[${'[evil]'}]`;
    expect(reason(`<p>${shown} Olivenöl</p>`, `<p>[${'[evil]'} Huile</p>`)).toBe('template_syntax');
    expect(reason(`<p>${shown} Olivenöl</p>`, '<p>[evil] Huile</p>')).toBe('template_syntax');
    expect(reason('<p>[[code]x [evil] y[/code]] Olivenöl</p>', '<p>[evil] Huile</p>')).toBe('template_syntax');
    expect(reason(`<p>${shown} Olivenöl</p>`, `<p>${shown} Huile</p>`)).toBe('template_syntax');
    // What an end tag carries in a quoted value, or a bogus end tag, the browser drops.
    expect(reason('<p>a</p x=">{{ evil }}">', '<p>a {{ evil }}</p>')).toBe('template_syntax');
    expect(reason('<p>a</ {{ evil }}></p>', '<p>a {{ evil }}</p>')).toBe('template_syntax');
    expect(reason('<p><a href="https://example.com/x" href="{{ evil }}">b</a></p>', '<p><a href="https://example.com/x">b {{ evil }}</a></p>')).toBe('template_syntax');
  });

  it('reads the inert stretches and template tags of a source in time that grows with its length', () => {
    const fill = (unit: string, prefix: string, bytes: number): string => prefix + unit.repeat(Math.floor((bytes - prefix.length - 64) / unit.length));
    const units: [string, string][] = [['</script ', '<p>a</p><textarea>'], ['{{ a }', '<p>a '], ['{%a%}', '<p>a '], ['[a', '<p>a '], ['[[a]', '<p>a '], ['</p ', '<p>a</p>']];
    const timed = (source: string): number => {
      const started = performance.now();
      const result = checkTranslatedMarkup(source, '<p>b</p>');
      // The source reaches the template reading: it is refused there or passes, never before.
      expect(result.ok ? null : result.reason, source.slice(0, 30)).not.toBe('block_structure');
      return performance.now() - started;
    };
    for (const [unit, prefix] of units) {
      const half = timed(fill(unit, prefix, MARKUP_MAX_BYTES / 2));
      const full = timed(fill(unit, prefix, MARKUP_MAX_BYTES));
      // Twice the length in about twice the time; a scan that reads the rest of the value again at
      // every unit takes four times as long.
      expect(full, unit).toBeLessThan(3 * half + 100);
    }
  }, 120_000);

  it('reads a shortcode after a markup declaration in a translated attribute, where it declares nothing', () => {
    const src = '<p>(Neu) [Bio] [Öl] Olivenöl <img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>';
    // The target keeps the source's shortcodes and adds one in an alt, after a `<!` that declares
    // nothing there: a scan that skipped declarations would read none.
    expect(reason(src, '<p>(Nouveau) [Bio] [Öl] huile <img src="https://cdn.shopify.com/x.png" alt="<![CDATA[gallery]"></p>')).toBe('template_syntax');
    expect(reason(src, '<p>(Nouveau) [Bio] [Öl] huile <img src="https://cdn.shopify.com/x.png" alt="<![gallery]"></p>')).toBe('template_syntax');
    // No bracket is written, the source's kept in the text included; dropped, the pair passes.
    expect(reason(src, '<p>(Nouveau) [Bio] [Öl] huile <img src="https://cdn.shopify.com/x.png" alt="Bouteille"></p>')).toBe('template_syntax');
    expect(reason(src, '<p>(Nouveau) Bio, huile <img src="https://cdn.shopify.com/x.png" alt="Bouteille"></p>')).toBeNull();
  });

  it('refuses a Liquid tag other than the one the source holds, and passes the one it holds', () => {
    expect(reason('<p>{{ product.title }}</p>', '<p>{{ shop.secret }}</p>')).toBe('template_syntax');
    expect(reason('<p>{{ product.title }} aus Kreta</p>', '<p>{{ product.title }} de Crète</p>')).toBeNull();
  });

  it('reads a Liquid opener inside another tag as part of that tag', () => {
    expect(reason('<p>{{ x %} {{ y }} {% a {{ x %}</p>', '<p>{% a {{ x %} {{ y }}</p>')).toBe('template_syntax');
  });

  it('writes no shortcode, also one the source holds in the same place', () => {
    expect(reason('<p>Olivenöl</p>', '<p>Huile [gallery id="1"]</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl [gallery id="1"]</p>', '<p>Huile [gallery id="1"]</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl [gallery id="1"]</p>', '<p>Huile</p>')).toBeNull();
    // Neither inside a tag, after a `>` in an attribute, nor straddling a tag.
    expect(reason('<p>[gallery] <img src="https://cdn.shopify.com/x.png" alt="Größe"></p>', '<p><img src="https://cdn.shopify.com/x.png" alt="Taille > 5 [gallery]"></p>')).toBe('template_syntax');
    expect(reason('<p>[evil <img src="https://cdn.shopify.com/x.png" alt="x]"></p>', '<p>[evil <img src="https://cdn.shopify.com/x.png" alt="x]"> mehr ]</p>')).toBe('template_syntax');
    // A bracket inside a Liquid span is written by no translation either.
    expect(reason('<p>{{ a[0] }} Olivenöl</p>', '<p>{{ a[0] }} Huile</p>')).toBe('template_syntax');
    expect(reason('<p>Olivenöl [gallery id="1"]</p>', '<p>Huile [video id="2"]</p>')).toBe('template_syntax');
  });

  it('refuses a bracket opened where no shortcode scan reads one, in an attribute after a markup declaration', () => {
    const src = '<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>';
    expect(reason(src, '<p><img src="https://cdn.shopify.com/x.png" alt="<![gallery id=1]"></p>')).toBe('template_syntax');
    expect(reason(src, '<p><img src="https://cdn.shopify.com/x.png" alt="<![CDATA[gallery id=1]"></p>')).toBe('template_syntax');
  });
});

describe('a translation this check cannot place', () => {
  it('refuses one that ends open or carries a tag the fragment drops', () => {
    expect(reason('<p>Olivenöl</p>', '<p>Huile <img src=x onerror=y ')).toBe('not_canonical');
    expect(reason('<p>Olivenöl</p>', '<p>Huile</p></div>')).toBe('markup_dropped');
  });

  it('refuses one whose tree changes once serialised and parsed again', () => {
    expect(reason('<p>Olivenöl</p>', '<form><div></form><form></form></div>')).toBe('not_canonical');
  });

  // Every check of the rule on a value as long as the bound lets through, built to make a pattern
  // backtrack: a check that reads such a value in more than linear time fails here, not in a review.
  it('reads every value up to the bound in time that grows with its length, also one built to make a pattern backtrack', () => {
    let bytes = 0;
    const fill = (unit: string): string => unit.repeat(Math.floor(bytes / unit.length));
    const img = (alt: string): string => `<p><img src="https://cdn.shopify.com/x.png" alt="${alt}"></p>`;
    const runs = ['a', '.', '@', '(', '[', '<![', '{{', '{%', '{', ':', '/', 'a.', 'a@'];
    const cases = (): Array<[string, string]> => [
      ...runs.map((u): [string, string] => [img('Flasche'), img(fill(u))]),
      ...runs.map((u): [string, string] => ['<p>Text</p>', `<p>${fill(u)}</p>`]),
      ...runs.map((u): [string, string] => [`<p>${fill(u)}</p>`, '<p>Text</p>']),
      ...['a', '(', 'a(', ' (', 'a ('].map((u): [string, string] => ['<p>Text</p>', `<p style="${fill(u)}">Texte</p>`]),
      // A style read past its first function, as long as the bound lets it.
      ['<p>Text</p>', `<p style="${fill('rgb(0,0,0) ')}">Texte</p>`],
      // One long tag without attribute text, copied onto an element in every later block.
      ['<p>Text</p>', `<p><b${' '.repeat(bytes - 4 * 4_900 - 32)}>a${'<p>a'.repeat(4_900)}</b></p>`],
      // One attribute the parser copies onto an element in every later block, on either side.
      ...['title', 'class'].flatMap((name): Array<[string, string]> => {
        const copied = `<p><b ${name}="${'x'.repeat(Math.floor(bytes / 2))}">a${'<p>a'.repeat(4_900)}</b></p>`;
        return [[copied, '<p>a'.repeat(4_901)], ['<p>a'.repeat(4_901), copied]];
      }),
    ];
    // An eighth of the bound first, so a pattern that backtracks fails in seconds: the check runs
    // synchronously and no timeout stops it. A value of a mebibyte takes a few seconds to parse on
    // a loaded runner; a pattern that backtracks over it takes many minutes.
    for (const [size, limit] of [[128 * 1024, 5_000], [MARKUP_MAX_BYTES - 200, 15_000]] as const) {
      bytes = size;
      for (const [source, target] of cases()) {
        const started = performance.now();
        checkTranslatedMarkup(source, target);
        expect(performance.now() - started, `${size}: ${source.slice(0, 40)} → ${target.slice(0, 40)}`).toBeLessThan(limit);
      }
    }
  }, 600_000);

  it('refuses a source past the bound before any other check reads it', () => {
    const r = checkTranslatedMarkup(`<p>${'a'.repeat(MARKUP_MAX_BYTES)}</p>`, '<p><script>x()</script></p>');
    expect(r.ok ? null : r.detail).toBe('The translation or its source is larger or nested deeper than this check reads.');
    // A source the shape check would refuse first, read after the bound all the same.
    const s = checkTranslatedMarkup(`<p>${'a'.repeat(MARKUP_MAX_BYTES)}</p><ul><li>x</li></ul>`, '<p>a</p>');
    expect(s.ok ? null : s.detail).toBe('The translation or its source is larger or nested deeper than this check reads.');
  });

  it('refuses a tree whose parser copied one attribute onto more elements than the bound holds, on either side and before any other check', () => {
    const copied = `<p><b class="${'x'.repeat(4_000)}">a${'<p>a'.repeat(400)}</b></p>`;
    const detail = 'The translation or its source is larger or nested deeper than this check reads.';
    // Each target would be refused otherwise first: open at its end, or with a tag the parser drops.
    for (const [source, target] of [[copied, '<p><script>x()</script></p>'], ['<ul><li>x</li></ul>', copied], ['<p>a</p>', `${copied}<p><img src="x"`], ['<p>a</p>', `${copied}</div>`]] as const) {
      const r = checkTranslatedMarkup(source, target);
      expect(r.ok ? null : r.detail).toBe(detail);
    }
  });

  // Work a tree costs after the parse, counted rather than timed: the reading bounds do not see it.
  it('takes the comments out of a tree of many in work that grows with their number, on either side', () => {
    const flood = `<p>a</p>${'<!---->'.repeat(49_990)}`;
    let work = 0;
    const detach = vi.spyOn(defaultTreeAdapter, 'detachNode');
    detach.mockImplementation(function (this: typeof defaultTreeAdapter, node) {
      work += (node.parentNode?.childNodes.length ?? 0) + 1;
      node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
      node.parentNode = null;
    });
    try {
      const r = checkTranslatedMarkup(flood, '<p>b</p>');
      const s = checkTranslatedMarkup('<p>a</p>', flood);
      expect(r.ok && r.serialized).toBe('<p>b</p>');
      expect(s.ok && s.serialized).toBe('<p>a</p>');
    } finally {
      detach.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(4 * 49_990);
  });

  it('fills the span of a tag the parser copies into every later block once, not once per copy', () => {
    const value = `<p><b${' '.repeat(100_000)}>a${'<p>a'.repeat(4_900)}</b></p>`;
    let filled = 0;
    const fill = Uint8Array.prototype.fill;
    const spy = vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, v: number, start?: number, end?: number) {
      filled += (end ?? this.length) - (start ?? 0);
      return fill.call(this, v, start, end);
    });
    try {
      expect(droppedTagsOf(value)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(filled).toBeLessThanOrEqual(2 * value.length);
  });

  it('passes a style of several colour functions', () => {
    expect(reason('<p style="color:rgb(0,0,0);background:hsl(0,0%,100%)">Text</p>', '<p style="color:rgb(0,0,0);background:hsl(0,0%,100%)">Texte</p>')).toBeNull();
    expect(reason('<p style="color:rgb(0,0,0);background:url(x)">Text</p>', '<p style="color:rgb(0,0,0);background:url(x)">Texte</p>')).toBe('attribute_not_allowed');
  });

  it('refuses one whose serialisation grows past what the check reads', () => {
    const nbsp = '\u00a0'.repeat(180_000);
    expect(reason(`<p>${nbsp}</p>`, `<p>${nbsp}</p>`)).toBe('not_canonical');
  });
});
