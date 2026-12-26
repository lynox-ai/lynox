/**
 * Markup a store's own description carries outside the translation lists, from a named list, passes
 * through a translation as its source holds it (`checkTranslatedMarkup`): a `meta` without
 * `http-equiv`, a stylesheet `link` on Shopify's CDN, a video frame on an exact list of players,
 * `role`, `aria-*` and `id` on a `div` or a `span`, and `tabindex` and data attributes where an
 * element of the same name in the same block of the source holds them. Each stands in the translation in the
 * source's order and byte for byte; anything added, changed, moved, dropped or off the list is
 * refused.
 */
import { describe, it, expect } from 'vitest';
import { checkTranslatedMarkup } from './bulk-html.js';

const reason = (source: string, target: string): string | null => {
  const r = checkTranslatedMarkup(source, target);
  return r.ok ? null : r.reason;
};

const META = '<meta charset="utf-8">';
const SHEET = '<link rel="stylesheet" href="https://cdn.shopify.com/s/files/1/x.css" type="text/css">';
const frame = (src: string, rest = ''): string => `<iframe width="560" height="315" src="${src}"${rest}></iframe>`;
const VIDEO = frame('https://www.youtube.com/embed/abc', ' title="Video"');

describe('the markup a source carries passes through as it stands', () => {
  it('passes a source\'s meta and stylesheet byte for byte, and writes them as they stand', () => {
    const source = `${META}${SHEET}<p>Olivenöl</p>`;
    const target = `${META}${SHEET}<p>Huile</p>`;
    expect(checkTranslatedMarkup(source, target)).toEqual({ ok: true, serialized: target });
  });

  it('passes a video frame on each player of the list, its title translated', () => {
    for (const src of ['https://www.youtube.com/embed/a', 'https://youtube.com/embed/a', 'https://www.youtube-nocookie.com/embed/a', 'https://youtube-nocookie.com/embed/a', 'https://player.vimeo.com/video/1']) {
      expect(reason(`<p>Text</p>${frame(src, ' title="Video ansehen" allowfullscreen=""')}`, `<p>Texte</p>${frame(src, ' title="Voir la vidéo" allowfullscreen=""')}`)).toBeNull();
    }
  });

  it('passes role, aria-* and id on a div and a span, as the source holds them', () => {
    const body = (text: string): string => `<div id="w1" role="region" aria-hidden="true"><p><span aria-label="x" id="s1">${text}</span></p></div>`;
    expect(reason(body('Olivenöl'), body('Huile'))).toBeNull();
  });

  it('passes a meta with a name, a stylesheet for a medium, and the editor mark a store leaves on either', () => {
    const named = '<meta name="viewport" content="width=device-width">';
    expect(reason(`${named}<p>Text</p>`, `${named}<p>Texte</p>`)).toBeNull();
    const media = '<link rel="stylesheet" href="https://cdn.shopify.com/x.css" media="print">';
    expect(reason(`${media}<p>Text</p>`, `${media}<p>Texte</p>`)).toBeNull();
    const marked = `<meta charset="utf-8" data-mce-fragment="1">${frame('https://www.youtube.com/embed/a', ' data-mce-fragment="1"')}`;
    expect(reason(`${marked}<p>Text</p>`, `${marked}<p>Texte</p>`)).toBeNull();
  });

  it('holds nothing for the translation in a source template, and passes none in a translated one', () => {
    expect(reason(`<template>${VIDEO}</template><p>Text</p>`, '<p>Texte</p>')).toBeNull();
    expect(reason(`<template>${VIDEO}</template><p>Text</p>`, `<template>${VIDEO}</template><p>Texte</p>`)).toBe('element_not_allowed');
  });

  it('refuses a meta with http-equiv the source holds too', () => {
    const meta = '<meta http-equiv="refresh" content="0;url=https://example.com">';
    expect(reason(`${meta}<p>Text</p>`, `${meta}<p>Texte</p>`)).toBe('attribute_not_allowed');
  });

  it('refuses an attribute off a passed-through element\'s list, srcdoc on a frame included', () => {
    const doc = frame('https://www.youtube.com/embed/a', ' srcdoc="<p>x</p>"');
    expect(reason(`<p>Text</p>${doc}`, `<p>Texte</p>${doc}`)).toBe('attribute_not_allowed');
    const handler = '<link rel="stylesheet" href="https://cdn.shopify.com/x.css" onload="x()">';
    expect(reason(`${handler}<p>Text</p>`, `${handler}<p>Texte</p>`)).toBe('attribute_not_allowed');
  });

  it('refuses role, aria-* or id on an element other than a div or a span', () => {
    expect(reason('<p role="note">Text</p>', '<p role="note">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<p><a href="/x" id="l">Mehr</a></p>', '<p><a href="/x" id="l">Plus</a></p>')).toBe('attribute_not_allowed');
  });

});

describe('tabindex and a data attribute pass only as the same element of the source holds them', () => {
  it('passes tabindex and data attributes the source holds on the same element, and writes them as they stand', () => {
    const body = (text: string): string =>
      `<div data-id="1" tabindex="0"><p data-not-applicable="">${text}</p><p><a href="/x" tabindex="-1" data-track="cta">Mehr</a></p></div>`;
    const target = body('Huile');
    expect(checkTranslatedMarkup(body('Olivenöl'), target)).toEqual({ ok: true, serialized: target });
  });

  it('passes a data attribute with an underscore in its name, as a page builder writes it', () => {
    const body = (text: string): string => `<div data-element_type="widget" data-widget_type="text-editor.default"><p>${text}</p></div>`;
    expect(reason(body('Text'), body('Texte'))).toBeNull();
  });

  it('refuses a data attribute whose value the translation translates', () => {
    expect(reason('<div data-not-applicable="To be confirmed"><p>Text</p></div>', '<div data-not-applicable="À confirmer"><p>Texte</p></div>')).toBe('attribute_not_allowed');
  });

  it('refuses one the translation adds', () => {
    expect(reason('<p>Text</p>', '<p tabindex="0">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<div><p>Text</p></div>', '<div data-id="1"><p>Texte</p></div>')).toBe('attribute_not_allowed');
  });

  it('refuses one the translation changes', () => {
    expect(reason('<p tabindex="0">Text</p>', '<p tabindex="1">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<div data-id="1"><p>Text</p></div>', '<div data-id="2"><p>Texte</p></div>')).toBe('attribute_not_allowed');
  });

  it('refuses one the translation moves to another element', () => {
    expect(reason('<div data-id="1"><p>Text</p></div>', '<div><p data-id="1">Texte</p></div>')).toBe('attribute_not_allowed');
    expect(reason('<p tabindex="0">Eins</p><p>Zwei</p>', '<p>Un</p><p tabindex="0">Deux</p>')).toBe('block_structure');
    expect(reason('<p><b data-x="1">Eins</b> <i>zwei</i></p>', '<p><b>Un</b> <i data-x="1">deux</i></p>')).toBe('attribute_not_allowed');
  });

  it('refuses the editor\'s own marks and a prefixed name the source holds too', () => {
    expect(reason('<p data-mce-src="/x">Text</p>', '<p data-mce-src="/x">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<p data-mce-bogus="1">Text</p>', '<p data-mce-bogus="1">Texte</p>')).toBe('attribute_not_allowed');
    expect(reason('<p data-="1">Text</p>', '<p data-="1">Texte</p>')).toBe('attribute_not_allowed');
  });

  it('lets a held attribute change places between two elements of one name in one block, as their words do', () => {
    expect(reason('<p><b data-x="1">Eins</b> <b>zwei</b></p>', '<p><b>Un</b> <b data-x="1">deux</b></p>')).toBeNull();
  });

  it('refuses the marks of another rich-text editor and the names script frameworks read, the source holding them too', () => {
    for (const attr of ['data-cke-saved-href="/x"', 'data-cke-pa-onclick="x()"', 'data-hx-on="click: x()"', 'data-wp-text="state.x"', 'data-bs-content="x"', 'data-ng-click="x()"', 'data-bind="html: x"', 'data-mce="1"']) {
      expect(reason(`<p ${attr}>Text</p>`, `<p ${attr}>Texte</p>`)).toBe('attribute_not_allowed');
    }
  });

  it('refuses a held value with a script scheme or a tag, the source holding it too', () => {
    for (const attr of ['data-href="javascript:x()"', 'data-content="&lt;img src=x onerror=x()&gt;"', 'tabindex="javascript:x"']) {
      expect(reason(`<p ${attr}>Text</p>`, `<p ${attr}>Texte</p>`)).toBe('attribute_not_allowed');
    }
  });

  it('refuses a handler the source holds, whatever its data attributes', () => {
    expect(reason('<p data-id="1" onclick="x()">Text</p>', '<p data-id="1" onclick="x()">Texte</p>')).toBe('attribute_not_allowed');
  });

  it('refuses a held attribute inside a source template', () => {
    expect(reason('<template><p data-id="1">x</p></template><p>Text</p>', '<p data-id="1">Texte</p>')).toBe('attribute_not_allowed');
  });

  it('still refuses a changed link target and a dropped meta next to held attributes', () => {
    expect(reason('<p data-id="1"><a href="/a">Mehr</a></p>', '<p data-id="1"><a href="/b">Plus</a></p>')).toBe('markup_beyond_source');
    expect(reason(`${META}<p data-id="1">Text</p>`, '<p data-id="1">Texte</p>')).toBe('block_structure');
  });
});

describe('a stylesheet or a frame off the list is refused, the source holding it too', () => {
  it('refuses a stylesheet on another host, over http, or a link that is not a stylesheet', () => {
    for (const link of [
      '<link rel="stylesheet" href="https://evil.example/x.css">',
      '<link rel="stylesheet" href="https://cdn.shopify.com.evil.example/x.css">',
      '<link rel="stylesheet" href="http://cdn.shopify.com/x.css">',
      '<link rel="stylesheet" href="/x.css">',
      '<link rel="preload" href="https://cdn.shopify.com/x.css">',
      '<link rel="stylesheet">',
    ]) {
      expect(reason(`${link}<p>Text</p>`, `${link}<p>Texte</p>`)).toBe('element_not_allowed');
    }
  });

  it('refuses a frame on another host, a subdomain other than www, another scheme, a port or a user', () => {
    for (const src of [
      'https://example.com/embed/a',
      'https://m.youtube.com/embed/a',
      'https://www.youtube.com.evil.example/embed/a',
      'https://evil.example/www.youtube.com/embed/a',
      'http://www.youtube.com/embed/a',
      'javascript:alert(1)',
      'data:text/html,x',
      'https://www.youtube.com:8443/embed/a',
      'https://u@www.youtube.com/embed/a',
      '//www.youtube.com\\@evil.example/a',
    ]) {
      expect(reason(`<p>Text</p>${frame(src)}`, `<p>Texte</p>${frame(src)}`)).toBe('element_not_allowed');
    }
    expect(reason('<p>Text</p><iframe></iframe>', '<p>Texte</p><iframe></iframe>')).toBe('element_not_allowed');
  });

  it('refuses a frame address with a password', () => {
    const src = 'https://:pw@www.youtube.com/embed/a';
    expect(reason(`<p>Text</p>${frame(src)}`, `<p>Texte</p>${frame(src)}`)).toBe('element_not_allowed');
  });
});

describe('what a translation may not do with markup that passes through', () => {
  it('refuses a stylesheet, a meta or a frame the source does not hold', () => {
    expect(reason(`${SHEET}<p>Olivenöl</p>`, `${SHEET}${SHEET}<p>Huile</p>`)).toBe('block_structure');
    expect(reason('<p>Olivenöl</p>', `${META}<p>Huile</p>`)).toBe('block_structure');
    expect(reason('<p>Olivenöl</p>', `<p>Huile</p>${VIDEO}`)).toBe('block_structure');
  });

  it('refuses one the translation drops, or moves past a block', () => {
    expect(reason(`${META}<p>Olivenöl</p>`, '<p>Huile</p>')).toBe('block_structure');
    expect(reason(`<p>Eins</p>${VIDEO}<p>Zwei</p>`, `<p>Un</p><p>Deux</p>${VIDEO}`)).toBe('block_structure');
    expect(reason(`${META}${SHEET}<p>Olivenöl</p>`, `${SHEET}${META}<p>Huile</p>`)).toBe('block_structure');
  });

  it('refuses one the translation moves into, out of or across an inline element of its block', () => {
    const into = reason(`<p><a href="/x">Mehr</a> ${VIDEO}</p>`, `<p><a href="/x">Plus ${VIDEO}</a></p>`);
    expect(into).toBe('block_structure');
    expect(reason(`<p><a href="/x">Mehr ${VIDEO}</a></p>`, `<p><a href="/x">Plus</a> ${VIDEO}</p>`)).toBe('block_structure');
    expect(reason(`<p><strong>Eins ${VIDEO}</strong> <em>zwei</em></p>`, `<p><strong>Un</strong> <em>deux ${VIDEO}</em></p>`)).toBe('block_structure');
    // Inside the same wrapper it may stand elsewhere in the words, as a translation reorders them.
    expect(reason(`<p><a href="/x">Mehr ${VIDEO} sehen</a></p>`, `<p><a href="/x">Voir ${VIDEO}</a></p>`)).toBeNull();
  });

  it('refuses a frame whose source, allow or sandbox the translation changes', () => {
    const src = (rest: string): string => `<p>Text</p>${frame('https://www.youtube.com/embed/a', rest)}`;
    expect(reason(src(' allow="autoplay"'), src(' allow="autoplay; camera"'))).toBe('block_structure');
    expect(reason(src(' sandbox="allow-scripts"'), src(' sandbox="allow-scripts allow-same-origin"'))).toBe('block_structure');
    expect(reason(src(''), src(' sandbox="allow-scripts"'))).toBe('block_structure');
    expect(reason(`<p>Text</p>${frame('https://www.youtube.com/embed/a')}`, `<p>Texte</p>${frame('https://www.youtube.com/embed/b')}`)).toBe('block_structure');
  });

  it('refuses a frame whose content or attribute order the translation changes', () => {
    const youtube = 'https://www.youtube.com/embed/a';
    expect(reason(`<p>Text</p><iframe src="${youtube}">alt</iframe>`, `<p>Texte</p><iframe src="${youtube}">neu</iframe>`)).toBe('block_structure');
    expect(reason(`<p>Text</p><iframe src="${youtube}" width="1"></iframe>`, `<p>Texte</p><iframe width="1" src="${youtube}"></iframe>`)).toBe('block_structure');
  });

  it('refuses a stylesheet whose address the translation changes', () => {
    const other = SHEET.replace('x.css', 'y.css');
    expect(reason(`${SHEET}<p>Olivenöl</p>`, `${other}<p>Huile</p>`)).toBe('block_structure');
  });

  it('refuses a frame title that names a script, as any translated title', () => {
    expect(reason(`<p>Text</p>${VIDEO}`, `<p>Texte</p>${VIDEO.replace('Video', 'javascript:x()')}`)).toBe('attribute_text_mark');
  });

  it('refuses role, aria-* or id the translation adds, changes or moves to another block', () => {
    expect(reason('<div><p>Text</p></div>', '<div role="region"><p>Texte</p></div>')).toBe('block_structure');
    expect(reason('<div id="a"><p>Text</p></div>', '<div id="b"><p>Texte</p></div>')).toBe('block_structure');
    expect(reason('<p><span aria-label="x">Text</span></p>', '<p><span aria-label="y">Texte</span></p>')).toBe('markup_beyond_source');
    expect(reason('<p><span id="s">Eins</span></p><p>Zwei</p>', '<p>Un</p><p><span id="s">Deux</span></p>')).toBe('inline_moved');
  });

});
