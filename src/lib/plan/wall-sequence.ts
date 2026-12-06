/**
 * What is along each wall, left to right as seen from inside the room: doors,
 * windows and the floor-standing things backed against it (cabinets and
 * appliances). The common form for comparing two readings of a kitchen — a
 * photo's against the truth, or one photo's against another's. Islands,
 * tables, chairs and wall-hung items are left out. Pure.
 */
import type { Catalog } from '../catalog/loader';
import { wallElevations, type PieceKind } from './elevation';
import type { Project } from './schemas';

export type ElementKind = 'door' | 'window' | 'sink' | 'dishwasher' | 'range' | 'fridge' | 'corner' | 'tall' | 'base' | 'other';

export interface WallElement {
  kind: ElementKind;
  /** Centre, from the wall's left end as seen from inside the room. */
  centreMm: number;
  widthMm: number;
}

export interface WallSequence {
  wallIndex: number;
  lengthMm: number;
  /** Sorted by centre. */
  elements: WallElement[];
}

const FLOOR_LEVEL: ReadonlySet<PieceKind> = new Set(['base', 'appliance', 'tall']);
const BY_TAG: Readonly<Record<string, ElementKind>> = {
  sink: 'sink',
  dishwasher: 'dishwasher',
  range: 'range',
  fridge: 'fridge',
  corner: 'corner',
  tall: 'tall',
  base: 'base',
  filler: 'base',
};

export function elementKindOf(tag: string | undefined): ElementKind {
  return (tag && BY_TAG[tag]) || 'other';
}

/** One entry per wall, in wall order, walls with nothing on them included. */
export function wallSequences(project: Project, catalog: Catalog): WallSequence[] {
  return wallElevations(project, catalog, { keepEmpty: true }).map((e) => {
    const elements: WallElement[] = [
      ...e.openings.map((o) => ({ kind: o.kind === 'pass_through' ? ('other' as const) : o.kind, centreMm: o.x + o.w / 2, widthMm: o.w })),
      ...e.pieces.filter((p) => FLOOR_LEVEL.has(p.kind)).map((p) => ({ kind: elementKindOf(p.tag), centreMm: p.x + p.w / 2, widthMm: p.w })),
    ];
    elements.sort((a, b) => a.centreMm - b.centreMm);
    return { wallIndex: e.wallIndex, lengthMm: e.lengthMm, elements };
  });
}
