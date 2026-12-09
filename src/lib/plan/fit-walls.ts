/**
 * Turn what the photos agreed is along each wall into a plan (room-from-photos
 * step 1.4): sizes snapped to the catalog, stretches of cabinets filled with
 * standard widths, and everything fitted to the wall's real length — doors
 * keep their places, units pack around them, and what can't fit is dropped
 * and reported, least-supported first. Pure; no model.
 */
import type { Catalog } from '../catalog/loader';
import type { CatalogItem } from '../catalog/schema';
import type { ReadKind } from '../llm/schemas';
import { alignSequences } from './align';
import type { Command } from './commands';
import type { CheckedElement, CheckedWall, ElementStatus } from './cross-check';
import { wallElevations, type ElevationOpening } from './elevation';
import { OPENING_DEFAULTS } from './openings';
import type { Project } from './schemas';
import { wallLengthMm } from './validate';
import { startIsLeft } from './walls';

type UnitKind = 'sink' | 'dishwasher' | 'range' | 'fridge' | 'tall';

export interface FittedElement {
  kind: ReadKind;
  status: ElementStatus;
  photoIds: string[];
  /** Left edge from the wall's left end. */
  xMm: number;
  widthMm: number;
  catalogId?: string;
  /** Index of the read element (in its `CheckedWall.elements`) this came from; every piece of a stretch shares it. */
  source: number;
  /** The id of the opening already in the room this was matched to: not added again. */
  existingId?: string;
}

export interface FittedWall {
  wallId: string;
  wallIndex: number;
  /** The photos that showed this wall; none → the wall was not read and keeps its units. */
  photoIds: string[];
  elements: FittedElement[];
  dropped: CheckedElement[];
}

/** A tall unit at least this wide is taken for a fridge. */
const FRIDGE_MIN_MM = 750;
const STRETCH_DEPTH = 'x560x720';

/** Standard base-cabinet widths filling a stretch, largest first. */
export function fillStretch(widthMm: number): number[] {
  const t = Math.round(widthMm / 50) * 50;
  const n = Math.max(0, Math.floor(t / 600));
  const pieces = new Array<number>(n).fill(600);
  const r = t - 600 * n;
  if (r >= 300) pieces.push([450, 400, 300].find((w) => w <= r)!);
  else if (r >= 200 && n >= 1) pieces[n - 1] = 800;
  return pieces;
}

/** The floor catalog item for a read kind at about this width. */
export function catalogFor(kind: UnitKind, widthMm: number, catalog: Catalog): CatalogItem {
  const tag = kind === 'tall' && widthMm >= FRIDGE_MIN_MM ? 'fridge' : kind;
  const candidates = catalog.items.filter((it) => it.mount === 'floor' && it.tags.includes(tag));
  if (candidates.length === 0) throw new Error(`the catalog has no ${tag}`);
  return candidates.reduce((best, it) => {
    const d = Math.abs(it.sizeMm.w - widthMm) - Math.abs(best.sizeMm.w - widthMm);
    return d < 0 || (d === 0 && it.sizeMm.w < best.sizeMm.w) ? it : best;
  });
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), Math.max(lo, hi));
const RANK: Record<ElementStatus, number> = { uncertain: 0, conflict: 0, single: 1, agreed: 2 };

/** One element being fitted: its catalog sizes and where the photos put it. */
interface Slot {
  source: CheckedElement;
  /** Index of `source` in the wall's elements. */
  index: number;
  kind: ReadKind;
  photoIds: string[];
  /** The photos' width (median). */
  seenWidth: number;
  /** Median centre from the left end, when any photo placed it. */
  centre: number | null;
  /** Fitted pieces: one for a unit or opening, several for a stretch. */
  pieces: Array<{ widthMm: number; catalogId?: string }>;
  existing?: ElevationOpening;
  x: number;
}

const widthOf = (s: Slot) => s.pieces.reduce((t, p) => t + p.widthMm, 0);

function stretchPieces(widthMm: number) {
  return fillStretch(widthMm).map((w) => ({ widthMm: w, catalogId: `base-${w}${STRETCH_DEPTH}` }));
}

export function fitWall(project: Project, wallIndex: number, wall: CheckedWall, catalog: Catalog): FittedWall {
  const L = wallLengthMm(project.room, wallIndex);
  const elevation = wallElevations(project, catalog, { keepEmpty: true }).find((e) => e.wallIndex === wallIndex);
  const existingOpenings = [...(elevation?.openings ?? [])].sort((a, b) => a.x - b.x);

  const slots: Slot[] = wall.elements.map((e, index) => {
    const seenWidth = median(e.sightings.map((s) => s.widthMm));
    const centres = e.sightings.flatMap((s) => (s.centreMm === null ? [] : [s.centreMm]));
    const photoIds = [...new Set(e.sightings.map((s) => s.photoId).filter((id) => id !== 'resolution'))];
    let pieces: Slot['pieces'];
    if (e.kind === 'door' || e.kind === 'window') pieces = [{ widthMm: Math.round(seenWidth) || OPENING_DEFAULTS[e.kind].widthMm }];
    else if (e.kind === 'cabinets') pieces = stretchPieces(seenWidth);
    else {
      const item = catalogFor(e.kind, seenWidth, catalog);
      pieces = [{ widthMm: item.sizeMm.w, catalogId: item.id }];
    }
    return { source: e, index, kind: e.kind, photoIds, seenWidth, centre: centres.length ? median(centres) : null, pieces, x: 0 };
  });

  // Openings the room already has anchor the fit and are not added again.
  const readOpenings = slots.filter((s) => s.kind === 'door' || s.kind === 'window');
  for (const [i, j] of alignSequences(readOpenings, existingOpenings, (s, o) => s.kind === o.kind)) {
    if (i !== null && j !== null) {
      const s = readOpenings[i];
      s.existing = existingOpenings[j];
      s.pieces = [{ widthMm: s.existing.w }];
      s.x = s.existing.x;
    }
  }

  const dropped: CheckedElement[] = [];
  const isFixedDoor = (s: Slot) => s.kind === 'door' && (s.existing !== undefined || s.centre !== null);
  // Doors with a known place, left to right in sequence order, never overlapping each other.
  let prevRight = 0;
  for (const s of slots) {
    if (!isFixedDoor(s)) continue;
    const w = widthOf(s);
    if (!s.existing) s.x = clamp(s.centre! - w / 2, 0, L - w);
    s.x = clamp(Math.max(s.x, prevRight), 0, L - w);
    prevRight = s.x + w;
  }

  // The floor between fixed doors (windows sit above the units, so they're fitted afterwards).
  let segment: Slot[] = [];
  let from = 0;
  const fitSegment = (to: number) => {
    fitFloor(segment, from, to, dropped);
    segment = [];
  };
  for (const s of slots) {
    if (s.kind === 'window') continue;
    if (isFixedDoor(s)) {
      fitSegment(s.x);
      from = s.x + widthOf(s);
    } else segment.push(s);
  }
  fitSegment(L);

  const kept = slots.filter((s) => !dropped.includes(s.source));
  kept.forEach((s, k) => {
    if (s.kind !== 'window' || s.existing) return;
    const w = widthOf(s);
    if (s.centre !== null) {
      s.x = clamp(s.centre - w / 2, 0, L - w);
      return;
    }
    const floor = (t: Slot) => t.kind !== 'window';
    const before = kept.slice(0, k).reverse().find(floor);
    const after = kept.slice(k + 1).find(floor);
    const left = before ? before.x + widthOf(before) : 0;
    const right = after ? after.x : L;
    s.x = clamp((left + right) / 2 - w / 2, 0, L - w);
  });

  const elements = kept
    .flatMap((s) => {
      let x = s.x;
      return s.pieces.map<FittedElement>((p) => {
        const el: FittedElement = { kind: s.kind, status: s.source.status, photoIds: s.photoIds, xMm: Math.round(x), widthMm: p.widthMm, source: s.index };
        if (p.catalogId) el.catalogId = p.catalogId;
        if (s.existing) el.existingId = s.existing.openingId;
        x += p.widthMm;
        return el;
      });
    })
    .sort((a, b) => a.xMm - b.xMm);
  return { wallId: wall.wallId, wallIndex, photoIds: wall.photoIds, elements, dropped };
}

/** Fit `slots` (in order) into [from, to]: shrink stretches, then drop the least supported; then place. */
function fitFloor(slots: Slot[], from: number, to: number, dropped: CheckedElement[]): void {
  const span = Math.max(0, to - from);
  const total = () => slots.reduce((t, s) => t + widthOf(s), 0);
  const stretches = slots.filter((s) => s.kind === 'cabinets');
  if (total() > span && stretches.length) {
    const stretchSum = stretches.reduce((t, s) => t + widthOf(s), 0);
    const scale = Math.max(0, (stretchSum - (total() - span)) / stretchSum);
    for (const s of stretches) s.pieces = stretchPieces(widthOf(s) * scale);
  }
  // A stretch shrunk to nothing is as gone as a dropped unit: say so.
  for (const s of stretches) if (s.pieces.length === 0) drop(s);
  const droppable = () =>
    slots
      .map((s, k) => ({ s, k }))
      .filter(({ s }) => s.kind !== 'door')
      .sort((a, b) => RANK[a.s.source.status] - RANK[b.s.source.status] || b.k - a.k);
  while (total() > span) {
    const next = droppable()[0];
    if (!next) break;
    drop(next.s);
  }

  function drop(s: Slot) {
    slots.splice(slots.indexOf(s), 1);
    dropped.push(s.source);
  }

  let cursor = from;
  for (const s of slots) {
    const w = widthOf(s);
    const wanted = s.centre === null ? cursor : s.centre - w / 2;
    s.x = Math.max(wanted, cursor);
    cursor = s.x + w;
  }
  let limit = to;
  for (const s of [...slots].reverse()) {
    s.x = Math.min(s.x, limit - widthOf(s));
    limit = s.x;
  }
}

/** removeItem for floor units on walls that were read, then addOpening for new openings, then addItem per unit. */
export function fittedCommands(project: Project, walls: FittedWall[], catalog: Catalog): Command[] {
  const { removals, additions } = fittedAdditions(project, walls, catalog);
  return [...removals, ...additions.map((a) => a.command)];
}

export interface FittedAddition {
  command: Command;
  wallIndex: number;
  element: FittedElement;
}

/** The removals for the walls that were read, and each addition with the fitted element it places (openings first). */
export function fittedAdditions(project: Project, walls: FittedWall[], catalog: Catalog): { removals: Command[]; additions: FittedAddition[] } {
  const { room } = project;
  const itemRef = new Map(project.items.map((it, i) => [it.id, `i${i + 1}`]));
  const read = walls.filter((w) => w.photoIds.length > 0);
  const readIndexes = new Set(read.map((w) => w.wallIndex));
  const removals: Command[] = wallElevations(project, catalog)
    .filter((e) => readIndexes.has(e.wallIndex))
    .flatMap((e) => e.pieces.filter((p) => p.kind === 'base' || p.kind === 'appliance' || p.kind === 'tall'))
    .map((p) => p.itemId)
    .filter((id, k, all) => all.indexOf(id) === k)
    .flatMap((id) => (itemRef.has(id) ? [{ type: 'removeItem' as const, item: itemRef.get(id)! }] : []));

  const along = (wallIndex: number, e: FittedElement) => {
    const c = e.xMm + e.widthMm / 2;
    return Math.round(startIsLeft(room, wallIndex) ? c : wallLengthMm(room, wallIndex) - c);
  };
  const openings: FittedAddition[] = [];
  const units: FittedAddition[] = [];
  for (const w of read) {
    const wall = `w${w.wallIndex + 1}`;
    for (const e of w.elements) {
      if (e.existingId) continue;
      const add = (command: Command) => ({ command, wallIndex: w.wallIndex, element: e });
      if (e.kind === 'door' || e.kind === 'window') openings.push(add({ type: 'addOpening', wall, kind: e.kind, alongMm: along(w.wallIndex, e), widthMm: e.widthMm }));
      else if (e.catalogId) units.push(add({ type: 'addItem', catalogId: e.catalogId, wall, alongMm: along(w.wallIndex, e) }));
    }
  }
  return { removals, additions: [...openings, ...units] };
}
