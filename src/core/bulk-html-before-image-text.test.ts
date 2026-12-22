import { describe, it, expect } from 'vitest';
import { checkMarkup, markupChangesOf } from './bulk-html.js';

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
