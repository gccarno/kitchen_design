import { describe, it, expect } from 'vitest';
import { applyResolution, crossCheck, prepareWall, settle } from './cross-check';
import type { PhotoReading, ReadElement, WallReading } from '../llm/read-photo';
import type { ReadKind } from '../llm/schemas';
import type { Room } from './schemas';

const room: Room = {
  polygon: [
    [0, 0],
    [4000, 0],
    [4000, 3000],
    [0, 3000],
  ],
  walls: ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 })),
  openings: [],
};

type El = ReadKind | [ReadKind, number, number | null];
const el = (e: El): ReadElement =>
  typeof e === 'string' ? { kind: e, widthMm: 600, fromLeftMm: null, confidence: 0.8 } : { kind: e[0], widthMm: e[1], fromLeftMm: e[2], confidence: 0.8 };

const wall = (wallId: string, elements: El[], ends: { left?: boolean; right?: boolean } = {}): WallReading => ({
  wallId,
  leftEndVisible: ends.left ?? true,
  rightEndVisible: ends.right ?? true,
  elements: elements.map(el),
});

const reading = (photoId: string, walls: WallReading[], confidence = 0.7): PhotoReading => ({ photoId, confidence, notes: '', walls });

const kinds = (w: { elements: Array<{ kind: ReadKind }> }) => w.elements.map((e) => e.kind);

describe('prepareWall', () => {
  it('merges adjacent cabinets into one stretch, spanning both', () => {
    const out = prepareWall(wall('a', [['cabinets', 600, 0], ['cabinets', 900, 600], 'sink']));
    expect(out.map((e) => e.kind)).toEqual(['cabinets', 'sink']);
    expect(out[0]).toMatchObject({ widthMm: 1500, centreMm: 750 });
  });
});

describe('crossCheck', () => {
  it('marks elements two photos show in the same order as agreed', () => {
    const [a] = crossCheck(room, [
      reading('p1', [wall('a', ['door', 'cabinets', 'sink'])]),
      reading('p2', [wall('a', ['cabinets', 'sink'], { left: false })]),
    ]);
    expect(kinds(a)).toEqual(['door', 'cabinets', 'sink']);
    expect(a.elements.map((e) => e.status)).toEqual(['single', 'agreed', 'agreed']);
    expect(a.elements[1].sightings.map((s) => s.photoId)).toEqual(['p1', 'p2']);
    expect(a.conflicts).toEqual([]);
    expect(a.photoIds).toEqual(['p1', 'p2']);
  });

  it('treats a fridge and a tall unit as the same thing, called a fridge', () => {
    const [a] = crossCheck(room, [reading('p1', [wall('a', ['tall'])]), reading('p2', [wall('a', ['fridge'])])]);
    expect(a.elements).toHaveLength(1);
    expect(a.elements[0]).toMatchObject({ kind: 'fridge', status: 'agreed' });
  });

  it('records a conflict when two photos put different things in the same slot', () => {
    const [a] = crossCheck(room, [
      reading('p1', [wall('a', ['window', 'sink', 'range'])]),
      reading('p2', [wall('a', ['window', 'dishwasher', 'range'])]),
    ]);
    expect(kinds(a)).toEqual(['window', 'sink', 'dishwasher', 'range']);
    expect(a.elements[1].status).toBe('conflict');
    expect(a.elements[2].status).toBe('conflict');
    expect(a.elements[1].conflictGroup).toBe(a.elements[2].conflictGroup);
    expect(a.conflicts).toEqual([
      {
        group: a.elements[1].conflictGroup,
        between: ['window', 'range'],
        sides: [
          { photoIds: ['p1'], kinds: ['sink'] },
          { photoIds: ['p2'], kinds: ['dishwasher'] },
        ],
      },
    ]);
  });

  it('does not call it a conflict when one photo cannot see that end of the wall', () => {
    const [a] = crossCheck(room, [
      reading('p1', [wall('a', ['door', 'cabinets'])]),
      reading('p2', [wall('a', ['window', 'cabinets'], { left: false })]),
    ]);
    expect(a.conflicts).toEqual([]);
    expect(kinds(a)).toEqual(['door', 'window', 'cabinets']);
  });

  it('gives every wall an entry, empty when no photo shows it', () => {
    const walls = crossCheck(room, [reading('p1', [wall('a', ['door'])])]);
    expect(walls.map((w) => w.wallId)).toEqual(['a', 'b', 'c', 'd']);
    for (const w of walls.slice(1)) {
      expect(w.photoIds).toEqual([]);
      expect(w.elements).toEqual([]);
    }
  });
});

describe('resolving a conflict', () => {
  const conflicted = () =>
    crossCheck(room, [
      reading('p1', [wall('a', ['window', 'sink', 'range'])]),
      reading('p2', [wall('a', ['window', 'dishwasher', 'range'])]),
    ])[0];

  it('applyResolution keeps the side the follow-up confirms', () => {
    const out = applyResolution(conflicted(), wall('a', ['window', 'sink', 'range']));
    expect(kinds(out)).toEqual(['window', 'sink', 'range']);
    expect(out.elements[1].status).toBe('agreed');
    expect(out.elements[1].sightings.map((s) => s.photoId)).toContain('resolution');
    expect(out.conflicts).toEqual([]);
  });

  it('settle marks what is still in conflict as uncertain', () => {
    const out = settle(conflicted());
    expect(out.elements.map((e) => e.status)).toEqual(['agreed', 'uncertain', 'uncertain', 'agreed']);
  });
});
