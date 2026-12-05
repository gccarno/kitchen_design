import { describe, it, expect } from 'vitest';
import { alignSequences } from './align';

const eq = <T>(x: T, y: T) => x === y;

describe('alignSequences', () => {
  it('pairs equal sequences one to one', () => {
    expect(alignSequences([1, 2, 3], [1, 2, 3], eq)).toEqual([[0, 0], [1, 1], [2, 2]]);
  });

  it('marks missing and extra elements', () => {
    expect(alignSequences(['sink', 'dw', 'range'], ['sink', 'range', 'fridge'], eq)).toEqual([[0, 0], [1, null], [2, 1], [null, 2]]);
  });

  it('handles empty sides', () => {
    expect(alignSequences<string, string>([], ['x'], eq)).toEqual([[null, 0]]);
    expect(alignSequences<string, string>(['x'], [], eq)).toEqual([[0, null]]);
    expect(alignSequences([], [], eq)).toEqual([]);
  });

  it('keeps order: a swap is one match plus a miss and an extra', () => {
    const out = alignSequences(['a', 'b'], ['b', 'a'], eq);
    expect(out.filter(([i, j]) => i !== null && j !== null)).toHaveLength(1);
    expect(out).toHaveLength(3);
  });

  it('compares different element types through the given test', () => {
    expect(alignSequences([{ kind: 'sink' }], ['sink'], (x, y) => x.kind === y)).toEqual([[0, 0]]);
  });
});
