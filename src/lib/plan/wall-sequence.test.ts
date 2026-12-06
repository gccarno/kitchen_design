// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { loadCatalog } from '../catalog/loader';
import { SHAPED_KITCHENS } from '../../../tests/support/sample-kitchens';
import { buildExample } from '../../../tests/support/sample-photos';
import { wallElevations } from './elevation';
import { elementKindOf, wallSequences, type ElementKind } from './wall-sequence';

const catalog = loadCatalog();
const kitchen = (name: string) => buildExample(SHAPED_KITCHENS.find((k) => k.name.includes(name))!, catalog);
const OPENING_KINDS: ReadonlySet<ElementKind> = new Set(['door', 'window', 'other']);

describe('wallSequences', () => {
  it('lists each wall left to right, doors and windows included', () => {
    const project = kitchen('U-shaped');
    const walls = wallSequences(project, catalog);
    expect(walls).toHaveLength(4);
    const w1 = walls[0];
    expect(w1.wallIndex).toBe(0);
    expect(w1.elements.filter((e) => !OPENING_KINDS.has(e.kind)).map((e) => e.kind)).toEqual(['corner', 'sink', 'dishwasher', 'corner']);
    const openings = w1.elements.filter((e) => OPENING_KINDS.has(e.kind));
    expect(openings).toHaveLength(1);
    const window = wallElevations(project, catalog, { keepEmpty: true })[0].openings[0];
    expect(openings[0]).toEqual({ kind: 'window', widthMm: 800, centreMm: window.x + window.w / 2 });
    expect(walls[2].elements.map((e) => e.kind)).toEqual(['door']);
    // Sorted by centre.
    for (const w of walls) expect(w.elements.map((e) => e.centreMm)).toEqual([...w.elements.map((e) => e.centreMm)].sort((a, b) => a - b));
  });

  it('keeps a wall that has only an opening', () => {
    const walls = wallSequences(kitchen('galley'), catalog);
    expect(walls).toHaveLength(4);
    expect(walls[0].elements.map((e) => e.kind)).toEqual(['door']);
  });

  it('leaves out islands, tables, chairs and wall-hung items', () => {
    const walls = wallSequences(kitchen('chimney'), catalog);
    const all = walls.flatMap((w) => w.elements);
    expect(all.every((e) => ['door', 'window', 'sink', 'dishwasher', 'range', 'fridge', 'corner', 'tall', 'base'].includes(e.kind))).toBe(true);
    expect(all).toHaveLength(2 + 6);
  });
});

describe('elementKindOf', () => {
  it('maps catalog tags to kinds', () => {
    expect(elementKindOf('sink')).toBe('sink');
    expect(elementKindOf('filler')).toBe('base');
    expect(elementKindOf('base')).toBe('base');
    expect(elementKindOf('fridge')).toBe('fridge');
    expect(elementKindOf('microwave')).toBe('other');
    expect(elementKindOf(undefined)).toBe('other');
  });
});
