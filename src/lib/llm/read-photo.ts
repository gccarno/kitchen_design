/**
 * Read one photo: what stands along each wall it shows, left to right
 * (room-from-photos step 1.3). The room's outline is already known, so the
 * model only says *what* is where; 1.4 cross-checks the readings of several
 * photos and turns them into a proposal. Never changes the project.
 */
import type { Photo, Project } from '../plan/schemas';
import { wallLengthMm } from '../plan/validate';
import type { CheckedWall } from '../plan/cross-check';
import { startIsLeft } from '../plan/walls';
import { askVisionWithOneRetry } from './ask';
import { prepareVisionImage } from './images';
import { buildReadPhotoPrompt, buildResolveWallPrompt, type ReadPromptWall } from './prompts';
import type { LLMProvider } from './provider';
import { checkPhotoReading, PhotoReadingSchema, type ReadKind } from './schemas';

export interface ReadElement {
  kind: ReadKind;
  widthMm: number;
  /** Left edge from the wall's left end as seen from inside the room; null when that corner wasn't in view. */
  fromLeftMm: number | null;
  confidence: number;
}

export interface WallReading {
  wallId: string;
  leftEndVisible: boolean;
  rightEndVisible: boolean;
  elements: ReadElement[];
}

export interface PhotoReading {
  photoId: string;
  confidence: number;
  notes: string;
  /** In the photo's tag order (left to right) when tagged; as the model gave them otherwise. */
  walls: WallReading[];
}

/** The model couldn't give a usable reading of this photo, even after one retry. */
export class PhotoReadError extends Error {
  constructor(
    readonly photoId: string,
    readonly issues: string[]
  ) {
    super(`could not read photo ${photoId}: ${issues.join('; ')}`);
    this.name = 'PhotoReadError';
  }
}

/** The walls meeting wall i's left and right ends, as you face it from inside (1-based). */
function neighbours(project: Project, i: number): { leftNeighbour: number; rightNeighbour: number } {
  const { room } = project;
  const n = room.polygon.length;
  const before = ((i - 1 + n) % n) + 1;
  const after = ((i + 1) % n) + 1;
  return startIsLeft(room, i) ? { leftNeighbour: before, rightNeighbour: after } : { leftNeighbour: after, rightNeighbour: before };
}

export async function readPhotoWalls(input: { project: Project; photo: Photo; bytes: Buffer; provider: LLMProvider; hint?: string }): Promise<PhotoReading> {
  const { project, photo, provider } = input;
  const { room } = project;
  const index = new Map(room.walls.map((w, i) => [w.id, i]));
  const tags = (photo.walls ?? []).filter((id) => index.has(id));
  const tagged = tags.length > 0;
  const offeredIdx = tagged ? tags.map((id) => index.get(id)!) : room.walls.map((_, i) => i);
  const position = (k: number): ReadPromptWall['position'] => (!tagged ? 'unknown' : tags.length === 1 ? 'only' : k === 0 ? 'left' : 'right');
  const walls: ReadPromptWall[] = offeredIdx.map((i, k) => ({ number: i + 1, lengthMm: wallLengthMm(room, i), position: position(k), ...neighbours(project, i) }));

  const vision = await prepareVisionImage(input.bytes);
  const prompt = buildReadPhotoPrompt({ walls, tagged, hint: input.hint });
  const offered = walls.map((w) => ({ number: w.number, lengthMm: w.lengthMm }));
  const result = await askVisionWithOneRetry(provider, prompt, [vision.image], PhotoReadingSchema, (answer) => checkPhotoReading(answer, offered, tagged));
  if (!result.ok) throw new PhotoReadError(photo.id, result.issues);

  const byNumber = new Map(result.value.walls.map((w) => [w.wall, w]));
  const order = tagged ? walls.map((w) => w.number) : result.value.walls.map((w) => w.wall);
  return {
    photoId: photo.id,
    confidence: result.value.confidence,
    notes: result.value.notes,
    walls: order.map((number) => {
      const w = byNumber.get(number)!;
      return { wallId: room.walls[number - 1].id, leftEndVisible: w.leftEndVisible, rightEndVisible: w.rightEndVisible, elements: w.elements };
    }),
  };
}

/**
 * One request with every photo of this wall, settling what they disagree on:
 * the whole wall again, left to right. Null when the answer is rejected twice.
 */
export async function resolveWall(input: {
  project: Project;
  wall: CheckedWall;
  photos: Array<{ photo: Photo; bytes: Buffer }>;
  provider: LLMProvider;
  hint?: string;
}): Promise<WallReading | null> {
  const { project, wall } = input;
  const i = project.room.walls.findIndex((w) => w.id === wall.wallId);
  if (i < 0) return null;
  const promptWall: ReadPromptWall = { number: i + 1, lengthMm: wallLengthMm(project.room, i), position: 'only', ...neighbours(project, i) };
  const numberOf = new Map(input.photos.map(({ photo }, k) => [photo.id, k + 1]));
  const prompt = buildResolveWallPrompt({
    wall: promptWall,
    photoCount: input.photos.length,
    agreed: wall.elements.filter((e) => e.status !== 'conflict').map((e) => e.kind),
    conflicts: wall.conflicts.map((c) => ({
      between: c.between,
      sides: c.sides.map((s) => ({ photos: s.photoIds.flatMap((id) => (numberOf.has(id) ? [numberOf.get(id)!] : [])), kinds: s.kinds })),
    })),
    hint: input.hint,
  });
  const images = await Promise.all(input.photos.map(async ({ bytes }) => (await prepareVisionImage(bytes)).image));
  const offered = [{ number: promptWall.number, lengthMm: promptWall.lengthMm }];
  const result = await askVisionWithOneRetry(input.provider, prompt, images, PhotoReadingSchema, (answer) => checkPhotoReading(answer, offered, true));
  if (!result.ok) return null;
  const w = result.value.walls[0];
  return { wallId: wall.wallId, leftEndVisible: w.leftEndVisible, rightEndVisible: w.rightEndVisible, elements: w.elements };
}
