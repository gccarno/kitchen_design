/**
 * How close a room read from photos is to the true one: the numbers a person
 * would check (shape, overall size, doors and windows), not a vertex-by-vertex
 * match, since the model is free to start the outline at any corner.
 */
import type { Catalog } from '@/lib/catalog/loader';
import { alignSequences } from '@/lib/plan/align';
import { polygonAreaMm2, polygonBounds, type Point } from '@/lib/plan/geometry';
import type { Project } from '@/lib/plan/schemas';
import { wallSequences, type WallElement, type WallSequence } from '@/lib/plan/wall-sequence';
import type { VisibleWall } from '@/lib/plan/room-photo';
import type { PhotoReading } from '@/lib/llm/read-photo';

type Room = Project['room'];

export interface RoomScore {
  sides: { want: number; got: number };
  /** Signed, percent of the true value: +10 means the room came out 10% too big. */
  areaErrorPct: number;
  /** The longer and the shorter side of the room's bounding box, so a turned outline still compares. */
  longSideErrorPct: number;
  shortSideErrorPct: number;
  doors: { want: number; got: number };
  windows: { want: number; got: number };
  /** Right number of sides, doors and windows, and every size within `tolerancePct`. */
  good: boolean;
}

const pct = (got: number, want: number) => Math.round(((got - want) / want) * 1000) / 10;

function sidesOf(room: Room): [number, number] {
  const b = polygonBounds(room.polygon as Point[]);
  const [w, d] = [b.maxX - b.minX, b.maxY - b.minY];
  return [Math.max(w, d), Math.min(w, d)];
}

export function scoreRoom(truth: Room, got: Room, tolerancePct = 10): RoomScore {
  const count = (room: Room, kind: string) => room.openings.filter((o) => o.kind === kind).length;
  const [wantLong, wantShort] = sidesOf(truth);
  const [gotLong, gotShort] = sidesOf(got);
  const score = {
    sides: { want: truth.polygon.length, got: got.polygon.length },
    areaErrorPct: pct(polygonAreaMm2(got.polygon as Point[]), polygonAreaMm2(truth.polygon as Point[])),
    longSideErrorPct: pct(gotLong, wantLong),
    shortSideErrorPct: pct(gotShort, wantShort),
    doors: { want: count(truth, 'door'), got: count(got, 'door') },
    windows: { want: count(truth, 'window'), got: count(got, 'window') },
  };
  const good =
    score.sides.want === score.sides.got &&
    score.doors.want === score.doors.got &&
    score.windows.want === score.windows.got &&
    [score.areaErrorPct, score.longSideErrorPct, score.shortSideErrorPct].every((e) => Math.abs(e) <= tolerancePct);
  return { ...score, good };
}

/** An element counts as placed right when its centre is within this of the true one. */
export const PLACED_WITHIN_MM = 300;

export interface PlacementScore {
  /** Elements in the truth. */
  want: number;
  /** Matched, in order, on the right wall. */
  inOrder: number;
  /** In order and within PLACED_WITHIN_MM. */
  placed: number;
  missing: number;
  extra: number;
  /** Mean centre error over the in-order pairs, whole mm; null when there are none. */
  meanErrorMm: number | null;
}

export interface LayoutScore {
  /** False when the read room has a different number of walls; the scores below are then null. */
  comparable: boolean;
  /** Doors and windows. */
  openings: PlacementScore | null;
  /** Cabinets and appliances along the walls. */
  items: PlacementScore | null;
  /** Every wall has the right doors and windows, each within PLACED_WITHIN_MM. */
  openingsGood: boolean;
}

const isOpening = (e: WallElement) => e.kind === 'door' || e.kind === 'window';
const sameKind = (x: WallElement, y: WallElement) => x.kind === y.kind;
const countOf = (seq: WallSequence, kind: WallElement['kind']) => seq.elements.filter((e) => e.kind === kind).length;
const matchedCount = (a: WallSequence, b: WallSequence) => alignSequences(a.elements, b.elements, sameKind).filter(([i, j]) => i !== null && j !== null).length;

/** a before b, comparing element by element. */
function lexLess(a: readonly number[], b: readonly number[]): boolean {
  const k = a.findIndex((v, i) => v !== b[i]);
  return k >= 0 && a[k] < b[k];
}

/**
 * Which read wall is each true wall? The read outline may start at any corner
 * and run either way round. Picks, in order: fewest walls whose door or window
 * counts differ, smallest total length difference, most elements matched, then
 * the lowest offset (forward first). Null when the numbers of walls differ.
 */
export function matchWalls(truth: WallSequence[], got: WallSequence[]): number[] | null {
  const n = truth.length;
  if (got.length !== n) return null;
  let best: { map: number[]; cost: [number, number, number] } | null = null;
  for (let s = 0; s < n; s++) {
    for (const dir of [1, -1]) {
      const map = truth.map((_, i) => (((s + dir * i) % n) + n) % n);
      const cost: [number, number, number] = [
        truth.filter((t, i) => countOf(t, 'door') !== countOf(got[map[i]], 'door') || countOf(t, 'window') !== countOf(got[map[i]], 'window')).length,
        truth.reduce((sum, t, i) => sum + Math.abs(t.lengthMm - got[map[i]].lengthMm), 0),
        -truth.reduce((sum, t, i) => sum + matchedCount(t, got[map[i]]), 0),
      ];
      if (!best || lexLess(cost, best.cost)) best = { map, cost };
    }
  }
  return best!.map;
}

/** An element to compare: its kind and centre along the wall (null when the reading gave no position). */
interface Comparable {
  kind: string;
  centreMm: number | null;
}

function placement(pairs: Array<[Comparable[], Comparable[]]>): PlacementScore {
  const score = { want: 0, inOrder: 0, placed: 0, missing: 0, extra: 0 };
  let errorSum = 0;
  let measured = 0;
  for (const [want, got] of pairs) {
    score.want += want.length;
    for (const [i, j] of alignSequences(want, got, (x, y) => x.kind === y.kind)) {
      if (i === null) score.extra += 1;
      else if (j === null) score.missing += 1;
      else {
        score.inOrder += 1;
        const [a, b] = [want[i].centreMm, got[j].centreMm];
        if (a === null || b === null) continue;
        const error = Math.abs(a - b);
        if (error <= PLACED_WITHIN_MM) score.placed += 1;
        errorSum += error;
        measured += 1;
      }
    }
  }
  return { ...score, meanErrorMm: measured ? Math.round(errorSum / measured) : null };
}

/**
 * Doors, windows, cabinets and appliances: on the right wall, in the right
 * order, near the right place? Walls are matched first (`matchWalls`); an
 * element on the wrong wall is missing on one and extra on the other.
 */
export function scoreLayout(truth: Project, got: Project, catalog: Catalog): LayoutScore {
  const want = wallSequences(truth, catalog);
  const read = wallSequences(got, catalog);
  const map = matchWalls(want, read);
  if (!map) return { comparable: false, openings: null, items: null, openingsGood: false };
  const split = (keep: (e: WallElement) => boolean) => want.map((w, i): [WallElement[], WallElement[]] => [w.elements.filter(keep), read[map[i]].elements.filter(keep)]);
  const openings = placement(split(isOpening));
  const items = placement(split((e) => !isOpening(e)));
  const openingsGood = openings.missing === 0 && openings.extra === 0 && openings.placed === openings.want;
  return { comparable: true, openings, items, openingsGood };
}

/** Cabinets closer than this join one stretch, as a reading lists them. */
const STRETCH_GAP_MM = 100;

/**
 * The truth as a photo reading would give it: only what lies (by centre) in
 * `span`, plain base and corner cabinets merged into `cabinets` stretches,
 * appliances and openings as they are. Things a reading can't name are dropped.
 */
export function readableSequence(seq: WallSequence, span?: { fromMm: number; toMm: number }): Array<{ kind: string; centreMm: number; widthMm: number }> {
  const inSpan = seq.elements.filter((e) => e.kind !== 'other' && (!span || (e.centreMm >= span.fromMm && e.centreMm <= span.toMm)));
  const out: Array<{ kind: string; left: number; right: number }> = [];
  for (const e of inSpan) {
    const [left, right] = [e.centreMm - e.widthMm / 2, e.centreMm + e.widthMm / 2];
    const plain = e.kind === 'base' || e.kind === 'corner';
    // Openings overlap cabinets along the wall; join only with the last cabinet-level element.
    const last = [...out].reverse().find((o) => o.kind !== 'door' && o.kind !== 'window');
    if (plain && last?.kind === 'cabinets' && left - last.right <= STRETCH_GAP_MM) last.right = Math.max(last.right, right);
    else out.push({ kind: plain ? 'cabinets' : e.kind, left, right });
  }
  return out.map((o) => ({ kind: o.kind, centreMm: (o.left + o.right) / 2, widthMm: o.right - o.left }));
}

/** One photo's reading against the truth, on the walls (and parts of them) the photo shows. */
export function scoreReading(truth: Project, reading: PhotoReading, spans: VisibleWall[], catalog: Catalog): { openings: PlacementScore; items: PlacementScore } {
  const seqs = wallSequences(truth, catalog);
  const isOpeningKind = (k: string) => k === 'door' || k === 'window';
  const pairs = reading.walls.flatMap((w): Array<[Comparable[], Comparable[]]> => {
    const i = truth.room.walls.findIndex((x) => x.id === w.wallId);
    if (i < 0) return [];
    const want = readableSequence(seqs[i], spans.find((s) => s.wallId === w.wallId));
    const got = w.elements.map((e) => ({ kind: e.kind, centreMm: e.fromLeftMm === null ? null : e.fromLeftMm + e.widthMm / 2 }));
    return [[want, got]];
  });
  const only = (keep: (k: string) => boolean) => pairs.map(([a, b]): [Comparable[], Comparable[]] => [a.filter((e) => keep(e.kind)), b.filter((e) => keep(e.kind))]);
  return { openings: placement(only(isOpeningKind)), items: placement(only((k) => !isOpeningKind(k))) };
}

/**
 * A proposal built on the true room (step 1.4) against the truth, wall by wall
 * (same walls, no matching needed), as a reading sees it: plain cabinets as
 * stretches, appliances and openings as they are. `openingsGood`: every wall
 * has the right doors and windows, each within PLACED_WITHIN_MM.
 */
export function scoreProposal(truth: Project, got: Project, catalog: Catalog): { openings: PlacementScore; items: PlacementScore; openingsGood: boolean } {
  const [want, read] = [wallSequences(truth, catalog), wallSequences(got, catalog)];
  const isOpeningKind = (k: string) => k === 'door' || k === 'window';
  const pairs = want.map((w, i): [Comparable[], Comparable[]] => [readableSequence(w), readableSequence(read[i])]);
  const only = (keep: (k: string) => boolean) => pairs.map(([a, b]): [Comparable[], Comparable[]] => [a.filter((e) => keep(e.kind)), b.filter((e) => keep(e.kind))]);
  const openings = placement(only(isOpeningKind));
  return { openings, items: placement(only((k) => !isOpeningKind(k))), openingsGood: openings.missing === 0 && openings.extra === 0 && openings.placed === openings.want };
}

/** Sum of several placement scores (mean error weighted by the pairs measured). */
export function addPlacement(scores: PlacementScore[]): PlacementScore {
  const sum = (f: (s: PlacementScore) => number) => scores.reduce((t, s) => t + f(s), 0);
  const withError = scores.filter((s) => s.meanErrorMm !== null);
  const weight = withError.reduce((t, s) => t + s.inOrder, 0);
  return {
    want: sum((s) => s.want),
    inOrder: sum((s) => s.inOrder),
    placed: sum((s) => s.placed),
    missing: sum((s) => s.missing),
    extra: sum((s) => s.extra),
    meanErrorMm: weight ? Math.round(withError.reduce((t, s) => t + s.meanErrorMm! * s.inOrder, 0) / weight) : null,
  };
}
