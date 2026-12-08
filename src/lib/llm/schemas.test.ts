import { describe, it, expect } from 'vitest';
import ok from './__fixtures__/extraction-ok.json';
import bad from './__fixtures__/extraction-bad.json';
import { checkPhotoReading, ExtractedRoomSchema, PhotoReadingSchema, READ_KINDS, type PhotoReadingAnswer } from './schemas';

describe('ExtractedRoomSchema', () => {
  it('accepts a valid extracted room', () => {
    const parsed = ExtractedRoomSchema.parse(ok);
    expect(parsed.confidence).toBeCloseTo(0.78);
    expect(parsed.polygonMm).toHaveLength(4);
    expect(parsed.walls).toHaveLength(4);
    expect(parsed.openings).toHaveLength(2);
  });

  it('rejects confidence outside [0, 1]', () => {
    expect(() => ExtractedRoomSchema.parse(bad)).toThrow();
  });

  it('rejects a polygon with fewer than 3 points', () => {
    const data = { ...ok, polygonMm: [[0, 0], [100, 0]] };
    expect(() => ExtractedRoomSchema.parse(data)).toThrow();
  });

  it('rejects an opening with an unknown kind', () => {
    const data = {
      ...ok,
      openings: [
        {
          wallIdx: 0,
          kind: 'hatch',
          positionMm: 0,
          widthMm: 900,
          heightMm: 2100,
        },
      ],
    };
    expect(() => ExtractedRoomSchema.parse(data)).toThrow();
  });

  it('accepts a wall count that differs from the edge count (checked in refineExtractedRoom)', () => {
    // Pins the contract: the raw schema is per-field only; cross-field
    // consistency is refineExtractedRoom's job.
    const data = { ...ok, walls: [{ thicknessMm: 100 }] };
    expect(() => ExtractedRoomSchema.parse(data)).not.toThrow();
  });

  it('rejects a non-positive wall thickness', () => {
    const data = {
      ...ok,
      walls: [{ thicknessMm: 0 }],
    };
    expect(() => ExtractedRoomSchema.parse(data)).toThrow();
  });

  it('rejects an opening with non-positive width', () => {
    const data = {
      ...ok,
      openings: [
        {
          wallIdx: 0,
          kind: 'door',
          positionMm: 0,
          widthMm: 0,
          heightMm: 2100,
        },
      ],
    };
    expect(() => ExtractedRoomSchema.parse(data)).toThrow();
  });
});

describe('checkPhotoReading', () => {
  const offered = [
    { number: 1, lengthMm: 3000 },
    { number: 2, lengthMm: 4000 },
  ];
  const el = (kind: (typeof READ_KINDS)[number], widthMm: number, fromLeftMm: number | null = null) => ({ kind, widthMm, fromLeftMm, confidence: 0.7 });
  const wall = (n: number, elements: ReturnType<typeof el>[] = []) => ({ wall: n, leftEndVisible: true, rightEndVisible: false, elements });
  const answer = (walls: ReturnType<typeof wall>[]): PhotoReadingAnswer => PhotoReadingSchema.parse({ confidence: 0.6, notes: '', walls });
  const issues = (r: ReturnType<typeof checkPhotoReading>) => (r.ok ? [] : r.issues).join(' ');

  it('accepts a good answer, and a wall with nothing on it', () => {
    expect(checkPhotoReading(answer([wall(1, [el('sink', 800, 600)]), wall(2)]), offered, true).ok).toBe(true);
  });

  it('wants every tagged wall exactly once, and no others', () => {
    expect(issues(checkPhotoReading(answer([wall(1)]), offered, true))).toMatch(/wall 2/i);
    expect(issues(checkPhotoReading(answer([wall(1), wall(1), wall(2)]), offered, true))).toMatch(/more than once/i);
    expect(issues(checkPhotoReading(answer([wall(1), wall(2), wall(5)]), offered, true))).toMatch(/wall 5/i);
  });

  it('lets an untagged photo answer one or two walls, not more', () => {
    const three = [...offered, { number: 3, lengthMm: 3000 }];
    expect(checkPhotoReading(answer([wall(2)]), three, false).ok).toBe(true);
    expect(issues(checkPhotoReading(answer([wall(1), wall(2), wall(3)]), three, false))).toMatch(/one or two/i);
    expect(issues(checkPhotoReading(answer([]), three, false))).toMatch(/one or two/i);
  });

  it('rejects widths and positions that do not fit the wall', () => {
    expect(issues(checkPhotoReading(answer([wall(1, [el('cabinets', 5000)]), wall(2)]), offered, true))).toMatch(/wider/i);
    expect(issues(checkPhotoReading(answer([wall(1, [el('door', 800, -100)]), wall(2)]), offered, true))).toMatch(/fromLeftMm/);
    expect(issues(checkPhotoReading(answer([wall(1, [el('door', 800, 3500)]), wall(2)]), offered, true))).toMatch(/fromLeftMm/);
  });

  it('sorts elements by position when every position is known, and keeps the model order otherwise', () => {
    const sorted = checkPhotoReading(answer([wall(1, [el('range', 760, 2000), el('sink', 800, 300)]), wall(2)]), offered, true);
    expect(sorted.ok && sorted.value.walls[0].elements.map((e) => e.kind)).toEqual(['sink', 'range']);
    const kept = checkPhotoReading(answer([wall(1, [el('range', 760, 2000), el('sink', 800)]), wall(2)]), offered, true);
    expect(kept.ok && kept.value.walls[0].elements.map((e) => e.kind)).toEqual(['range', 'sink']);
  });
});
