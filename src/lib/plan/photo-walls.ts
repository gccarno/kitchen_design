/**
 * Which walls each photo shows: the user taps them on a small plan, left one
 * first. Cross-checking photos (step 1.4) needs every wall seen in at least
 * two photos, so the photo panel shows the coverage. Pure.
 */
import type { Photo, Room } from './schemas';

/** A photo shows one wall, or two from a corner. */
export const MAX_WALLS_PER_PHOTO = 2;

export interface WallCoverage {
  wallId: string;
  index: number;
  /** Photos tagged with this wall. */
  photos: number;
}

/** One entry per room wall, in wall order. Tags naming walls the room no longer has are ignored. */
export function wallCoverage(room: Room, photos: readonly Photo[]): WallCoverage[] {
  return room.walls.map((w, index) => ({ wallId: w.id, index, photos: photos.filter((p) => p.walls?.includes(w.id)).length }));
}

/** Tap a wall: remove it if it's already picked; else add it, dropping the oldest past the limit. */
export function toggleWall(walls: readonly string[], wallId: string): string[] {
  if (walls.includes(wallId)) return walls.filter((w) => w !== wallId);
  return [...walls, wallId].slice(-MAX_WALLS_PER_PHOTO);
}
