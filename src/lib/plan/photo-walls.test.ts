import { describe, it, expect } from 'vitest';
import { toggleWall, wallCoverage } from './photo-walls';
import type { Photo, Room } from './schemas';

const room: Room = {
  polygon: [
    [0, 0],
    [3000, 0],
    [3000, 4000],
    [0, 4000],
  ],
  walls: ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 })),
  openings: [],
};
const photo = (id: string, walls?: string[]): Photo => ({ id, path: `photos/${id}.jpg`, width: 40, height: 30, ...(walls ? { walls } : {}) });

describe('wallCoverage', () => {
  it('counts the photos showing each wall, in wall order, ignoring unknown ids and untagged photos', () => {
    expect(wallCoverage(room, [photo('1', ['a']), photo('2', ['a', 'b']), photo('3', ['gone']), photo('4')])).toEqual([
      { wallId: 'a', index: 0, photos: 2 },
      { wallId: 'b', index: 1, photos: 1 },
      { wallId: 'c', index: 2, photos: 0 },
      { wallId: 'd', index: 3, photos: 0 },
    ]);
  });
});

describe('toggleWall', () => {
  it('adds, removes, and keeps at most two, the newest winning', () => {
    expect(toggleWall([], 'a')).toEqual(['a']);
    expect(toggleWall(['a'], 'a')).toEqual([]);
    expect(toggleWall(['a', 'b'], 'c')).toEqual(['b', 'c']);
    expect(toggleWall(['a', 'b'], 'a')).toEqual(['b']);
  });
});
