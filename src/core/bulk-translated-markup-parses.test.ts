/**
 * How often the translation rule parses: the source once, the target a fixed number of times, so
 * its work stays a constant times what one bounded parse costs. A later check that parses again
 * fails here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const parsed = vi.hoisted(() => [] as string[]);
vi.mock('parse5', async (importOriginal) => {
  const actual = await importOriginal<typeof import('parse5')>();
  const getFragmentParser = actual.Parser.getFragmentParser.bind(actual.Parser);
  class CountedParser extends actual.Parser {
    static override getFragmentParser(...args: Parameters<typeof getFragmentParser>): ReturnType<typeof getFragmentParser> {
      const parser = getFragmentParser(...args);
      const write = parser.tokenizer.write.bind(parser.tokenizer);
      parser.tokenizer.write = (chunk: string, isLastChunk: boolean): void => {
        parsed.push(chunk);
        write(chunk, isLastChunk);
      };
      return parser;
    }
  }
  return {
    ...actual,
    Parser: CountedParser,
    parseFragment: (...args: Parameters<typeof actual.parseFragment>) => {
      const html = args.find((a): a is string => typeof a === 'string');
      if (html !== undefined) parsed.push(html);
      return actual.parseFragment(...args);
    },
  };
});

const { checkTranslatedMarkup } = await import('./bulk-html.js');

const SOURCE = '<p>Kaltgepresstes <strong>Olivenöl</strong> aus\u00a0Kreta.</p><!-- intern --><ul><li>500 ml</li></ul>';
// A no-break space, so the serialisation (`&nbsp;`) is another string than the target.
const TARGET = '<p>Huile d\'<strong>olive</strong> pressée à froid de\u00a0Crète.</p><ul><li>500 ml</li></ul>';

describe('the parses of one translation check', () => {
  beforeEach(() => { parsed.length = 0; });

  it('parses the source once and the target a fixed number of times, never one string twice', () => {
    const r = checkTranslatedMarkup(SOURCE, TARGET);
    expect(r.ok).toBe(true);
    // The source; the target bounded and with source positions; the target with each end mark; the
    // serialisation the rule writes.
    expect(parsed.filter((v) => v === SOURCE)).toHaveLength(1);
    expect(parsed.filter((v) => v.startsWith(TARGET))).toHaveLength(4);
    expect(parsed).toHaveLength(6);
    expect(parsed.filter((v) => v === TARGET)).toHaveLength(2);
  });
});
