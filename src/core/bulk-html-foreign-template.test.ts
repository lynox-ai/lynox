/**
 * A `template` outside the HTML namespace (in SVG or MathML) is an ordinary element with no
 * template content: the checks that compare two values of an HTML field read it as one and answer.
 */
import { describe, it, expect } from 'vitest';
import { droppedTagsOf, sameHtmlField } from './bulk-html.js';

const FOREIGN = ['<svg><template><g></g></template></svg>', '<math><template><mi>x</mi></template></math>'];

describe('a template in SVG or MathML', () => {
  it('is read by the dropped-stretch scan without throwing, and holds no dropped stretch', () => {
    for (const v of FOREIGN) expect(droppedTagsOf(`<p>a</p>${v}`)).toEqual([]);
  });

  it('is compared by sameHtmlField without throwing, as the same field where only the spelling of a tag differs', () => {
    for (const v of FOREIGN) {
      expect(sameHtmlField(`<p>a<br/></p>${v}`, `<p>a<br></p>${v}`)).toBe(true);
      expect(sameHtmlField(`<p>a</p>${v}`, `<p>b</p>${v}`)).toBe(false);
    }
  });

  it('still reads an HTML template\'s content for a dropped stretch', () => {
    expect(droppedTagsOf('<template><p>a</p><body onload="x()"></template>')).toEqual(['<body onload="x()">']);
  });
});
