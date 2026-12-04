import { describe, expect, it } from 'vitest';
import { chipValues, commitChips } from './chips.js';

describe('commitChips', () => {
  it('a comma turns the text before it into a chip, keeping the rest as the draft', () => {
    expect(commitChips([], 'a@x.test,')).toEqual({ chips: ['a@x.test'], draft: '' });
    expect(commitChips(['a@x.test'], 'b@x.test, c@')).toEqual({ chips: ['a@x.test', 'b@x.test'], draft: 'c@' });
  });

  it('a paste of several commits them all; blanks and duplicates are dropped', () => {
    expect(commitChips(['a@x.test'], ' A@x.test , ,b@x.test', true)).toEqual({ chips: ['a@x.test', 'b@x.test'], draft: '' });
  });

  it('without a comma nothing is committed unless asked', () => {
    expect(commitChips([], 'a@x')).toEqual({ chips: [], draft: 'a@x' });
    expect(commitChips([], '  ', true)).toEqual({ chips: [], draft: '' });
  });

  it('chipValues includes an unfinished draft', () => {
    expect(chipValues(['a@x.test'], ' b@x.test ')).toEqual(['a@x.test', 'b@x.test']);
    expect(chipValues(['a@x.test'], '')).toEqual(['a@x.test']);
  });
});
