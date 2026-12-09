/**
 * Read a kitchen's doors, windows and units from its photos (room-from-photos
 * step 1.4): each photo on its own, then the readings cross-checked wall by
 * wall, one more request for each wall the photos disagree on, and what is
 * left fitted to the walls as a single proposal. Never changes the project.
 */
import { randomUUID } from 'node:crypto';
import type { Catalog } from '../catalog/loader';
import { CommandError, compileCommands, type Command } from '../plan/commands';
import { applyResolution, crossCheck, settle, type CheckedWall } from '../plan/cross-check';
import { planToJsonPatch } from '../plan/diff';
import { wallElevations } from '../plan/elevation';
import { fittedAdditions, fitWall } from '../plan/fit-walls';
import type { ReviewWall } from '../plan/photo-review';
import type { JsonPatchOp, Photo, Project } from '../plan/schemas';
import type { LLMProvider } from './provider';
import { PhotoReadError, readPhotoWalls, resolveWall, type PhotoReading } from './read-photo';

/** Follow-up requests one job makes at most, for the walls with the most disagreements. */
export const MAX_RESOLVE_CALLS = 4;
const NOTES_MAX = 500;

/** No photo could be read, so there is nothing to propose. */
export class ReadRoomError extends Error {
  constructor(readonly issues: string[]) {
    super(issues.join(' '));
    this.name = 'ReadRoomError';
  }
}

export interface ReadRoomResult {
  patch: JsonPatchOp[];
  baseRevision: number;
  summary: string;
  confidence: number;
  notes: string;
  warnings: string[];
  /** Per wall, what each read element became in the proposal (shown in the review). */
  report: ReviewWall[];
}

/** "a window on wall 2", "sink-base-800 on wall 1". */
function describeAddition(command: Command, catalog: Catalog): string {
  const wall = 'wall' in command && command.wall ? ` on wall ${command.wall.slice(1)}` : '';
  if (command.type === 'addOpening') return `a ${command.kind}${wall}`;
  if (command.type === 'addItem') return `${catalog.byId.get(command.catalogId)?.name ?? command.catalogId}${wall}`;
  return command.type;
}

/** Every item and opening id in a plan. */
const planIds = (p: Project) => new Set([...p.items.map((it) => it.id), ...p.room.openings.map((o) => o.id)]);

const list = (xs: Array<string | number>) => (xs.length < 2 ? String(xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export async function readRoom(input: {
  project: Project;
  catalog: Catalog;
  provider: LLMProvider;
  readPhoto: (photo: Photo) => Promise<Buffer>;
  hint?: string;
  makeId?: () => string;
}): Promise<ReadRoomResult> {
  const { project, catalog, provider, hint } = input;
  const warnings: string[] = [];
  const readings: PhotoReading[] = [];
  const bytes = new Map<string, Buffer>();

  // One at a time: the free models are rate limited.
  for (const [k, photo] of project.photos.entries()) {
    const data = await input.readPhoto(photo);
    bytes.set(photo.id, data);
    try {
      readings.push(await readPhotoWalls({ project, photo, bytes: data, provider, hint }));
    } catch (err) {
      if (!(err instanceof PhotoReadError)) throw err;
      warnings.push(`Photo ${k + 1} couldn't be read, so it was left out.`);
    }
  }
  if (readings.length === 0) throw new ReadRoomError(['None of the photos could be read.']);

  let walls: CheckedWall[] = crossCheck(project.room, readings);
  const photoById = new Map(project.photos.map((p) => [p.id, p]));
  const disputed = walls
    .filter((w) => w.conflicts.length > 0)
    .sort((a, b) => b.conflicts.length - a.conflicts.length)
    .slice(0, MAX_RESOLVE_CALLS);
  for (const wall of disputed) {
    const photos = wall.photoIds.map((id) => ({ photo: photoById.get(id)!, bytes: bytes.get(id)! }));
    const resolution = await resolveWall({ project, wall, photos, provider, hint });
    if (resolution) walls = walls.map((w) => (w === wall ? applyResolution(w, resolution) : w));
  }
  walls = walls.map(settle);

  const fitted = walls.map((w, i) => fitWall(project, i, w, catalog));
  const { removals, additions } = fittedAdditions(project, fitted, catalog);
  const makeId = input.makeId ?? randomUUID;
  // Removals name items of the project as it is, so they go first and together; then each
  // addition on its own, so one that can't be placed (e.g. two windows overlapping) is left out.
  let next = compileCommands(project, removals, catalog, makeId).project;
  /** The plan ids each read element became, keyed by `wallIndex:elementIndex`. */
  const added = new Map<string, string[]>();
  for (const { command, wallIndex, element } of additions) {
    try {
      const before = planIds(next);
      next = compileCommands(next, [command], catalog, makeId).project;
      const key = `${wallIndex}:${element.source}`;
      added.set(key, [...(added.get(key) ?? []), ...[...planIds(next)].filter((id) => !before.has(id))]);
    } catch (err) {
      if (!(err instanceof CommandError)) throw err;
      warnings.push(`Couldn't add ${describeAddition(command, catalog)}: ${err.message.replace(/^commands\[\d+\] \(\w+\): /, '')}.`);
    }
  }
  const patch = planToJsonPatch(project, next);

  walls.forEach((w, i) => {
    if (w.photoIds.length === 0) warnings.push(`Wall ${i + 1} isn't in any photo, so nothing was placed on it.`);
  });
  fitted.forEach((f) => {
    if (f.dropped.length) warnings.push(`Wall ${f.wallIndex + 1}: more than fits its length was seen; left out: ${f.dropped.map((e) => e.kind).join(', ')}.`);
  });
  const uncertain = walls.reduce((n, w) => n + w.elements.filter((e) => e.status === 'uncertain').length, 0);
  if (uncertain) warnings.push(`${uncertain} ${uncertain === 1 ? 'thing the photos disagree on is' : 'things the photos disagree on are'} marked uncertain.`);
  const read = new Set(fitted.filter((f) => f.photoIds.length > 0).map((f) => f.wallIndex));
  const replaced = wallElevations(project, catalog)
    .filter((e) => read.has(e.wallIndex) && e.pieces.some((p) => p.kind === 'base' || p.kind === 'appliance' || p.kind === 'tall'))
    .map((e) => e.wallIndex + 1);
  if (replaced.length) warnings.push(`Replaces the units already on wall${replaced.length > 1 ? 's' : ''} ${list(replaced)}.`);

  return {
    patch,
    baseRevision: project.revision,
    summary: 'Doors, windows and units from photos',
    confidence: readings.reduce((s, r) => s + r.confidence, 0) / readings.length,
    notes: readings
      .map((r) => r.notes.trim())
      .filter(Boolean)
      .join(' · ')
      .slice(0, NOTES_MAX),
    warnings,
    report: walls.map((w, i) => ({
      wallId: w.wallId,
      photoIds: w.photoIds,
      elements: w.elements.map((e, k) => {
        const existingId = fitted[i].elements.find((f) => f.source === k && f.existingId)?.existingId;
        const ids = existingId ? [existingId] : (added.get(`${i}:${k}`) ?? []);
        return {
          kind: e.kind,
          status: e.status === 'conflict' ? 'uncertain' : e.status,
          photoIds: [...new Set(e.sightings.map((s) => s.photoId).filter((id) => id !== 'resolution'))],
          ids,
          placed: existingId || e.sightings.some((s) => s.centreMm !== null) ? 'seen' : 'guessed',
          outcome: existingId ? 'already' : ids.length ? 'added' : 'left-out',
        };
      }),
    })),
  };
}
