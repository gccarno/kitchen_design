import { describe, it, expect } from 'vitest';
import { measuredInOneDirectionOnly, rescaleRoomToMeasurements, rescaleToKnownLength, SCALE_DISAGREEMENT_WARN } from './scale';
import { wallLengthMm } from './validate';
import type { PlacedItem, Room } from './schemas';

function rectRoom(w: number, d: number, extra: Partial<Room> = {}): Room {
  return {
    polygon: [
      [0, 0],
      [w, 0],
      [w, d],
      [0, d],
    ],
    walls: [0, 1, 2, 3].map((i) => ({ id: `w${i}`, thicknessMm: 100 })),
    openings: [],
    ...extra,
  };
}

describe('rescaleRoomToMeasurements', () => {
  it('returns the room unchanged when there are no measurements', () => {
    const room = rectRoom(3000, 4000);
    const r = rescaleRoomToMeasurements(room);
    expect(r.scale).toBe(1);
    expect(r.residual).toBe(0);
    expect(r.room).toEqual(room);
  });

  it('scales uniformly so a single measured wall matches exactly', () => {
    // LLM guessed 3000 × 4000; the user measured the first wall at 3600.
    const room = rectRoom(3000, 4000, { measurements: [{ wallId: 'w0', lengthMm: 3600, source: 'user' }] });
    const r = rescaleRoomToMeasurements(room);
    expect(r.scale).toBeCloseTo(1.2);
    expect(wallLengthMm(r.room, 0)).toBeCloseTo(3600);
    expect(wallLengthMm(r.room, 1)).toBeCloseTo(4800);
    expect(r.residual).toBeCloseTo(0);
  });

  it('keeps the first vertex fixed', () => {
    const room: Room = {
      ...rectRoom(1000, 1000),
      polygon: [
        [500, 500],
        [1500, 500],
        [1500, 1500],
        [500, 1500],
      ],
      measurements: [{ wallId: 'w0', lengthMm: 2000, source: 'user' }],
    };
    const r = rescaleRoomToMeasurements(room);
    expect(r.room.polygon[0]).toEqual([500, 500]);
    expect(r.room.polygon[2][0]).toBeCloseTo(2500);
  });

  it('averages the scale from two measurements and reports the residual', () => {
    // Opposite walls: wall 0 says ×1.1, wall 2 says ×0.9 → average 1.0. Wall 2 then comes out
    // at 3000 vs a measured 2700: residual = 300 / 2700 ≈ 0.111.
    const room = rectRoom(3000, 4000, {
      measurements: [
        { wallId: 'w0', lengthMm: 3300, source: 'user' },
        { wallId: 'w2', lengthMm: 2700, source: 'user' },
      ],
    });
    const r = rescaleRoomToMeasurements(room);
    expect(r.scale).toBeCloseTo(1.0);
    expect(r.residual).toBeCloseTo(300 / 2700);
    expect(r.residual).toBeGreaterThan(SCALE_DISAGREEMENT_WARN);
  });

  it('scales each axis to two walls that meet at a corner', () => {
    const room = rectRoom(3000, 4000, {
      measurements: [
        { wallId: 'w0', lengthMm: 3300, source: 'user' },
        { wallId: 'w1', lengthMm: 3600, source: 'user' },
      ],
    });
    const r = rescaleRoomToMeasurements(room);
    expect(wallLengthMm(r.room, 0)).toBeCloseTo(3300, 0);
    expect(wallLengthMm(r.room, 1)).toBeCloseTo(3600, 0);
    expect(r.residual).toBeLessThan(1e-6);
    expect(r.scaleXY[0]).toBeCloseTo(1.1);
    expect(r.scaleXY[1]).toBeCloseTo(0.9);
    expect(r.scale).toBeCloseTo(Math.sqrt(1.1 * 0.9));
  });

  it('scales a turned room along its own walls, keeping its right angles', () => {
    // A 3000 × 4000 rectangle turned 30°.
    const [c, n] = [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)];
    const turn = ([x, y]: [number, number]): [number, number] => [x * c - y * n, x * n + y * c];
    const room = rectRoom(3000, 4000, {
      measurements: [
        { wallId: 'w0', lengthMm: 3300, source: 'user' },
        { wallId: 'w1', lengthMm: 3600, source: 'user' },
      ],
    });
    const r = rescaleRoomToMeasurements({ ...room, polygon: room.polygon.map(turn) });
    expect(wallLengthMm(r.room, 0)).toBeCloseTo(3300, 0);
    expect(wallLengthMm(r.room, 1)).toBeCloseTo(3600, 0);
    expect(wallLengthMm(r.room, 2)).toBeCloseTo(3300, 0);
    const [a, b, d] = [r.room.polygon[0], r.room.polygon[1], r.room.polygon[2]];
    const dot = (b[0] - a[0]) * (d[0] - b[0]) + (b[1] - a[1]) * (d[1] - b[1]);
    expect(Math.abs(dot)).toBeLessThan(1);
  });

  it('keeps a uniform scale when the measured walls face each other', () => {
    const r = rescaleRoomToMeasurements(
      rectRoom(3000, 4000, {
        measurements: [
          { wallId: 'w0', lengthMm: 3300, source: 'user' },
          { wallId: 'w2', lengthMm: 3300, source: 'user' },
        ],
      })
    );
    expect(r.scaleXY[0]).toBeCloseTo(1.1);
    expect(r.scaleXY[1]).toBeCloseTo(1.1);
    expect(wallLengthMm(r.room, 1)).toBeCloseTo(4400);
  });

  it('falls back to uniform for diagonal walls only', () => {
    // Five sides; wall 2 runs at 45° from (4000, 2000) to (3000, 3000).
    const five: Room = {
      polygon: [
        [0, 0],
        [4000, 0],
        [4000, 2000],
        [3000, 3000],
        [0, 3000],
      ],
      walls: [0, 1, 2, 3, 4].map((i) => ({ id: `w${i}`, thicknessMm: 100 })),
      openings: [],
      measurements: [{ wallId: 'w2', lengthMm: Math.SQRT2 * 1100, source: 'user' }],
    };
    const r = rescaleRoomToMeasurements(five);
    expect(r.scaleXY[0]).toBeCloseTo(1.1);
    expect(r.scaleXY[1]).toBeCloseTo(1.1);
    for (const [x, y] of r.room.polygon) expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
  });

  it('keeps doors and windows at the same fraction along their walls', () => {
    const room = rectRoom(3000, 4000, {
      openings: [{ id: 'd', wallId: 'w1', kind: 'door', positionMm: 1000, widthMm: 800, heightMm: 2000 }],
      measurements: [
        { wallId: 'w0', lengthMm: 3300, source: 'user' },
        { wallId: 'w1', lengthMm: 3600, source: 'user' },
      ],
    });
    const [door] = rescaleRoomToMeasurements(room).room.openings;
    expect(door.positionMm).toBeCloseTo(900);
    expect(door.widthMm).toBeCloseTo(720);
    expect(door.heightMm).toBe(2000);
  });

  it('reports a small residual when two measurements agree', () => {
    const room = rectRoom(3000, 4000, {
      measurements: [
        { wallId: 'w0', lengthMm: 3600, source: 'user' },
        { wallId: 'w1', lengthMm: 4810, source: 'user' },
      ],
    });
    const r = rescaleRoomToMeasurements(room);
    expect(r.residual).toBeLessThan(SCALE_DISAGREEMENT_WARN);
  });

  it('scales opening positions and widths along with the walls, but not heights', () => {
    const room = rectRoom(3000, 4000, {
      openings: [{ id: 'o', wallId: 'w0', kind: 'door', positionMm: 1000, widthMm: 800, heightMm: 2000 }],
      measurements: [{ wallId: 'w0', lengthMm: 1500, source: 'user' }],
    });
    const r = rescaleRoomToMeasurements(room);
    expect(r.room.openings[0]).toMatchObject({ positionMm: 500, widthMm: 400, heightMm: 2000 });
  });

  it('throws for a measurement on an unknown wall', () => {
    const room = rectRoom(3000, 4000, { measurements: [{ wallId: 'nope', lengthMm: 1, source: 'user' }] });
    expect(() => rescaleRoomToMeasurements(room)).toThrow(/unknown wall/);
  });

  it('does not mutate its input', () => {
    const room = rectRoom(3000, 4000, { measurements: [{ wallId: 'w0', lengthMm: 6000, source: 'user' }] });
    const copy = structuredClone(room);
    rescaleRoomToMeasurements(room);
    expect(room).toEqual(copy);
  });
});

describe('rescaleToKnownLength', () => {
  const door = { id: 'o1', wallId: 'w0', kind: 'door' as const, positionMm: 500, widthMm: 900, heightMm: 2100 };
  const fridge: PlacedItem = { id: 'i1', catalogId: 'fridge-600', sizeMm: { w: 600, d: 650, h: 1850 }, position: { x: 300, y: 400 }, rotationDeg: 0 };
  const estimated = () => rectRoom(3000, 4000, { openings: [door], sizeEstimated: true });

  it('scales the room so a wall has its real length, and clears the estimated flag', () => {
    const r = rescaleToKnownLength({ room: estimated(), items: [] }, { kind: 'wall', id: 'w0' }, 3600);
    expect(r.factor).toBeCloseTo(1.2);
    expect(wallLengthMm(r.room, 0)).toBeCloseTo(3600);
    expect(wallLengthMm(r.room, 1)).toBeCloseTo(4800);
    expect(r.room.sizeEstimated).toBeUndefined();
    expect(r.room.measurements).toEqual([{ wallId: 'w0', lengthMm: 3600, source: 'user' }]);
  });

  it('scales to a door or window width, and records no wall measurement', () => {
    const r = rescaleToKnownLength({ room: estimated(), items: [] }, { kind: 'opening', id: 'o1' }, 810);
    expect(r.factor).toBeCloseTo(0.9);
    expect(r.room.openings[0].widthMm).toBeCloseTo(810);
    expect(r.room.openings[0].positionMm).toBeCloseTo(450);
    expect(r.room.openings[0].heightMm).toBe(2100); // heights are not on the floor plan's scale
    expect(wallLengthMm(r.room, 0)).toBeCloseTo(2700);
    expect(r.room.measurements).toBeUndefined();
    expect(r.room.sizeEstimated).toBeUndefined();
  });

  it('moves items with the room about the same corner, but keeps their sizes', () => {
    const r = rescaleToKnownLength({ room: estimated(), items: [fridge] }, { kind: 'wall', id: 'w0' }, 3600);
    expect(r.items[0].position.x).toBeCloseTo(360);
    expect(r.items[0].position.y).toBeCloseTo(480);
    expect(r.items[0].sizeMm).toEqual(fridge.sizeMm);
  });

  it('keeps the first vertex fixed and walls thickness unchanged', () => {
    const r = rescaleToKnownLength({ room: { ...estimated(), polygon: [[100, 200], [3100, 200], [3100, 4200], [100, 4200]] }, items: [] }, { kind: 'wall', id: 'w0' }, 6000);
    expect(r.room.polygon[0]).toEqual([100, 200]);
    expect(r.room.walls.every((w) => w.thicknessMm === 100)).toBe(true);
  });

  it('drops earlier measurements, which the new scale would contradict', () => {
    const room = rectRoom(3000, 4000, { measurements: [{ wallId: 'w1', lengthMm: 4000, source: 'user' }] });
    const r = rescaleToKnownLength({ room, items: [] }, { kind: 'wall', id: 'w0' }, 3300);
    expect(r.room.measurements).toEqual([{ wallId: 'w0', lengthMm: 3300, source: 'user' }]);
  });

  it('does not mutate its input', () => {
    const room = estimated();
    const before = JSON.stringify(room);
    rescaleToKnownLength({ room, items: [fridge] }, { kind: 'wall', id: 'w0' }, 3600);
    expect(JSON.stringify(room)).toBe(before);
  });

  it.each([0, -5, NaN, Infinity])('rejects a length of %s', (len) => {
    expect(() => rescaleToKnownLength({ room: estimated(), items: [] }, { kind: 'wall', id: 'w0' }, len)).toThrow(/positive/);
  });

  it('rejects a wall or opening that is not in the room', () => {
    expect(() => rescaleToKnownLength({ room: estimated(), items: [] }, { kind: 'wall', id: 'zzz' }, 3000)).toThrow(/unknown wall/);
    expect(() => rescaleToKnownLength({ room: estimated(), items: [] }, { kind: 'opening', id: 'zzz' }, 900)).toThrow(/unknown opening/);
  });
});

describe('measuredInOneDirectionOnly', () => {
  const measured = (...ids: string[]) => rectRoom(3000, 4000, { measurements: ids.map((wallId) => ({ wallId, lengthMm: 1000, source: 'user' as const })) });
  it('is true when every measured wall runs the same way', () => {
    expect(measuredInOneDirectionOnly(measured('w0'))).toBe(true);
    expect(measuredInOneDirectionOnly(measured('w0', 'w2'))).toBe(true);
  });
  it('is false for walls meeting at a corner, or nothing measured', () => {
    expect(measuredInOneDirectionOnly(measured('w0', 'w1'))).toBe(false);
    expect(measuredInOneDirectionOnly(measured())).toBe(false);
  });
});
