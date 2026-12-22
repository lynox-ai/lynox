import { describe, it, expect } from 'vitest';
import { checkMarkup, checkTranslatedMarkup, markupAddedByHost, markupChangesOf } from './bulk-html.js';

// What a before-image holds is read as a page reads it: an element its tree holds only as text, below
// a raw-text parent, is text there too, and vouches for no element the value adds.

const HOST = 'shop.example.com';
const check = (before: string, after: string) => checkMarkup({ before, after, storeHost: HOST, startDomains: [], runsShortcodes: false });
const IMG = '<img src="x" onerror="1">';
const ADDED = `<p>Neu</p>${IMG}`;

describe('a before-image that holds an element only as text', () => {
  it.each(['noscript', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'style'])(
    'vouches for no element the value adds: below %s',
    (parent) => {
      const before = `<p>Alt</p><${parent}><img src=x onerror=1></${parent}>`;
      expect(check(before, ADDED)).toMatchObject({ ok: false, reason: 'new_img' });
      expect(markupChangesOf('body', before, ADDED).added.map((i) => i.element)).toContain('img');
    },
  );

  it('below plaintext too, which holds the rest of the value', () => {
    const before = '<p>Alt</p><plaintext><img src=x onerror=1>';
    expect(check(before, ADDED)).toMatchObject({ ok: false, reason: 'new_img' });
  });

  it('CONTROL: one that holds the element does vouch for it', () => {
    expect(check(`<p>Alt</p>${IMG}`, ADDED)).toEqual({ ok: true });
  });
});

// Browsers now keep what is written inside a `select`, where this parser closes it: a before-image
// holding one may read otherwise on the page than in the tree here, so it holds for nothing.
describe('a before-image that holds a select', () => {
  const SELECT = '<select><option>a</option></select>';

  it('holds for no element the value adds', () => {
    for (const select of [SELECT, '<SELECT name="x"></SELECT>']) {
      const before = `<p>Alt</p>${select}${IMG}`;
      expect(check(before, ADDED)).toMatchObject({ ok: false, reason: 'new_img' });
      expect(markupChangesOf('body', before, ADDED).added.map((i) => i.element)).toContain('img');
    }
  });

  it('holds for no attribute and no linked domain either', () => {
    expect(check(`<p onclick="1">Alt</p>${SELECT}`, '<p onclick="1">Neu</p>')).toMatchObject({ ok: false, reason: 'attribute_not_allowed' });
    expect(check(`<p><a href="https://other.example/x">Alt</a></p>${SELECT}`, '<p><a href="https://other.example/y">Neu</a></p>')).toMatchObject({ ok: false });
  });

  it('lends no domain to a link the value adds outside its HTML', () => {
    const before = `<p><a href="https://other.example/x">Alt</a></p>${SELECT}`;
    for (const added of ['\n[embed]https://other.example/y[/embed]\n', '\nhttps://other.example/y\n', '[video src="https://other.example/y"]']) {
      expect(check(before, `<p>Neu</p>${added}`)).toMatchObject({ ok: false, reason: 'new_link_domain' });
      // CONTROL: without the select, the domain it links to is lent.
      expect(check('<p><a href="https://other.example/x">Alt</a></p>', `<p>Neu</p>${added}`)).toEqual({ ok: true });
    }
  });

  it('still lists what the value removes from it', () => {
    const removed = markupChangesOf('body', `<p>Alt</p>${SELECT}${IMG}`, '<p>Neu</p>').removed.map((i) => i.element);
    expect(removed).toEqual(expect.arrayContaining(['select', 'img']));
  });

  it('CONTROL: the same before-image without the select holds for them', () => {
    expect(check(`<p>Alt</p>${IMG}`, ADDED)).toEqual({ ok: true });
    expect(check('<p onclick="1">Alt</p>', '<p onclick="1">Neu</p>')).toEqual({ ok: true });
    expect(check('<p><a href="https://other.example/x">Alt</a></p>', '<p><a href="https://other.example/y">Neu</a></p>')).toEqual({ ok: true });
  });
});

describe('a text that holds a select, as the source of a translation or the bytes an undo sent', () => {
  const SELECT = '<select><option>a</option></select>';
  const LINKED = '<p>Hi <a href="https://other.example/x">x</a></p>';
  const back = (sent: string, got: string) => markupAddedByHost({ sent, back: got, storeHost: HOST, startDomains: [] });

  it('leaves a translation nothing to keep to', () => {
    expect(checkTranslatedMarkup(`${LINKED}${SELECT}`, '<p>Hallo <a href="https://other.example/x">x</a></p>')).toMatchObject({ ok: false, reason: 'element_not_allowed' });
  });

  it('holds for nothing the host reads back', () => {
    expect(back(`<p>x</p>${SELECT}${IMG}`, `<p>x</p>${IMG}`)).toMatchObject({ ok: false, reason: 'new_img' });
  });

  it('holds for no read-back but the bytes sent themselves', () => {
    const sent = `<p>x</p>${SELECT}${IMG}`;
    expect(back(sent, sent)).toEqual({ ok: true });
    // Kept and moved, or laid out: other bytes, read as the page may read them.
    expect(back(sent, `<p>x</p>${IMG}${SELECT}`)).toMatchObject({ ok: false });
    expect(back(sent, `<p>x</p>\n${SELECT}\n${IMG}`)).toMatchObject({ ok: false });
  });

  it('CONTROL: without the select both hold', () => {
    expect(checkTranslatedMarkup(LINKED, '<p>Hallo <a href="https://other.example/x">x</a></p>')).toMatchObject({ ok: true });
    expect(back(`<p>x</p><p>y</p>${IMG}`, `<p>x</p>${IMG}`)).toEqual({ ok: true });
  });
});
