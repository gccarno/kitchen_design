import { z } from 'zod';
import { distance, polygonSelfIntersects, signedPolygonArea, type Point } from '../plan/geometry';
import type { CheckResult } from '../result';
import { OpeningKindSchema } from '../plan/schemas';
import { CommandSchema } from '../plan/commands';
export { OpeningKindSchema, type OpeningKind } from '../plan/schemas';

/** walls[i] is the polygon edge polygonMm[i] → polygonMm[(i + 1) % n]. */
const ExtractedWallSchema = z.object({
  thicknessMm: z.number().positive(),
});

/** One opening on a wall. `wallIdx` is the index into the walls array (= edge index). */
const ExtractedOpeningSchema = z.object({
  wallIdx: z.number().int().nonnegative(),
  kind: OpeningKindSchema,
  positionMm: z.number().min(0),
  widthMm: z.number().positive(),
  heightMm: z.number().positive(),
});

/**
 * The shape we expect the vision LLM to return when extracting a room
 * from photos. Units are always millimetres — we convert at the call site
 * if the project uses inches.
 */
export const ExtractedRoomSchema = z.object({
  /** How confident the model is in the extraction (0..1). UI surfaces this. */
  confidence: z.number().min(0).max(1),
  /**
   * Room outline in mm, plan coordinates. Vertex order is significant
   * (counter-clockwise is conventional but we don't enforce it here).
   * At least 3 vertices.
   */
  polygonMm: z.array(z.tuple([z.number(), z.number()])).min(3),
  walls: z.array(ExtractedWallSchema),
  openings: z.array(ExtractedOpeningSchema),
  /**
   * For each user measurement (in order), the index of the wall it measures.
   * Lets the server rescale the outline so measured walls come out exact.
   */
  measuredWalls: z.array(z.number().int().nonnegative()).default([]),
  /** Free-form notes for the user. */
  notes: z.string(),
});
export type ExtractedRoom = z.infer<typeof ExtractedRoomSchema>;

/**
 * Cross-field validation for an ExtractedRoom. Use AFTER `ExtractedRoomSchema.parse`
 * to confirm the room is geometrically plausible: one wall per edge, openings
 * on real walls and within their length, polygon simple with non-zero area.
 */
export function refineExtractedRoom(
  room: ExtractedRoom,
  opts: { measurementCount?: number } = {}
): CheckResult<ExtractedRoom> {
  const issues: string[] = [];
  const poly = room.polygonMm as Point[];
  const n = poly.length;

  const expected = opts.measurementCount ?? 0;
  if (room.measuredWalls.length !== expected) {
    issues.push(
      `measuredWalls has ${room.measuredWalls.length} entries but there are ${expected} measurements; give exactly one wall index per measurement`
    );
  }
  room.measuredWalls.forEach((w, i) => {
    if (w >= n) issues.push(`measuredWalls[${i}] is ${w}, but walls are numbered 0..${n - 1}`);
  });

  if (room.walls.length !== n) {
    issues.push(`got ${room.walls.length} walls but polygonMm has ${n} edges; return exactly one wall per edge`);
  }

  room.openings.forEach((o, i) => {
    if (o.wallIdx >= n) {
      issues.push(`openings[${i}] references out-of-range wall index ${o.wallIdx} (polygon has ${n} edges)`);
      return;
    }
    const len = distance(poly[o.wallIdx], poly[(o.wallIdx + 1) % n]);
    if (o.positionMm + o.widthMm > len + 1) {
      issues.push(
        `openings[${i}] runs past the end of wall ${o.wallIdx} (${o.positionMm} + ${o.widthMm} > ${Math.round(len)} mm)`
      );
    }
  });

  if (polygonSelfIntersects(poly)) {
    issues.push('polygonMm is self-intersecting');
  }
  if (Math.abs(signedPolygonArea(poly)) < 1) {
    issues.push('polygonMm has zero area (vertices are collinear)');
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: room };
}

/**
 * The model's answer to a chat request: commands to apply (possibly none),
 * a one-line summary of the change, and a reply to show in the chat.
 */
export const RefinementSchema = z.object({
  commands: z.array(CommandSchema).default([]),
  summary: z.string().default(''),
  reply: z.string().default(''),
});
export type Refinement = z.infer<typeof RefinementSchema>;

// --- Reading one photo: what is along each wall it shows (room-from-photos step 1.3) ---

/**
 * What a photo reading may name. Plain base cabinets between appliances are one
 * `cabinets` stretch (corner units included): counting cabinet boxes from a photo
 * is guesswork, and 1.4 fills a stretch with standard widths.
 */
export const READ_KINDS = ['door', 'window', 'sink', 'dishwasher', 'range', 'fridge', 'tall', 'cabinets'] as const;
export type ReadKind = (typeof READ_KINDS)[number];

const ReadElementSchema = z.object({
  kind: z.enum(READ_KINDS),
  widthMm: z.number().positive(),
  /** Left edge, mm from the wall's left end as seen in the photo; null when that corner isn't in view. */
  fromLeftMm: z.number().nullable(),
  confidence: z.number().min(0).max(1),
});

export const PhotoReadingSchema = z.object({
  confidence: z.number().min(0).max(1),
  walls: z.array(
    z.object({
      /** The wall number as given in the prompt. */
      wall: z.number().int().positive(),
      leftEndVisible: z.boolean(),
      rightEndVisible: z.boolean(),
      elements: z.array(ReadElementSchema),
    })
  ),
  notes: z.string(),
});
export type PhotoReadingAnswer = z.infer<typeof PhotoReadingSchema>;

/** Above this share of the wall's length, a single element can't be right. */
const WIDTH_SLACK = 1.1;

/**
 * Checks a photo reading against the walls offered. With tags, every offered
 * wall must be answered exactly once; without, the model picks one or two.
 * Each issue is worded for the model, so it can correct itself. On success,
 * elements are sorted by position when every position on that wall is known.
 */
export function checkPhotoReading(
  answer: PhotoReadingAnswer,
  offered: ReadonlyArray<{ number: number; lengthMm: number }>,
  tagged: boolean
): CheckResult<PhotoReadingAnswer> {
  const issues: string[] = [];
  const lengths = new Map(offered.map((w) => [w.number, w.lengthMm]));
  const seen = new Map<number, number>();
  for (const w of answer.walls) seen.set(w.wall, (seen.get(w.wall) ?? 0) + 1);
  for (const [n, count] of seen) {
    if (!lengths.has(n)) issues.push(`wall ${n} was not one of the walls given (${offered.map((w) => w.number).join(', ')})`);
    if (count > 1) issues.push(`wall ${n} is listed more than once; give each wall once`);
  }
  if (tagged) {
    for (const w of offered) if (!seen.has(w.number)) issues.push(`wall ${w.number} is missing; the photo shows it, so list it (with an empty elements list if nothing is against it)`);
  } else if (seen.size < 1 || seen.size > 2) {
    issues.push(`say which one or two walls the photo shows; you listed ${seen.size}`);
  }
  for (const w of answer.walls) {
    const length = lengths.get(w.wall);
    if (length === undefined) continue;
    w.elements.forEach((e, i) => {
      if (e.widthMm > length * WIDTH_SLACK) issues.push(`wall ${w.wall} element ${i + 1} (${e.kind}) is ${Math.round(e.widthMm)} mm, wider than the ${Math.round(length)} mm wall`);
      if (e.fromLeftMm !== null && (e.fromLeftMm < 0 || e.fromLeftMm > length)) {
        issues.push(`wall ${w.wall} element ${i + 1} (${e.kind}) has fromLeftMm ${Math.round(e.fromLeftMm)}, outside 0..${Math.round(length)}; use null if the left corner isn't in view`);
      }
    });
  }
  if (issues.length > 0) return { ok: false, issues };
  const walls = answer.walls.map((w) =>
    w.elements.every((e) => e.fromLeftMm !== null) ? { ...w, elements: [...w.elements].sort((a, b) => a.fromLeftMm! - b.fromLeftMm!) } : w
  );
  return { ok: true, value: { ...answer, walls } };
}
