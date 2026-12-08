import { describe, it, expect, beforeAll } from 'vitest';
import sharp from 'sharp';
import type { z } from 'zod';
import { PhotoReadError, readPhotoWalls, resolveWall } from './read-photo';
import type { CheckedWall } from '../plan/cross-check';
import { LLMRequestError, LLMResponseError } from './openai-compatible';
import type { LLMProvider, VisionRequest } from './provider';
import { ProjectSchema, type Photo, type Project } from '../plan/schemas';

/** Replays queued outcomes and records every vision request. */
class StubProvider implements LLMProvider {
  requests: VisionRequest<unknown>[] = [];
  constructor(private outcomes: Array<unknown | Error>) {}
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
    if (next instanceof Error) throw next;
    return (req.schema as z.ZodType<T>).parse(next);
  }
}

const wall = (n: number, elements: unknown[] = []) => ({ wall: n, leftEndVisible: true, rightEndVisible: true, elements });
const reading = (walls: unknown[]) => ({ confidence: 0.6, notes: 'n', walls });
const sink = { kind: 'sink', widthMm: 800, fromLeftMm: 600, confidence: 0.8 };

let jpeg: Buffer;
beforeAll(async () => {
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 9, g: 9, b: 9 } } }).jpeg().toBuffer();
});

const project: Project = ProjectSchema.parse({
  id: '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b',
  name: 'P',
  units: 'mm',
  createdAt: 'x',
  updatedAt: 'x',
  revision: 3,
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
const photo = (walls?: string[]): Photo => ({ id: 'ph', path: 'photos/ph.jpg', width: 64, height: 48, ...(walls ? { walls } : {}) });
const read = (provider: LLMProvider, p: Photo) => readPhotoWalls({ project, photo: p, bytes: jpeg, provider });

describe('readPhotoWalls', () => {
  it('reads the tagged walls, in the order tagged, as wall ids', async () => {
    const provider = new StubProvider([reading([wall(1, [sink]), wall(2)])]);
    const r = await read(provider, photo(['b', 'a']));
    expect(r.photoId).toBe('ph');
    expect(r.walls.map((w) => w.wallId)).toEqual(['b', 'a']);
    expect(r.walls[1].elements).toEqual([sink]);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].images).toHaveLength(1);
    expect(provider.requests[0].user).toMatch(/Wall 2: 4000 mm long, on the left/);
    expect(provider.requests[0].user).toMatch(/Wall 1: 3000 mm long, on the right/);
  });

  it('asks again once, saying what was wrong, and uses the corrected answer', async () => {
    const provider = new StubProvider([reading([wall(1)]), reading([wall(1, [sink]), wall(2)])]);
    const r = await read(provider, photo(['a', 'b']));
    expect(provider.requests[1].user).toMatch(/previous answer was rejected/i);
    expect(provider.requests[1].user).toMatch(/wall 2 is missing/i);
    expect(r.walls[0].elements).toHaveLength(1);
  });

  it('gives up after a second bad answer, with the issues', async () => {
    const provider = new StubProvider([reading([wall(1)]), reading([wall(1)])]);
    const err = await read(provider, photo(['a', 'b'])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PhotoReadError);
    expect((err as PhotoReadError).issues.join(' ')).toMatch(/wall 2 is missing/i);
    expect((err as PhotoReadError).photoId).toBe('ph');
  });

  it('retries a malformed answer, as for room extraction', async () => {
    const provider = new StubProvider([new LLMResponseError('not JSON', 'oops'), reading([wall(1)])]);
    expect((await read(provider, photo(['a']))).walls).toHaveLength(1);
  });

  it('offers every wall for an untagged photo, and takes the one it says it shows', async () => {
    const provider = new StubProvider([reading([wall(3, [sink])])]);
    const r = await read(provider, photo());
    expect(provider.requests[0].user).toMatch(/which one or two/i);
    expect(provider.requests[0].user).toMatch(/Wall 4/);
    expect(r.walls.map((w) => w.wallId)).toEqual(['c']);
  });

  it('drops a tag for a wall the room no longer has', async () => {
    const provider = new StubProvider([reading([wall(1)])]);
    const r = await read(provider, photo(['gone', 'a']));
    expect(provider.requests[0].user).not.toMatch(/Wall 2:/);
    expect(provider.requests[0].user).toMatch(/Wall 1: 3000 mm long, filling the photo/);
    // Facing the top wall from inside, its left end is the west corner, where wall 4 meets it.
    expect(provider.requests[0].user).toMatch(/Wall 4 meets its left end and Wall 2 its right end/);
    expect(r.walls.map((w) => w.wallId)).toEqual(['a']);
  });

  it('lets a request error through untouched', async () => {
    const boom = new LLMRequestError('down');
    const err = await read(new StubProvider([boom]), photo(['a'])).catch((e: unknown) => e);
    expect(err).toBe(boom);
  });
});

describe('resolveWall', () => {
  const checked: CheckedWall = {
    wallId: 'a',
    photoIds: ['p1', 'p2'],
    leftEndSeen: true,
    rightEndSeen: true,
    elements: [],
    conflicts: [{ group: 0, between: ['window', null], sides: [{ photoIds: ['p1'], kinds: ['sink'] }, { photoIds: ['p2'], kinds: ['dishwasher'] }] }],
  };
  const photos = () => ['p1', 'p2'].map((id) => ({ photo: { ...photo(['a']), id }, bytes: jpeg }));

  it('sends every photo of the wall in one request and returns its reading', async () => {
    const provider = new StubProvider([reading([wall(1, [sink])])]);
    const r = await resolveWall({ project, wall: checked, photos: photos(), provider });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].images).toHaveLength(2);
    expect(provider.requests[0].user).toContain('photo 1 shows a sink and photo 2 shows a dishwasher');
    expect(r).toMatchObject({ wallId: 'a', elements: [expect.objectContaining({ kind: 'sink' })] });
  });

  it('returns null when the answer is rejected twice', async () => {
    const provider = new StubProvider([reading([wall(3)]), reading([wall(3)])]);
    expect(await resolveWall({ project, wall: checked, photos: photos(), provider })).toBeNull();
    expect(provider.requests).toHaveLength(2);
  });
});
