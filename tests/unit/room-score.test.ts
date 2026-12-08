// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { loadCatalog } from '@/lib/catalog/loader';
import type { Command } from '@/lib/plan/commands';
import type { Project } from '@/lib/plan/schemas';
import { PLACED_WITHIN_MM, readableSequence, scoreLayout, scoreProposal, scoreReading, scoreRoom } from '../support/room-score';
import { wallSequences } from '@/lib/plan/wall-sequence';
import type { PhotoReading } from '@/lib/llm/read-photo';
import type { ReadKind } from '@/lib/llm/schemas';
import { SHAPED_KITCHENS, type KitchenExample } from '../support/sample-kitchens';
import { buildExample } from '../support/sample-photos';

type Room = Project['room'];

function room(w: number, d: number, openings: Array<'door' | 'window'> = []): Room {
  const walls = ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 }));
  return {
    polygon: [
      [0, 0],
      [w, 0],
      [w, d],
      [0, d],
    ],
    walls,
    openings: openings.map((kind, i) => ({ id: `o${i}`, wallId: 'a', kind, positionMm: 100 + i * 1000, widthMm: 800, heightMm: 2000 })),
  };
}

describe('scoreRoom', () => {
  it('calls the true room good, with no error', () => {
    const truth = room(4000, 3000, ['door', 'window']);
    expect(scoreRoom(truth, truth)).toEqual({
      sides: { want: 4, got: 4 },
      areaErrorPct: 0,
      longSideErrorPct: 0,
      shortSideErrorPct: 0,
      doors: { want: 1, got: 1 },
      windows: { want: 1, got: 1 },
      good: true,
    });
  });

  it('does not mind the outline being turned a quarter turn', () => {
    expect(scoreRoom(room(4000, 3000), room(3000, 4000)).good).toBe(true);
  });

  it('reports sizes as signed percentages, and fails a room outside the tolerance', () => {
    const score = scoreRoom(room(4000, 3000), room(4800, 3000));
    expect(score).toMatchObject({ areaErrorPct: 20, longSideErrorPct: 20, shortSideErrorPct: 0, good: false });
    expect(scoreRoom(room(4000, 3000), room(4800, 3000), 25).good).toBe(true);
    expect(scoreRoom(room(4000, 3000), room(3600, 3000)).longSideErrorPct).toBe(-10);
  });

  it('fails a room with a missed window, an invented door, or the wrong number of sides', () => {
    const truth = room(4000, 3000, ['door', 'window']);
    expect(scoreRoom(truth, room(4000, 3000, ['door']))).toMatchObject({ windows: { want: 1, got: 0 }, good: false });
    expect(scoreRoom(truth, room(4000, 3000, ['door', 'door', 'window']))).toMatchObject({ doors: { want: 1, got: 2 }, good: false });
    const five: Room = { ...truth, polygon: [...truth.polygon.slice(0, 2), [4000, 1500], ...truth.polygon.slice(2)], walls: [...truth.walls, { id: 'e', thicknessMm: 100 }] };
    expect(scoreRoom(truth, five)).toMatchObject({ sides: { want: 4, got: 5 }, good: false });
  });
});

const catalog = loadCatalog();
const example = (name: string) => SHAPED_KITCHENS.find((k) => k.name.includes(name))!;
const kitchen = (name: string, edit?: (k: KitchenExample) => KitchenExample) => buildExample((edit ?? ((k) => k))(example(name)), catalog);

/** The same room, its outline starting one corner later: wall i becomes wall i - 1. */
function startOneCornerLater(p: Project): Project {
  const r = p.room;
  return { ...p, room: { ...r, polygon: [...r.polygon.slice(1), r.polygon[0]], walls: [...r.walls.slice(1), r.walls[0]] } };
}

/** The same room, its outline drawn the other way round; openings keep their place on the wall. */
function otherWayRound(p: Project): Project {
  const r = p.room;
  const n = r.polygon.length;
  const polygon = [r.polygon[0], ...r.polygon.slice(1).reverse()];
  const walls = r.walls.map((_, k) => r.walls[n - 1 - k]);
  const length = (i: number) => {
    const [a, b] = [r.polygon[i], r.polygon[(i + 1) % n]];
    return Math.hypot(b[0] - a[0], b[1] - a[1]);
  };
  const openings = r.openings.map((o) => ({ ...o, positionMm: length(r.walls.findIndex((w) => w.id === o.wallId)) - o.positionMm - o.widthMm }));
  return { ...p, room: { ...r, polygon, walls, openings } };
}

describe('scoreLayout', () => {
  it('scores the true layout as perfect', () => {
    const truth = kitchen('U-shaped');
    const score = scoreLayout(truth, truth, catalog);
    expect(score.comparable).toBe(true);
    const n = score.items!.want;
    expect(n).toBeGreaterThan(5);
    expect(score.items).toEqual({ want: n, inOrder: n, placed: n, missing: 0, extra: 0, meanErrorMm: 0 });
    expect(score.openings).toEqual({ want: 2, inOrder: 2, placed: 2, missing: 0, extra: 0, meanErrorMm: 0 });
    expect(score.openingsGood).toBe(true);
  });

  it('matches walls when the outline starts at another corner or runs the other way', () => {
    for (const name of ['galley', 'U-shaped', 'cut-off']) {
      const truth = kitchen(name);
      for (const got of [startOneCornerLater(truth), startOneCornerLater(startOneCornerLater(truth)), otherWayRound(truth), otherWayRound(startOneCornerLater(truth))]) {
        const score = scoreLayout(truth, got, catalog);
        expect(score.openingsGood, name).toBe(true);
        expect(score.items!.placed, name).toBe(score.items!.want);
      }
    }
  });

  it('counts a shifted item as in order but not placed', () => {
    const truth = kitchen('galley');
    const shifted = kitchen('galley', (k) => ({
      ...k,
      commands: k.commands.map((c): Command => (c.type === 'addRun' && c.wall === 'w2' ? { ...c, from: 'end' } : c)),
    }));
    const { items } = scoreLayout(truth, shifted, catalog);
    expect(items!.inOrder).toBe(items!.want);
    expect(items!.placed).toBeLessThan(items!.want);
    expect(items!.meanErrorMm).toBeGreaterThan(PLACED_WITHIN_MM);
  });

  it('counts nothing placed when the read room has no items', () => {
    const truth = kitchen('U-shaped');
    const score = scoreLayout(truth, { ...truth, items: [] }, catalog);
    expect(score.items).toMatchObject({ inOrder: 0, placed: 0, missing: score.items!.want, extra: 0, meanErrorMm: null });
    expect(score.openingsGood).toBe(true);
  });

  it('is not comparable when the sides differ', () => {
    expect(scoreLayout(kitchen('chimney'), kitchen('U-shaped'), catalog)).toEqual({ comparable: false, openings: null, items: null, openingsGood: false });
  });

  it('fails openingsGood for a door on the wrong wall', () => {
    const truth = kitchen('U-shaped');
    const r = truth.room;
    const doorWall = r.openings.find((o) => o.kind === 'door')!.wallId;
    const otherWall = r.walls[(r.walls.findIndex((w) => w.id === doorWall) + 1) % 4].id;
    const got = { ...truth, room: { ...r, openings: r.openings.map((o) => (o.kind === 'door' ? { ...o, wallId: otherWall, positionMm: 200 } : o)) } };
    const score = scoreLayout(truth, got, catalog);
    expect(score.openingsGood).toBe(false);
    expect(score.openings).toMatchObject({ missing: 1, extra: 1 });
  });
});

describe('readableSequence and scoreReading', () => {
  it('merges plain and corner cabinets into stretches, keeping appliances apart', () => {
    const truth = kitchen('U-shaped');
    const [w1] = wallSequences(truth, catalog);
    const items = readableSequence(w1).filter((e) => e.kind !== 'door' && e.kind !== 'window');
    expect(items.map((e) => e.kind)).toEqual(['cabinets', 'sink', 'dishwasher', 'cabinets']);
  });

  it('keeps only what lies in the visible span', () => {
    const truth = kitchen('galley');
    const seqs = wallSequences(truth, catalog);
    const w2 = seqs[1];
    const all = readableSequence(w2);
    const firstHalf = readableSequence(w2, { fromMm: 0, toMm: w2.lengthMm / 2 });
    expect(firstHalf.length).toBeLessThan(all.length);
    expect(firstHalf.every((e) => e.centreMm <= w2.lengthMm / 2)).toBe(true);
  });

  function readingFromTruth(truth: Project, wallIds: string[], withPositions: boolean): PhotoReading {
    const seqs = wallSequences(truth, catalog);
    return {
      photoId: 'p',
      confidence: 1,
      notes: '',
      walls: wallIds.map((id) => {
        const seq = seqs[truth.room.walls.findIndex((w) => w.id === id)];
        return {
          wallId: id,
          leftEndVisible: true,
          rightEndVisible: true,
          elements: readableSequence(seq).map((e) => ({ kind: e.kind as ReadKind, widthMm: e.widthMm, fromLeftMm: withPositions ? e.centreMm - e.widthMm / 2 : null, confidence: 1 })),
        };
      }),
    };
  }

  it('scores a reading copied from the truth as all in order and placed', () => {
    const truth = kitchen('U-shaped');
    const ids = truth.room.walls.slice(0, 2).map((w) => w.id);
    const score = scoreReading(truth, readingFromTruth(truth, ids, true), ids.map((wallId) => ({ wallId, fromMm: 0, toMm: 1e9 })), catalog);
    expect(score.items.inOrder).toBe(score.items.want);
    expect(score.items.placed).toBe(score.items.want);
    expect(score.openings.placed).toBe(score.openings.want);
    expect(score.items.want).toBeGreaterThan(3);
  });

  it('counts positions it was not given as in order but not placed', () => {
    const truth = kitchen('U-shaped');
    const ids = [truth.room.walls[0].id];
    const score = scoreReading(truth, readingFromTruth(truth, ids, false), [{ wallId: ids[0], fromMm: 0, toMm: 1e9 }], catalog);
    expect(score.items.inOrder).toBe(score.items.want);
    expect(score.items.placed).toBe(0);
    expect(score.items.meanErrorMm).toBeNull();
  });
});

describe('scoreProposal', () => {
  it('scores the true layout as perfect, with cabinet stretches compared as stretches', () => {
    const truth = kitchen('U-shaped');
    const score = scoreProposal(truth, truth, catalog);
    const n = score.items.want;
    expect(n).toBeGreaterThan(2);
    expect(score.items).toMatchObject({ inOrder: n, placed: n, extra: 0 });
    expect(score.openings).toMatchObject({ want: 2, inOrder: 2, placed: 2 });
    expect(score.openingsGood).toBe(true);
  });

  it('counts what is missing from an empty proposal', () => {
    const truth = kitchen('U-shaped');
    const score = scoreProposal(truth, { ...truth, items: [], room: { ...truth.room, openings: [] } }, catalog);
    expect(score.items.inOrder).toBe(0);
    expect(score.openings.missing).toBe(2);
    expect(score.openingsGood).toBe(false);
  });
});
