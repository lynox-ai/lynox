import { describe, it, expect } from 'vitest';
import { approvalScopeOf, markGrantIn } from './approval-view.js';
import { isOwnMark, withoutForeignMarks } from './foreign-marks.js';
import { MANDATE_TAG_PREFIX, principalTag, type RequestPrincipal } from './request-principal.js';

const HELPER: RequestPrincipal = { kind: 'mandate', email: 'helper@example.com', mandateId: 'g-now' };
const OWN = principalTag(HELPER);

// Each tag a stored mark can carry, and whether it is the helper's own.
const TAGS: [string, string, boolean][] = [
  ['its own tag', OWN, true],
  ['another mandate\'s tag', `${MANDATE_TAG_PREFIX}other@example.com`, false],
  ['its address in another spelling', `${MANDATE_TAG_PREFIX}Helper@example.com`, false],
];

describe('which marks are a helper\'s own', () => {
  describe.each([['an earlier grant', 'g-earlier'], ['no grant id', null]] as const)('a mark stored with %s', (_label, grantId) => {
    it.each(TAGS)('%s: naming and masking agree on whether it is the helper\'s own', (_tagLabel, tag, own) => {
      const named = markGrantIn(approvalScopeOf(HELPER)!)(grantId, tag) === 'g-now';
      const shown = withoutForeignMarks({ created_by: tag, created_mandate_id: grantId ?? undefined }, HELPER);
      const masked = shown.created_by !== tag;
      expect(named, 'named as its own grant').toBe(own);
      expect(masked, 'masked as another mandate\'s').toBe(!own);
    });
  });

  it('a reader with no tag of its own owns no mark, not even one without a tag', () => {
    expect(isOwnMark(null, null)).toBe(false);
    expect(isOwnMark(undefined, null)).toBe(false);
    expect(isOwnMark(OWN, null)).toBe(false);
    expect(isOwnMark(OWN, OWN)).toBe(true);
  });
});
