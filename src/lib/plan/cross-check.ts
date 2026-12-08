/**
 * Cross-check what several photos say is along each wall (room-from-photos
 * step 1.4). Each wall's readings are lined up in order: what two or more
 * photos show in the same place is agreed, what one shows is single, and
 * two photos putting different things in the same slot is a conflict —
 * asked about once more, and uncertain if still unsettled. Pure; no model.
 */
import type { PhotoReading, WallReading } from '../llm/read-photo';
import type { ReadKind } from '../llm/schemas';
import { alignSequences } from './align';
import type { Room } from './schemas';

export type ElementStatus = 'agreed' | 'single' | 'conflict' | 'uncertain';

export interface Sighting {
  photoId: string;
  widthMm: number;
  /** From the wall's left end; null when not placed. */
  centreMm: number | null;
  confidence: number;
}

export interface CheckedElement {
  kind: ReadKind;
  status: ElementStatus;
  sightings: Sighting[];
  /** Elements competing for the same slot share a group. */
  conflictGroup?: number;
}

export interface WallConflict {
  group: number;
  /** The agreed elements either side of the slot (null = the wall's end). */
  between: [ReadKind | null, ReadKind | null];
  sides: Array<{ photoIds: string[]; kinds: ReadKind[] }>;
}

export interface CheckedWall {
  wallId: string;
  photoIds: string[];
  leftEndSeen: boolean;
  rightEndSeen: boolean;
  elements: CheckedElement[];
  conflicts: WallConflict[];
}

export interface PreparedElement {
  kind: ReadKind;
  widthMm: number;
  centreMm: number | null;
  confidence: number;
}

/** One wall's elements as compared: adjacent `cabinets` merged into one stretch; centre = fromLeft + width/2. */
export function prepareWall(w: WallReading): PreparedElement[] {
  const out: PreparedElement[] = [];
  let i = 0;
  while (i < w.elements.length) {
    const first = w.elements[i];
    let j = i + 1;
    if (first.kind === 'cabinets') while (j < w.elements.length && w.elements[j].kind === 'cabinets') j++;
    const group = w.elements.slice(i, j);
    const last = group[group.length - 1];
    const placed = first.fromLeftMm !== null && last.fromLeftMm !== null;
    const widthMm = placed && group.length > 1 ? last.fromLeftMm! + last.widthMm - first.fromLeftMm! : group.reduce((s, e) => s + e.widthMm, 0);
    out.push({
      kind: first.kind,
      widthMm,
      centreMm: first.fromLeftMm === null ? null : first.fromLeftMm + widthMm / 2,
      confidence: Math.min(...group.map((e) => e.confidence)),
    });
    i = j;
  }
  return out;
}

/** Same kind, or a fridge and a tall unit (photos often can't tell them apart). */
export const compatible = (a: ReadKind, b: ReadKind): boolean =>
  a === b || ((a === 'fridge' || a === 'tall') && (b === 'fridge' || b === 'tall'));

const sightingOf = (photoId: string, p: PreparedElement): Sighting => ({ photoId, widthMm: p.widthMm, centreMm: p.centreMm, confidence: p.confidence });

const photoIdsOf = (els: CheckedElement[]) => [...new Set(els.flatMap((e) => e.sightings.map((s) => s.photoId)))];

interface WallView {
  photoId: string;
  confidence: number;
  reading: WallReading;
  prepared: PreparedElement[];
}

export function crossCheck(room: Room, readings: PhotoReading[]): CheckedWall[] {
  return room.walls.map((w) => {
    const views: WallView[] = readings.flatMap((r) =>
      r.walls.filter((x) => x.wallId === w.id).map((reading) => ({ photoId: r.photoId, confidence: r.confidence, reading, prepared: prepareWall(reading) }))
    );
    return checkWall(w.id, views);
  });
}

function checkWall(wallId: string, views: WallView[]): CheckedWall {
  const empty: CheckedWall = { wallId, photoIds: [], leftEndSeen: false, rightEndSeen: false, elements: [], conflicts: [] };
  if (views.length === 0) return empty;
  // Start from the fullest reading: the others are lined up against it.
  const base = views.reduce((best, v) =>
    v.prepared.length > best.prepared.length || (v.prepared.length === best.prepared.length && v.confidence > best.confidence) ? v : best
  );
  let elements: CheckedElement[] = base.prepared.map((p) => ({ kind: p.kind, status: 'single', sightings: [sightingOf(base.photoId, p)] }));
  let leftSeen = base.reading.leftEndVisible;
  let rightSeen = base.reading.rightEndVisible;
  const conflicts: WallConflict[] = [];
  let nextGroup = 0;

  for (const v of views) {
    if (v === base) continue;
    const pairs = alignSequences(elements, v.prepared, (c, p) => compatible(c.kind, p.kind));
    const out: CheckedElement[] = [];
    let slotA: CheckedElement[] = [];
    let slotB: PreparedElement[] = [];
    let anchorBefore: CheckedElement | null = null;

    const flush = (anchorAfter: CheckedElement | null) => {
      const fresh = slotB.map<CheckedElement>((p) => ({ kind: p.kind, status: 'single', sightings: [sightingOf(v.photoId, p)] }));
      const atLeft = anchorBefore === null;
      const atRight = anchorAfter === null;
      const theyMissLeft = !v.reading.leftEndVisible;
      const weMissLeft = !leftSeen;
      const theyMissRight = !v.reading.rightEndVisible;
      const weMissRight = !rightSeen;
      if (slotA.length === 0 || fresh.length === 0) {
        out.push(...slotA, ...fresh);
      } else if (atLeft && (theyMissLeft || weMissLeft)) {
        // What a photo that can't see the left end shows is nearer the anchor (to the right).
        out.push(...(theyMissLeft ? [...slotA, ...fresh] : [...fresh, ...slotA]));
      } else if (atRight && (theyMissRight || weMissRight)) {
        out.push(...(theyMissRight ? [...fresh, ...slotA] : [...slotA, ...fresh]));
      } else {
        const existing = slotA.find((e) => e.conflictGroup !== undefined)?.conflictGroup;
        const group = existing ?? nextGroup++;
        for (const e of [...slotA, ...fresh]) {
          e.status = 'conflict';
          e.conflictGroup = group;
        }
        const side = { photoIds: [v.photoId], kinds: fresh.map((e) => e.kind) };
        const known = conflicts.find((c) => c.group === group);
        if (known) known.sides.push(side);
        else {
          conflicts.push({
            group,
            between: [anchorBefore?.kind ?? null, anchorAfter?.kind ?? null],
            sides: [{ photoIds: photoIdsOf(slotA), kinds: slotA.map((e) => e.kind) }, side],
          });
        }
        out.push(...slotA, ...fresh);
      }
      slotA = [];
      slotB = [];
    };

    for (const [i, j] of pairs) {
      if (i !== null && j !== null) {
        const c = elements[i];
        const p = v.prepared[j];
        flush(c);
        c.sightings.push(sightingOf(v.photoId, p));
        if (p.kind === 'fridge') c.kind = 'fridge';
        out.push(c);
        anchorBefore = c;
      } else if (i !== null) slotA.push(elements[i]);
      else slotB.push(v.prepared[j!]);
    }
    flush(null);
    elements = out;
    leftSeen ||= v.reading.leftEndVisible;
    rightSeen ||= v.reading.rightEndVisible;
  }

  for (const e of elements) if (e.status !== 'conflict') e.status = e.sightings.length >= 2 ? 'agreed' : 'single';
  return { wallId, photoIds: views.map((v) => v.photoId), leftEndSeen: leftSeen, rightEndSeen: rightSeen, elements, conflicts };
}

export function applyResolution(wall: CheckedWall, resolution: WallReading): CheckedWall {
  const prepared = prepareWall(resolution);
  const pairs = alignSequences(wall.elements, prepared, (c, p) => compatible(c.kind, p.kind));
  const confirmed = new Map<number, PreparedElement>();
  for (const [i, j] of pairs) if (i !== null && j !== null && wall.elements[i].status === 'conflict') confirmed.set(i, prepared[j]);
  const settledGroups = new Set([...confirmed.keys()].map((i) => wall.elements[i].conflictGroup!));
  const elements = wall.elements.flatMap<CheckedElement>((e, i) => {
    const p = confirmed.get(i);
    if (p) {
      const { conflictGroup: _g, ...rest } = e;
      return [{ ...rest, status: 'agreed', sightings: [...e.sightings, sightingOf('resolution', p)] }];
    }
    if (e.conflictGroup !== undefined && settledGroups.has(e.conflictGroup)) return [];
    return [e];
  });
  return { ...wall, elements, conflicts: wall.conflicts.filter((c) => !settledGroups.has(c.group)) };
}

/** Any element still in conflict becomes uncertain. */
export function settle(wall: CheckedWall): CheckedWall {
  return {
    ...wall,
    elements: wall.elements.map((e) => (e.status === 'conflict' ? { ...e, status: 'uncertain' } : e)),
    conflicts: [],
  };
}
