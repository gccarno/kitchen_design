/**
 * Measured walls are the scale source of truth. A room outline from the
 * vision LLM (or a rough hand sketch) has the right shape but a guessed
 * size; `rescaleRoomToMeasurements` scales it so the walls the user
 * measured come out at their measured lengths.
 */

import type { Point } from './geometry';
import type { PlacedItem, Room } from './schemas';
import { wallLengthMm } from './validate';

/** Above this relative disagreement between measurements, the UI should warn. */
export const SCALE_DISAGREEMENT_WARN = 0.05;

export interface RescaleResult {
  room: Room;
  /** Overall factor: the uniform scale, or √(sx·sy) for a two-axis fit. 1 when there are no measurements. */
  scale: number;
  /** Factors applied along the room's own two axes (see `roomAxisAngle`); equal for a uniform scale. */
  scaleXY: [number, number];
  /**
   * Largest relative error between a measured length and the resulting
   * wall length (0 = every measurement matches). Non-zero only when two or
   * more measurements disagree.
   */
  residual: number;
}

/** Walls within this angle of each other count as running the same way. */
const SAME_DIRECTION_DEG = 20;

function wallIndexOf(room: Room, wallId: string): number {
  const i = room.walls.findIndex((w) => w.id === wallId);
  if (i < 0 || i >= room.polygon.length) throw new Error(`measurement references unknown wall "${wallId}"`);
  return i;
}

function wallVector(room: Room, i: number): Point {
  const [a, b] = [room.polygon[i], room.polygon[(i + 1) % room.polygon.length]];
  return [b[0] - a[0], b[1] - a[1]];
}

/**
 * True when there are measurements and every measured wall runs within 20° of
 * the same direction (one wall, or walls facing each other): the room's size
 * across them is then still a guess.
 */
export function measuredInOneDirectionOnly(room: Room): boolean {
  const measurements = room.measurements ?? [];
  if (measurements.length === 0) return false;
  const directions = measurements.map((m) => {
    const [dx, dy] = wallVector(room, wallIndexOf(room, m.wallId));
    const length = Math.hypot(dx, dy) || 1;
    return [dx / length, dy / length];
  });
  const limit = Math.sin((SAME_DIRECTION_DEG * Math.PI) / 180);
  return directions.every((d) => Math.abs(d[0] * directions[0][1] - d[1] * directions[0][0]) < limit);
}

/**
 * The angle of the room's own axes: its longest wall's direction, folded into
 * (−45°, 45°] so an upright room's axes are plain x and y. A room turned on the
 * plan is then scaled along its own walls, keeping its right angles.
 */
function roomAxisAngle(room: Room): number {
  let longest = 0;
  let angle = 0;
  room.polygon.forEach((_, i) => {
    const [dx, dy] = wallVector(room, i);
    const length = Math.hypot(dx, dy);
    if (length > longest) [longest, angle] = [length, Math.atan2(dy, dx)];
  });
  const quarter = Math.PI / 2;
  return angle - quarter * Math.round(angle / quarter);
}

const turn = ([x, y]: Point, angle: number): Point => {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return [x * c - y * s, x * s + y * c];
};

/**
 * Separate factors along the room's axes that best fit the measured walls: least squares on
 * squared lengths, L² = sx²·dx² + sy²·dy², which is linear in sx² and sy².
 * Null when the walls can't pin both axes (all diagonal, or a non-positive fit).
 */
function fitAxes(room: Room, measurements: NonNullable<Room['measurements']>, angle: number): [number, number] | null {
  let [a11, a12, a22, b1, b2] = [0, 0, 0, 0, 0];
  for (const m of measurements) {
    const [dx, dy] = turn(wallVector(room, wallIndexOf(room, m.wallId)), -angle);
    const [p, q, l2] = [dx * dx, dy * dy, m.lengthMm * m.lengthMm];
    a11 += p * p;
    a12 += p * q;
    a22 += q * q;
    b1 += p * l2;
    b2 += q * l2;
  }
  const det = a11 * a22 - a12 * a12;
  if (det <= 1e-9 * a11 * a22) return null;
  const u = (b1 * a22 - b2 * a12) / det;
  const v = (a11 * b2 - a12 * b1) / det;
  if (!(u > 0 && v > 0)) return null;
  return [Math.sqrt(u), Math.sqrt(v)];
}

/**
 * Scale `room` about its first vertex so the measured walls come out at their
 * measured lengths. Measured walls running both ways set x and y separately
 * (a rectangle's width and depth); walls running one way only (or only
 * diagonal ones) give a uniform scale, the mean of their individual factors.
 * `residual` reports how far the measurements disagree. Each opening keeps its
 * fraction along its wall; heights don't change (floor measurements say
 * nothing about vertical size). Throws if a measurement names an unknown wall
 * or a zero-length wall.
 */
export function rescaleRoomToMeasurements(room: Room): RescaleResult {
  const measurements = room.measurements ?? [];
  if (measurements.length === 0) return { room, scale: 1, scaleXY: [1, 1], residual: 0 };

  const factors = measurements.map((m) => {
    const i = wallIndexOf(room, m.wallId);
    const current = wallLengthMm(room, i);
    if (current === 0) throw new Error(`wall "${m.wallId}" has zero length and cannot be scaled`);
    return { i, measured: m.lengthMm, factor: m.lengthMm / current };
  });

  const uniform = factors.reduce((sum, f) => sum + f.factor, 0) / factors.length;
  const angle = roomAxisAngle(room);
  const [sx, sy] = (!measuredInOneDirectionOnly(room) && fitAxes(room, measurements, angle)) || [uniform, uniform];

  const [ox, oy] = room.polygon[0];
  const polygon = room.polygon.map(([x, y]): Point => {
    const [u, v] = turn([x - ox, y - oy], -angle);
    const [px, py] = turn([u * sx, v * sy], angle);
    return [ox + px, oy + py];
  });
  const scaled: Room = { ...room, polygon };
  const ratio = room.walls.map((_, i) => {
    const before = wallLengthMm(room, i);
    return before === 0 ? 1 : wallLengthMm(scaled, i) / before;
  });
  const openings = room.openings.map((o) => {
    const i = room.walls.findIndex((w) => w.id === o.wallId);
    const k = i >= 0 && i < ratio.length ? ratio[i] : Math.sqrt(sx * sy);
    return { ...o, positionMm: o.positionMm * k, widthMm: o.widthMm * k };
  });
  const residual = Math.max(...factors.map((f) => Math.abs(wallLengthMm(scaled, f.i) - f.measured) / f.measured));

  return { room: { ...scaled, openings }, scale: sx === sy ? sx : Math.sqrt(sx * sy), scaleXY: [sx, sy], residual };
}

export type ScaleTarget = { kind: 'wall'; id: string } | { kind: 'opening'; id: string };

export interface KnownLengthResult {
  room: Room;
  items: PlacedItem[];
  /** The uniform factor applied. */
  factor: number;
}

/**
 * Scale a whole design so `target` is `lengthMm` long: the outline, openings'
 * positions and widths, and where items stand (their own sizes are catalog sizes
 * and stay). Scales about the first vertex, like `rescaleRoomToMeasurements`.
 * The estimated-size flag goes, and earlier measurements (which the new scale
 * would contradict) are replaced by this one when it is a wall. Throws on a
 * length that is not positive, or a target that is not in the room.
 */
export function rescaleToKnownLength(
  project: { room: Room; items: PlacedItem[] },
  target: ScaleTarget,
  lengthMm: number
): KnownLengthResult {
  if (!Number.isFinite(lengthMm) || lengthMm <= 0) throw new Error('the real length must be a positive number');
  const { room } = project;

  let current: number;
  if (target.kind === 'wall') {
    const i = room.walls.findIndex((w) => w.id === target.id);
    if (i < 0 || i >= room.polygon.length) throw new Error(`unknown wall "${target.id}"`);
    current = wallLengthMm(room, i);
  } else {
    const opening = room.openings.find((o) => o.id === target.id);
    if (!opening) throw new Error(`unknown opening "${target.id}"`);
    current = opening.widthMm;
  }
  if (current <= 0) throw new Error('that has no length to scale from');
  const factor = lengthMm / current;

  const [ox, oy] = room.polygon[0];
  const about = (v: number, o: number) => o + (v - o) * factor;
  const { measurements: _old, sizeEstimated: _estimated, ...rest } = room;
  const next: Room = {
    ...rest,
    polygon: room.polygon.map(([x, y]): Point => [about(x, ox), about(y, oy)]),
    openings: room.openings.map((o) => ({ ...o, positionMm: o.positionMm * factor, widthMm: o.widthMm * factor })),
    ...(target.kind === 'wall' ? { measurements: [{ wallId: target.id, lengthMm, source: 'user' as const }] } : {}),
  };
  const items = project.items.map((it) => ({ ...it, position: { x: about(it.position.x, ox), y: about(it.position.y, oy) } }));
  return { room: next, items, factor };
}
