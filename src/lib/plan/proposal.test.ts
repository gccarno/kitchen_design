import { describe, it, expect } from 'vitest';
import { proposalFromExtraction, proposalFromReading, proposalForPlan, proposalForPricing, proposalForRoom, proposalForUnits } from './proposal';
import { commitRevision } from './diff';
import { ProjectSchema, type Room } from './schemas';

const project = ProjectSchema.parse({
  id: 'p',
  name: 'K',
  units: 'mm',
  createdAt: 'x',
  updatedAt: 'x',
  revision: 4,
  photos: [],
  room: {
    polygon: [
      [0, 0],
      [3000, 0],
      [3000, 4000],
      [0, 4000],
    ],
    walls: ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 })),
    openings: [],
  },
  items: [],
  history: [],
});

const room: Room = {
  polygon: [
    [0, 0],
    [2000, 0],
    [2000, 2000],
    [0, 2000],
  ],
  walls: ['w', 'x', 'y', 'z'].map((id) => ({ id, thicknessMm: 100 })),
  openings: [],
};

describe('proposalForPricing', () => {
  it('adds, changes and removes the pricing as a user proposal', () => {
    const pricing = { currency: 'USD', unitPrices: { 'range-760': 900 } };
    const add = proposalForPricing(project, pricing, 'Set the price');
    expect(add).toMatchObject({ baseRevision: 4, source: 'user', summary: 'Set the price' });
    expect(add.patch).toEqual([{ op: 'add', path: '/pricing', value: pricing }]);
    const withPricing = { ...project, pricing };
    expect(proposalForPricing(withPricing, { ...pricing, taxPct: 8 }, 's').patch).toEqual([
      { op: 'add', path: '/pricing/taxPct', value: 8 },
    ]);
    expect(proposalForPricing(withPricing, undefined, 's').patch).toEqual([{ op: 'remove', path: '/pricing' }]);
  });
});

describe('proposalForUnits', () => {
  it('switches the project units as one undoable revision', () => {
    const p = proposalForUnits(project, 'in', 'Show lengths in feet and inches');
    expect(p).toMatchObject({ baseRevision: 4, source: 'user' });
    expect(p.patch).toEqual([{ op: 'replace', path: '/units', value: 'in' }]);
    const next = commitRevision(project, p.patch, { baseRevision: 4, source: 'user', summary: p.summary });
    expect(next.units).toBe('in');
    expect(next.history.at(-1)?.inverse).toEqual([{ op: 'replace', path: '/units', value: 'mm' }]);
  });

  it('proposes nothing when the units are already that', () => {
    expect(proposalForUnits(project, 'mm', 's').patch).toEqual([]);
  });
});

describe('proposalForRoom', () => {
  it('builds a user proposal whose patch commits to exactly that room', () => {
    const p = proposalForRoom(project, room, 'Sketched room');
    expect(p).toMatchObject({ baseRevision: 4, summary: 'Sketched room', source: 'user' });
    const next = commitRevision(project, p.patch, { baseRevision: p.baseRevision, source: p.source, summary: p.summary });
    expect(next.room).toEqual(room);
  });
});

describe('proposalForPlan', () => {
  it('can change just the items', () => {
    const items = [{ id: 'i', catalogId: 'c', sizeMm: { w: 600, d: 560, h: 720 }, position: { x: 1000, y: 1000 }, rotationDeg: 0 }];
    const p = proposalForPlan(project, { items }, 'Add c');
    expect(p.patch.every((op) => op.path.startsWith('/items'))).toBe(true);
    const next = commitRevision(project, p.patch, { baseRevision: 4, source: 'user', summary: p.summary });
    expect(next.items).toEqual(items);
    expect(next.room).toEqual(project.room);
  });
});

describe('proposalFromExtraction', () => {
  it('carries the model output into an llm proposal', () => {
    const p = proposalFromExtraction({
      patch: [{ op: 'replace', path: '/name', value: 'x' }],
      baseRevision: 4,
      confidence: 0.6,
      notes: 'n',
      warnings: ['w'],
    });
    expect(p).toEqual({
      patch: [{ op: 'replace', path: '/name', value: 'x' }],
      baseRevision: 4,
      summary: 'Room from photos',
      source: 'llm',
      confidence: 0.6,
      notes: 'n',
      warnings: ['w'],
    });
  });

  it("carries the models' reasoning, dropping anything malformed", () => {
    const p = proposalFromExtraction({
      patch: [],
      baseRevision: 4,
      confidence: 0.6,
      notes: 'n',
      warnings: [],
      reasoning: [{ model: 'a/m:free', outcome: 'ok', text: 'Photo 1 shows the sink wall.' }, { nope: true }],
    });
    expect(p.reasoning).toEqual([{ model: 'a/m:free', outcome: 'ok', text: 'Photo 1 shows the sink wall.' }]);
    expect(proposalFromExtraction({ patch: [], baseRevision: 4, confidence: 0.6, notes: 'n', warnings: [], reasoning: 'x' })).not.toHaveProperty('reasoning');
  });
});

describe('proposalFromReading', () => {
  it("carries the photo reading into an llm proposal, with the models' reasoning", () => {
    const p = proposalFromReading({
      patch: [{ op: 'replace', path: '/name', value: 'x' }],
      baseRevision: 5,
      summary: 'Doors, windows and units from photos',
      confidence: 0.7,
      notes: '',
      warnings: ['Wall 3 isn\'t in any photo, so nothing was placed on it.'],
      reasoning: [{ model: 'a/m:free', outcome: 'ok', text: 'The sink is under the window.' }],
    });
    expect(p).toEqual({
      patch: [{ op: 'replace', path: '/name', value: 'x' }],
      baseRevision: 5,
      summary: 'Doors, windows and units from photos',
      source: 'llm',
      confidence: 0.7,
      notes: '',
      warnings: ['Wall 3 isn\'t in any photo, so nothing was placed on it.'],
      reasoning: [{ model: 'a/m:free', outcome: 'ok', text: 'The sink is under the window.' }],
    });
  });

  const reading = { patch: [], baseRevision: 5, summary: 'S', confidence: 0.7, notes: '', warnings: [] };
  const review = [
    {
      wallId: 'a',
      photoIds: ['p1'],
      elements: [{ kind: 'sink', status: 'single', photoIds: ['p1'], ids: ['n1'], placed: 'guessed', outcome: 'added' }],
    },
  ];

  it("keeps the reading's review of each wall", () => {
    expect(proposalFromReading({ ...reading, report: review }).review).toEqual(review);
  });

  it('has no review for a result without one, or from before reviews', () => {
    expect('review' in proposalFromReading(reading)).toBe(false);
    const old = [{ wallId: 'a', photoIds: ['p1'], elements: [{ kind: 'sink', status: 'single', photoIds: ['p1'] }] }];
    expect('review' in proposalFromReading({ ...reading, report: old })).toBe(false);
  });
});
