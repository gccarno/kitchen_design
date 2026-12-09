import { describe, it, expect, beforeAll } from 'vitest';
import sharp from 'sharp';
import type { z } from 'zod';
import { readRoom, ReadRoomError } from './read-room';
import type { LLMProvider, VisionRequest } from './provider';
import { loadCatalog } from '../catalog/loader';
import { commitRevision } from '../plan/diff';
import { addOpening } from '../plan/openings';
import { ProjectSchema, type Photo, type Project } from '../plan/schemas';

/** Replays queued outcomes and records every vision request. */
class StubProvider implements LLMProvider {
  requests: VisionRequest<unknown>[] = [];
  constructor(private outcomes: unknown[]) {}
  async completeText(): Promise<string> {
    throw new Error('not used');
  }
  async completeJSON<T>(): Promise<T> {
    throw new Error('not used');
  }
  async chatWithVision<T>(req: VisionRequest<T>): Promise<T> {
    this.requests.push(req as VisionRequest<unknown>);
    const next = this.outcomes.shift();
    if (next === undefined) throw new Error('stub: no more outcomes');
    return (req.schema as z.ZodType<T>).parse(next);
  }
}

const catalog = loadCatalog();
const el = (kind: string, widthMm: number, fromLeftMm: number | null = null) => ({ kind, widthMm, fromLeftMm, confidence: 0.8 });
const DOOR = el('door', 900, 200);
const WINDOW = el('window', 1200);
const SINK = el('sink', 800);
const RANGE = el('range', 760);
const DISHWASHER = el('dishwasher', 600);
/** An answer reading wall 1 (or another wall number, which a photo tagged with wall 1 rejects). */
const answer = (elements: unknown[], wall = 1) => ({
  confidence: 0.6,
  notes: '',
  walls: [{ wall, leftEndVisible: true, rightEndVisible: true, elements }],
});
const REJECTED = answer([], 3);

let jpeg: Buffer;
beforeAll(async () => {
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 9, g: 9, b: 9 } } }).jpeg().toBuffer();
});

const photo = (id: string): Photo => ({ id, path: `photos/${id}.jpg`, width: 64, height: 48, walls: ['a'] });
const project = (): Project =>
  ProjectSchema.parse({
    id: '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b',
    name: 'P',
    units: 'mm',
    createdAt: 'x',
    updatedAt: 'x',
    revision: 2,
    photos: [photo('p1'), photo('p2')],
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

let ids = 0;
const run = (provider: LLMProvider, p = project()) => readRoom({ project: p, catalog, provider, readPhoto: async () => jpeg, makeId: () => `n${++ids}` });
const commit = (p: Project, r: Awaited<ReturnType<typeof readRoom>>) => commitRevision(p, r.patch, { baseRevision: r.baseRevision, source: 'llm', summary: r.summary });

describe('readRoom', () => {
  it('reads each photo in turn and proposes what two photos agree on', async () => {
    const provider = new StubProvider([answer([DOOR, SINK]), answer([DOOR, SINK])]);
    const p = project();
    const r = await run(provider, p);
    expect(provider.requests).toHaveLength(2);
    expect(r.summary).toBe('Doors, windows and units from photos');
    const next = commit(p, r);
    expect(next.room.openings).toEqual([expect.objectContaining({ wallId: 'a', kind: 'door' })]);
    expect(next.items.map((it) => it.catalogId)).toEqual(['sink-base-800']);
    expect(r.report[0].elements.map((e) => [e.kind, e.status])).toEqual([
      ['door', 'agreed'],
      ['sink', 'agreed'],
    ]);
    expect(r.report[0].elements[0].photoIds).toEqual(['p1', 'p2']);
  });

  it('asks once more about a wall the photos disagree on, and keeps what it confirms', async () => {
    const provider = new StubProvider([answer([WINDOW, SINK, RANGE]), answer([WINDOW, DISHWASHER, RANGE]), answer([WINDOW, SINK, RANGE])]);
    const p = project();
    const r = await run(provider, p);
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests[2].images).toHaveLength(2);
    const catalogIds = commit(p, r).items.map((it) => it.catalogId);
    expect(catalogIds).toContain('sink-base-800');
    expect(catalogIds.some((id) => id.startsWith('dishwasher'))).toBe(false);
    expect(r.warnings.join(' ')).not.toMatch(/uncertain/);
  });

  it('marks a disagreement uncertain when the follow-up fails', async () => {
    const provider = new StubProvider([answer([WINDOW, SINK, RANGE]), answer([WINDOW, DISHWASHER, RANGE]), REJECTED, REJECTED]);
    const r = await run(provider);
    expect(provider.requests).toHaveLength(4);
    expect(r.report[0].elements.filter((e) => e.status === 'uncertain').map((e) => e.kind)).toEqual(['sink', 'dishwasher']);
    expect(r.warnings).toContain('2 things the photos disagree on are marked uncertain.');
  });

  it('goes on without a photo it cannot read, and says so', async () => {
    const provider = new StubProvider([REJECTED, REJECTED, answer([SINK])]);
    const r = await run(provider);
    expect(provider.requests).toHaveLength(3);
    expect(r.warnings).toContain("Photo 1 couldn't be read, so it was left out.");
    expect(r.report[0].photoIds).toEqual(['p2']);
  });

  it('fails when no photo can be read', async () => {
    const err = await run(new StubProvider([REJECTED, REJECTED, REJECTED, REJECTED])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReadRoomError);
    expect((err as ReadRoomError).message).toMatch(/None of the photos could be read/);
  });

  it('says which walls no photo shows', async () => {
    const r = await run(new StubProvider([answer([SINK]), answer([SINK])]));
    expect(r.warnings).toContain("Wall 3 isn't in any photo, so nothing was placed on it.");
  });

  it('leaves out an opening that would overlap another, and says so, instead of failing', async () => {
    const twoWindows = [el('window', 1200, 500), el('window', 1200, 900)];
    const p = project();
    const r = await run(new StubProvider([answer(twoWindows), answer(twoWindows)]), p);
    expect(commit(p, r).room.openings.filter((o) => o.kind === 'window')).toHaveLength(1);
    expect(r.warnings.join(' ')).toMatch(/Couldn't add a window on wall 1: .*overlap/);
  });

  it('links each reported element to what it added', async () => {
    const p = project();
    const r = await run(new StubProvider([answer([DOOR, SINK]), answer([DOOR, SINK])]), p);
    const next = commit(p, r);
    const [door, sink] = r.report[0].elements;
    expect(door).toMatchObject({ outcome: 'added', placed: 'seen', ids: [next.room.openings[0].id] });
    expect(sink).toMatchObject({ outcome: 'added', placed: 'guessed', ids: [next.items[0].id] });
  });

  it('a stretch of cabinets reports every unit it became', async () => {
    const p = project();
    const stretch = [el('cabinets', 1200)];
    const r = await run(new StubProvider([answer(stretch), answer(stretch)]), p);
    const ids = r.report[0].elements[0].ids;
    expect(ids).toHaveLength(2);
    const itemIds = commit(p, r).items.map((it) => it.id);
    expect(ids.every((id) => itemIds.includes(id))).toBe(true);
  });

  it('an opening the room already has is reported as already there', async () => {
    const base = project();
    const p = { ...base, room: addOpening(base.room, 0, 1500, 'door', 'd1') };
    const r = await run(new StubProvider([answer([DOOR]), answer([DOOR])]), p);
    expect(r.report[0].elements[0]).toMatchObject({ kind: 'door', outcome: 'already', ids: ['d1'], placed: 'seen' });
  });

  it('an element that could not be placed is reported left out', async () => {
    const twoWindows = [el('window', 1200, 500), el('window', 1200, 900)];
    const overlap = await run(new StubProvider([answer(twoWindows), answer(twoWindows)]));
    expect(overlap.report[0].elements.map((e) => [e.outcome, e.ids.length])).toEqual([
      ['added', 1],
      ['left-out', 0],
    ]);
    const sinks = [SINK, SINK, SINK, SINK, SINK];
    const tooMany = await run(new StubProvider([answer(sinks), answer(sinks)]));
    expect(tooMany.report[0].elements.some((e) => e.outcome === 'left-out' && e.ids.length === 0)).toBe(true);
  });

  it('does not change the project it was given', async () => {
    const p = project();
    const before = structuredClone(p);
    await run(new StubProvider([answer([DOOR, SINK]), answer([DOOR, SINK])]), p);
    expect(p).toEqual(before);
  });
});
