import { NextResponse } from 'next/server';
import { LLMNotConfiguredError, providerFromEnv } from '@/lib/llm';
import { getJobStore } from '@/lib/jobs';
import { dispatchJob } from '@/lib/jobs/dispatch';
import { ReadInputSchema } from '@/lib/jobs/handlers';
import { projectKind } from '@/lib/plan/schemas';
import { getRequestStorage, isValidProjectId } from '@/lib/storage';
import { withUnauthorized } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Reading the photos runs as a job (worker or in-process); this request only validates and enqueues.
export const maxDuration = 30;

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/projects/[id]/read — JSON body { hint? }.
 *
 * Starts a job that reads each of the project's photos on its own, cross-checks
 * the readings wall by wall, and answers 202 { jobId } at once. Poll
 * GET /api/jobs/[jobId]: when done, its `result` is
 * `{ patch, baseRevision, summary, confidence, notes, warnings, report }` — the
 * doors, windows and units the photos show, for review and commit via
 * POST .../revisions (the job does NOT change the project); when failed, its
 * `error` is `{ status: 502|500, error, issues? }`.
 *   400 bad request / no photos / room not set yet / a closet · 404 unknown project · 503 no LLM — all before any job exists
 */
async function handlePost(req: Request, { params }: Ctx): Promise<NextResponse> {
  const { id } = await params;
  if (!isValidProjectId(id)) return NextResponse.json({ error: 'invalid project id' }, { status: 400 });
  const { storage, userId } = await getRequestStorage();
  const project = await storage.projects.load(id);
  if (!project) return NextResponse.json({ error: 'project not found' }, { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'expected a JSON body' }, { status: 400 });
  }
  const input = ReadInputSchema.safeParse(body);
  if (!input.success) {
    const error = input.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    return NextResponse.json({ error }, { status: 400 });
  }

  if (project.photos.length === 0) return NextResponse.json({ error: 'upload at least one photo first' }, { status: 400 });
  if (projectKind(project) !== 'kitchen') return NextResponse.json({ error: 'photos are read into kitchens only' }, { status: 400 });
  if (project.revision === 0) {
    return NextResponse.json({ error: 'sketch the room first: the photos are read against its walls' }, { status: 400 });
  }

  try {
    providerFromEnv();
  } catch (err) {
    if (err instanceof LLMNotConfiguredError) {
      return NextResponse.json({ error: `${err.message} You can still add doors, windows and units by hand.` }, { status: 503 });
    }
    throw err;
  }

  const job = await (await getJobStore(userId)).create(id, 'read', input.data);
  await dispatchJob(job.id);
  return NextResponse.json({ jobId: job.id }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
}

export const POST = withUnauthorized(handlePost);
