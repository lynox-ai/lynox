import { describe, it, expect } from 'vitest';
import { maskSecretsAndPatterns } from './secret-store.js';

/**
 * `wholeTokenBelow`: a value shorter than the threshold is masked only where it stands alone (no
 * letter or digit on either side); a longer one wherever it occurs. Off by default. Placeholders.
 */

const opts = { wholeTokenBelow: 8 };

describe('the value masks can take a short value only as a whole token', () => {
  it('masks a short value standing alone, at the start, at the end and between punctuation', () => {
    expect(maskSecretsAndPatterns('ab', ['ab'], opts)).toBe('***');
    expect(maskSecretsAndPatterns('ab is here', ['ab'], opts)).toBe('*** is here');
    expect(maskSecretsAndPatterns('here is ab', ['ab'], opts)).toBe('here is ***');
    expect(maskSecretsAndPatterns('key=ab;', ['ab'], opts)).toBe('key=***;');
  });

  it('leaves a short value inside a word or next to a digit in clear', () => {
    expect(maskSecretsAndPatterns('about', ['ab'], opts)).toBe('about');
    expect(maskSecretsAndPatterns('crab', ['ab'], opts)).toBe('crab');
    expect(maskSecretsAndPatterns('ab1', ['ab'], opts)).toBe('ab1');
    expect(maskSecretsAndPatterns('über-abä', ['ab'], opts)).toBe('über-abä');
  });

  it('reads a letter outside the basic plane before the value as a letter', () => {
    expect(maskSecretsAndPatterns('\u{1D400}ab', ['ab'], opts)).toBe('\u{1D400}ab');
  });

  it('masks a value at the threshold wherever it occurs', () => {
    expect(maskSecretsAndPatterns('xxabcdefghxx', ['abcdefgh'], opts)).toBe('xx***xx');
  });

  it('CONTROL: without the option a short value is masked wherever it occurs, as before', () => {
    expect(maskSecretsAndPatterns('about', ['ab'])).toBe('***out');
  });
});
