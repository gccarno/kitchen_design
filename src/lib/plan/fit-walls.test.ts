import { describe, it, expect } from 'vitest';
import { catalogFor, fillStretch, fitWall, fittedAdditions, fittedCommands } from './fit-walls';
import type { CheckedElement, CheckedWall, ElementStatus } from './cross-check';
import type { ReadKind } from '../llm/schemas';
import { loadCatalog } from '../catalog/loader';
import { compileCommands } from './commands';
import { addOpening } from './openings';
import { ProjectSchema, type Project, type Room } from './schemas';
import { validatePlan } from './validate';

const catalog = loadCatalog();
let n = 0;
const makeId = () => `id-${++n}`;

function project(width: number, depth = 3000, opts: { reverse?: boolean } = {}): Project {
  const polygon: Room['polygon'] = [
    [0, 0],
    [width, 0],
    [width, depth],
    [0, depth],
  ];
  return ProjectSchema.parse({
    id: '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b',
    name: 'P',
    units: 'mm',
    createdAt: 'x',
    updatedAt: 'x',
    revision: 2,
    photos: [],
    room: {
      polygon: opts.reverse ? [...polygon].reverse() : polygon,
      walls: ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 })),
      openings: [],
    },
    items: [],
    history: [],
  });
}

/** [kind, width, centre from the left end or null, status] */
type E = [ReadKind, number, number | null, ElementStatus?];
const checked = (elements: E[], wallId = 'a'): CheckedWall => ({
  wallId,
  photoIds: ['p1', 'p2'],
  leftEndSeen: true,
  rightEndSeen: true,
  conflicts: [],
  elements: elements.map<CheckedElement>(([kind, widthMm, centreMm, status]) => ({
    kind,
    status: status ?? 'agreed',
    sightings: [
      { photoId: 'p1', widthMm, centreMm, confidence: 0.8 },
      { photoId: 'p2', widthMm, centreMm, confidence: 0.8 },
    ],
  })),
});

describe('fillStretch', () => {
  it('fills a stretch with standard cabinet widths', () => {
    expect(fillStretch(2400)).toEqual([600, 600, 600, 600]);
    expect(fillStretch(2000)).toEqual([600, 600, 800]);
    expect(fillStretch(1050)).toEqual([600, 450]);
    expect(fillStretch(320)).toEqual([300]);
    expect(fillStretch(250)).toEqual([]);
  });
});

describe('catalogFor', () => {
  it('picks the nearest standard size, and calls a wide tall unit a fridge', () => {
    expect(catalogFor('sink', 850, catalog).id).toBe('sink-base-800');
    expect(catalogFor('tall', 900, catalog).id).toBe('fridge-standard-910');
    expect(catalogFor('tall', 480, catalog).id).toBe('tall-500x560x2100');
    expect(catalogFor('range', 700, catalog).id).toBe('range-760');
  });
});

describe('fitWall', () => {
  it('places a door where the photos agree and packs units around it', () => {
    const fit = fitWall(project(4000), 0, checked([['door', 900, 1000], ['sink', 800, null], ['cabinets', 1200, null]]), catalog);
    expect(fit.elements.map((e) => [e.kind, e.xMm, e.widthMm])).toEqual([
      ['door', 550, 900],
      ['sink', 1450, 800],
      ['cabinets', 2250, 600],
      ['cabinets', 2850, 600],
    ]);
    expect(fit.elements[1].catalogId).toBe('sink-base-800');
    expect(fit.elements[2].catalogId).toBe('base-600x560x720');
    expect(fit.dropped).toEqual([]);
  });

  it('keeps everything on the wall, pushing back from the far end', () => {
    const fit = fitWall(project(4000), 0, checked([['cabinets', 600, 2000], ['sink', 800, 3900]]), catalog);
    const last = fit.elements[fit.elements.length - 1];
    expect(last.xMm + last.widthMm).toBeLessThanOrEqual(4000);
    expect(last.xMm).toBe(3200);
  });

  it('shrinks a stretch of cabinets before dropping anything', () => {
    const fit = fitWall(project(2000), 0, checked([['range', 900, null], ['cabinets', 1800, null]]), catalog);
    expect(fit.dropped).toEqual([]);
    expect(fit.elements.filter((e) => e.kind === 'cabinets').map((e) => e.widthMm)).toEqual([600, 450]);
  });

  it('drops the least-supported units when the photos show more than fits, and says which', () => {
    const wall = checked([
      ['range', 900, null, 'agreed'],
      ['fridge', 910, null, 'single'],
      ['dishwasher', 600, null, 'uncertain'],
    ]);
    const fit = fitWall(project(1500), 0, wall, catalog);
    expect(fit.dropped.map((e) => e.kind)).toEqual(['dishwasher', 'fridge']);
    expect(fit.elements.map((e) => e.kind)).toEqual(['range']);
  });

  it('does not add a door the room already has; places the units around it', () => {
    const p = project(4000);
    const withDoor = { ...p, room: addOpening(p.room, 0, 2000, 'door', 'd1') };
    const fit = fitWall(withDoor, 0, checked([['cabinets', 1200, null], ['door', 900, null], ['cabinets', 1200, null]]), catalog);
    const door = fit.elements.find((e) => e.kind === 'door')!;
    expect(door).toMatchObject({ existingId: 'd1', xMm: 1600, widthMm: 800 });
    const cabinets = fit.elements.filter((e) => e.kind === 'cabinets');
    expect(cabinets.every((c) => c.xMm + c.widthMm <= 1600 || c.xMm >= 2400)).toBe(true);
    expect(fittedCommands(withDoor, [fit], catalog).some((c) => c.type === 'addOpening')).toBe(false);
  });

  it('remembers which read element each piece came from', () => {
    const fit = fitWall(project(4000), 0, checked([['door', 900, 1000], ['cabinets', 1200, null], ['sink', 800, null]]), catalog);
    expect(fit.elements.map((e) => [e.kind, e.source])).toEqual([
      ['door', 0],
      ['cabinets', 1],
      ['cabinets', 1],
      ['sink', 2],
    ]);
  });
});

describe('fittedAdditions', () => {
  it('pairs each new opening and unit with the element it came from, and skips a matched opening', () => {
    const p = project(4000);
    const withDoor = { ...p, room: addOpening(p.room, 0, 2000, 'door', 'd1') };
    const fit = fitWall(withDoor, 0, checked([['window', 1000, 500], ['door', 900, null], ['sink', 800, null]]), catalog);
    const { removals, additions } = fittedAdditions(withDoor, [fit], catalog);
    expect(removals).toEqual([]);
    expect(additions.map((a) => [a.command.type, a.element.kind, a.element.source, a.wallIndex])).toEqual([
      ['addOpening', 'window', 0, 0],
      ['addItem', 'sink', 2, 0],
    ]);
  });
});

describe('fittedCommands', () => {
  it('replaces units on read walls only', () => {
    const empty = project(4000);
    const { project: p } = compileCommands(
      empty,
      [
        { type: 'addItem', catalogId: 'base-600x560x720', wall: 'w1', alongMm: 2000 },
        { type: 'addItem', catalogId: 'island-1200x900', x: 2000, y: 1500 },
      ],
      catalog,
      makeId
    );
    const fit = fitWall(p, 0, checked([['sink', 800, 1000]]), catalog);
    const commands = fittedCommands(p, [fit], catalog);
    expect(commands[0]).toEqual({ type: 'removeItem', item: 'i1' });
    expect(commands.filter((c) => c.type === 'removeItem')).toHaveLength(1);
    const next = compileCommands(p, commands, catalog, makeId).project;
    expect(next.items.map((it) => it.catalogId).sort()).toEqual(['island-1200x900', 'sink-base-800']);
    expect(validatePlan(next).valid).toBe(true);
  });

  it("measures alongMm from the wall's start corner", () => {
    const p = project(3000, 3000, { reverse: true });
    const fit = fitWall(p, 0, checked([['sink', 800, 1000]]), catalog);
    expect(fittedCommands(p, [fit], catalog)).toEqual([{ type: 'addItem', catalogId: 'sink-base-800', wall: 'w1', alongMm: 2000 }]);
  });
});
