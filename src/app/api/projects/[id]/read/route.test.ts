import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { z } from 'zod';
import { createProject, loadProject } from '@/lib/storage/projects';
import { POST as upload } from '@/app/api/upload/route';
import { POST as commit } from '../revisions/route';
import type { LLMProvider, VisionRequest } from '@/lib/llm';
import { LLMNotConfiguredError } from '@/lib/llm';
import type { Project } from '@/lib/plan/schemas';
import { MemJobStore } from '@/lib/jobs/mem-jobs';

const providerFromEnv = vi.fn<() => LLMProvider>();
vi.mock('@/lib/llm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/llm')>()),
  providerFromEnv: () => providerFromEnv(),
}));
const { POST } = await import('./route');
const { GET: pollJob } = await import('@/app/api/jobs/[id]/route');

function stub(outcomes: unknown[]): LLMProvider {
  return {
    async completeText() {
      throw new Error('unused');
    },
    async completeJSON() {
      throw new Error('unused');
    },
    async chatWithVision<T>(req: VisionRequest<T>) {
      return (req.schema as z.ZodType<T>).parse(outcomes.shift());
    },
  };
}

/** One photo, untagged: the model says it shows wall 1, with a sink on it. */
const ANSWER = {
  confidence: 0.7,
  notes: 'sink under the window',
  walls: [{ wall: 1, leftEndVisible: true, rightEndVisible: true, elements: [{ kind: 'sink', widthMm: 800, fromLeftMm: 1000, confidence: 0.8 }] }],
};

function post(id: string, body: unknown): Promise<Response> {
  const req = new Request(`http://localhost/api/projects/${id}/read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return POST(req, { params: Promise.resolve({ id }) });
}

async function settle(jobId: string): Promise<{ status: string; result: any; error: any }> {
  for (let i = 0; i < 400; i++) {
    const job = await (await pollJob(new Request('http://localhost/x'), { params: Promise.resolve({ id: jobId }) })).json();
    if (job.status === 'done' || job.status === 'failed') return job;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('job did not settle');
}

const send = (id: string, baseRevision: number, patch: unknown[]) =>
  commit(
    new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision, patch, summary: 'x', source: 'user' }),
    }),
    { params: Promise.resolve({ id }) }
  );

async function addPhoto(id: string) {
  const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 1, g: 1, b: 1 } } }).jpeg().toBuffer();
  const form = new FormData();
  form.append('projectId', id);
  form.append('file', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }));
  await upload(new Request('http://localhost/api/upload', { method: 'POST', body: form }));
}

/** A kitchen whose room has been set (revision > 0), with one photo. */
async function readyProject(dataDir: string, kind: 'kitchen' | 'closet' = 'kitchen'): Promise<Project> {
  const p = createProject(dataDir, { name: 'P', kind });
  await addPhoto(p.id);
  expect((await send(p.id, 0, [{ op: 'replace', path: '/name', value: 'Q' }])).status).toBe(200);
  return loadProject(dataDir, p.id);
}

describe('POST /api/projects/[id]/read', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'kd-read-'));
    process.env.DATA_DIR = dataDir;
    providerFromEnv.mockReset();
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('reads the photos into a proposal as a job, without changing the project', async () => {
    const p = await readyProject(dataDir);
    providerFromEnv.mockReturnValue(stub([ANSWER]));
    const res = await post(p.id, {});
    expect(res.status).toBe(202);
    const job = await settle((await res.json()).jobId);
    expect(job.status).toBe('done');
    expect(job.result).toMatchObject({ summary: 'Doors, windows and units from photos', baseRevision: p.revision, notes: 'sink under the window' });
    expect(loadProject(dataDir, p.id)).toEqual(p);
    expect((await send(p.id, job.result.baseRevision, job.result.patch)).status).toBe(200);
    expect(loadProject(dataDir, p.id).items.map((it) => it.catalogId)).toEqual(['sink-base-800']);
  });

  it('refuses before starting a job when there is nothing to read into', async () => {
    const create = vi.spyOn(MemJobStore.prototype, 'create');
    providerFromEnv.mockReturnValue(stub([]));
    const errorOf = async (id: string, body: unknown = {}) => {
      const res = await post(id, body);
      return [res.status, (await res.json()).error];
    };
    const noPhotos = createProject(dataDir, { name: 'P' });
    expect(await errorOf(noPhotos.id)).toEqual([400, 'upload at least one photo first']);
    const fresh = createProject(dataDir, { name: 'P' });
    await addPhoto(fresh.id);
    expect(await errorOf(fresh.id)).toEqual([400, 'sketch the room first: the photos are read against its walls']);
    const closet = await readyProject(dataDir, 'closet');
    expect(await errorOf(closet.id)).toEqual([400, 'photos are read into kitchens only']);
    const ready = await readyProject(dataDir);
    expect((await errorOf(ready.id, { hint: 5 }))[0]).toBe(400);
    expect((await errorOf(ready.id, 'not json'))[0]).toBe(400);
    expect((await errorOf('../x'))[0]).toBe(400);
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
  });

  it('answers 503 when no model is configured', async () => {
    const p = await readyProject(dataDir);
    providerFromEnv.mockImplementation(() => {
      throw new LLMNotConfiguredError();
    });
    const res = await post(p.id, {});
    expect(res.status).toBe(503);
  });

  it('answers 404 for an unknown project', async () => {
    expect((await post('3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b', {})).status).toBe(404);
  });
});
