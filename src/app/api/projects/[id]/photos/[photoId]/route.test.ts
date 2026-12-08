import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { createProject, loadProject } from '@/lib/storage/projects';
import { POST as upload } from '@/app/api/upload/route';
import { GET, PATCH, DELETE as removePhoto } from './route';
import { PUT, DELETE } from './reference/route';

type Params = { params: Promise<{ id: string; photoId: string }> };
const ctx = (id: string, photoId: string): Params => ({ params: Promise.resolve({ id, photoId }) });

async function uploadPhoto(projectId: string, w = 400, h = 300): Promise<string> {
  const jpeg = await sharp({ create: { width: w, height: h, channels: 3, background: { r: 1, g: 2, b: 3 } } })
    .jpeg()
    .toBuffer();
  const form = new FormData();
  form.append('projectId', projectId);
  form.append('file', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }));
  const res = await upload(new Request('http://localhost/api/upload', { method: 'POST', body: form }));
  return ((await res.json()) as { photo: { id: string } }).photo.id;
}

function putRef(id: string, photoId: string, body: unknown): Promise<Response> {
  const req = new Request(`http://localhost/api/projects/${id}/photos/${photoId}/reference`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return PUT(req, ctx(id, photoId));
}

describe('photo routes', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'kd-photo-'));
    process.env.DATA_DIR = dataDir;
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  describe('GET /api/projects/[id]/photos/[photoId]', () => {
    it('serves the stored JPEG', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id, 400, 300);
      const res = await GET(new Request('http://localhost/x'), ctx(p.id, photoId));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/jpeg');
      const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
      expect([meta.width, meta.height]).toEqual([400, 300]);
    });

    it('serves a small version for the photo grid when asked for w=320', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id, 1600, 1200);
      const res = await GET(new Request('http://localhost/x?w=320'), ctx(p.id, photoId));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toMatch(/immutable/);
      const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
      expect([meta.width, meta.height]).toEqual([320, 240]);
    });

    it('refuses a width it does not offer', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      expect((await GET(new Request('http://localhost/x?w=5000'), ctx(p.id, photoId))).status).toBe(400);
      expect((await GET(new Request('http://localhost/x?w=abc'), ctx(p.id, photoId))).status).toBe(400);
    });

    it('returns 400 for a non-UUID project id', async () => {
      const res = await GET(new Request('http://localhost/x'), ctx('..', randomUUID()));
      expect(res.status).toBe(400);
    });

    it('returns 404 for an unknown project', async () => {
      const res = await GET(new Request('http://localhost/x'), ctx(randomUUID(), randomUUID()));
      expect(res.status).toBe(404);
    });

    it('returns 404 for a photo id not listed on the project', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const res = await GET(new Request('http://localhost/x'), ctx(p.id, '../project.json'));
      expect(res.status).toBe(404);
    });
  });

  describe('PUT/DELETE .../reference', () => {
    it('resolves and stores the reference on the photo', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      const res = await putRef(p.id, photoId, { kind: 'credit_card', side: 'long', pixelBox: [120, 90, 20, 30] });
      expect(res.status).toBe(200);
      const ref = loadProject(dataDir, p.id).photos[0].referenceObject;
      expect(ref).toEqual({ kind: 'credit_card', side: 'long', knownSizeMm: 85.6, pixelBox: [20, 30, 120, 90] });
    });

    it('stores a custom size', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      const res = await putRef(p.id, photoId, {
        kind: 'custom',
        side: 'long',
        customSizeMm: 600,
        pixelBox: [0, 0, 100, 10],
      });
      expect(res.status).toBe(200);
      expect(loadProject(dataDir, p.id).photos[0].referenceObject?.knownSizeMm).toBe(600);
    });

    it('rejects a box outside the photo with 400 and leaves the project unchanged', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id, 400, 300);
      const res = await putRef(p.id, photoId, { kind: 'credit_card', side: 'long', pixelBox: [0, 0, 500, 100] });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/outside/);
      expect(loadProject(dataDir, p.id).photos[0].referenceObject).toBeUndefined();
    });

    it('rejects a malformed body with 400', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      const res = await putRef(p.id, photoId, { kind: 'tape_measure', side: 'long', pixelBox: [0, 0, 1, 1] });
      expect(res.status).toBe(400);
    });

    it('returns 404 for an unknown photo', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const res = await putRef(p.id, randomUUID(), { kind: 'credit_card', side: 'long', pixelBox: [0, 0, 1, 1] });
      expect(res.status).toBe(404);
    });

    it('DELETE clears the reference', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      await putRef(p.id, photoId, { kind: 'credit_card', side: 'long', pixelBox: [0, 0, 100, 60] });
      const res = await DELETE(new Request('http://localhost/x', { method: 'DELETE' }), ctx(p.id, photoId));
      expect(res.status).toBe(200);
      expect(loadProject(dataDir, p.id).photos[0].referenceObject).toBeUndefined();
    });
  });

  describe('PATCH /api/projects/[id]/photos/[photoId]', () => {
    const patch = (id: string, photoId: string, body: unknown) =>
      PATCH(
        new Request('http://localhost/x', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        ctx(id, photoId)
      );

    it('stores a trimmed label on the photo and returns the photo', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      const res = await patch(p.id, photoId, { label: '  sink wall ' });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { photo: { label?: string } }).photo.label).toBe('sink wall');
      expect(loadProject(dataDir, p.id).photos[0].label).toBe('sink wall');
    });

    it('clears the label when it is empty', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      await patch(p.id, photoId, { label: 'sink wall' });
      expect((await patch(p.id, photoId, { label: '  ' })).status).toBe(200);
      expect(loadProject(dataDir, p.id).photos[0].label).toBeUndefined();
    });

    it('rejects a label that is too long or not text, and an unknown photo', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      expect((await patch(p.id, photoId, { label: 'x'.repeat(61) })).status).toBe(400);
      expect((await patch(p.id, photoId, { label: 7 })).status).toBe(400);
      expect((await patch(p.id, randomUUID(), { label: 'a' })).status).toBe(404);
      expect(loadProject(dataDir, p.id).photos[0].label).toBeUndefined();
    });
  });

  describe('PATCH walls', () => {
    const patch = (id: string, photoId: string, body: unknown) =>
      PATCH(
        new Request('http://localhost/x', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        ctx(id, photoId)
      );
    async function setup() {
      const p = createProject(dataDir, { name: 'P' });
      const photoId = await uploadPhoto(p.id);
      return { id: p.id, photoId, walls: p.room.walls.map((w) => w.id) };
    }

    it('stores the walls a photo shows, in order, leaving the label alone', async () => {
      const { id, photoId, walls } = await setup();
      await patch(id, photoId, { label: 'sink wall' });
      const res = await patch(id, photoId, { walls: [walls[1], walls[0]] });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { photo: { walls?: string[] } }).photo.walls).toEqual([walls[1], walls[0]]);
      expect(loadProject(dataDir, id).photos[0]).toMatchObject({ label: 'sink wall', walls: [walls[1], walls[0]] });
    });

    it('clears the walls with an empty list', async () => {
      const { id, photoId, walls } = await setup();
      await patch(id, photoId, { walls: [walls[0]] });
      expect((await patch(id, photoId, { walls: [] })).status).toBe(200);
      expect(loadProject(dataDir, id).photos[0].walls).toBeUndefined();
    });

    it('leaves the walls alone when only the label changes', async () => {
      const { id, photoId, walls } = await setup();
      await patch(id, photoId, { walls: [walls[2]] });
      await patch(id, photoId, { label: 'fridge' });
      expect(loadProject(dataDir, id).photos[0].walls).toEqual([walls[2]]);
    });

    it('rejects an unknown wall id, a repeat, or more than two', async () => {
      const { id, photoId, walls } = await setup();
      for (const bad of [['nope'], [walls[0], walls[0]], walls.slice(0, 3), 'x', [3]]) {
        expect((await patch(id, photoId, { walls: bad })).status).toBe(400);
      }
      expect(loadProject(dataDir, id).photos[0].walls).toBeUndefined();
    });

    it('rejects a body with neither label nor walls', async () => {
      const { id, photoId } = await setup();
      expect((await patch(id, photoId, {})).status).toBe(400);
    });
  });

  describe('DELETE /api/projects/[id]/photos/[photoId]', () => {
    const del = (id: string, photoId: string) => removePhoto(new Request('http://localhost/x', { method: 'DELETE' }), ctx(id, photoId));

    it('removes the photo from the project and its file, and returns the remaining photos', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const keep = await uploadPhoto(p.id);
      const drop = await uploadPhoto(p.id);
      const res = await del(p.id, drop);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { photos: { id: string }[] };
      expect(body.photos.map((ph) => ph.id)).toEqual([keep]);
      expect(loadProject(dataDir, p.id).photos.map((ph) => ph.id)).toEqual([keep]);
      expect((await GET(new Request('http://localhost/x'), ctx(p.id, drop))).status).toBe(404);
    });

    it('returns 400 for a bad project id and 404 for an unknown project or photo', async () => {
      const p = createProject(dataDir, { name: 'P' });
      const photo = await uploadPhoto(p.id);
      expect((await del('..', photo)).status).toBe(400);
      expect((await del(randomUUID(), photo)).status).toBe(404);
      expect((await del(p.id, 'not-listed')).status).toBe(404);
      expect(loadProject(dataDir, p.id).photos).toHaveLength(1);
    });
  });
});
