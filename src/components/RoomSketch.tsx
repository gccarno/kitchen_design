'use client';

import React, { useMemo, useState } from 'react';
import { newId } from '@/lib/id';
import PlanThumbnail from './PlanThumbnail';
import { polygonSelfIntersects, signedPolygonArea, snapToGrid, type Point } from '@/lib/plan/geometry';
import { parseLength } from '@/lib/plan/length';
import { formatLength } from '@/lib/plan/viewport';
import LengthInput from './LengthInput';
import { measuredInOneDirectionOnly, rescaleRoomToMeasurements, SCALE_DISAGREEMENT_WARN } from '@/lib/plan/scale';
import type { Measurement, Room } from '@/lib/plan/schemas';
import { wallLengthMm } from '@/lib/plan/validate';

interface RoomSketchProps {
  /** Called with the finished room (rescaled to the measurements) on "Save room". */
  onSave: (room: Room) => void;
  /** The project's units: what a bare length means, and how lengths are shown. */
  units?: 'mm' | 'in';
  /** The project's room: offered as a start ("Correct the current room"), keeping its walls, doors and windows. */
  current?: Room;
  /** Open straight on the current room (used when coming from a photo draft). */
  startWithCurrent?: boolean;
}

/** The draw canvas covers a 10 m square — enough for any kitchen. */
const CANVAS_MM = 10_000;
const GRID_MM = 100;
const GRID_LINE_MM = 500;
const WALL_THICKNESS_MM = 100;

type Mode = { kind: 'rectangle' } | { kind: 'draw'; points: Point[] };

/**
 * Build a room without any LLM: start from a W × D rectangle or tap corners
 * on a grid, then type the measured length of one or two walls. The shape
 * you sketched (`base`) is kept separately from the measurements, and the
 * saved room is always `rescale(base + measurements)` — so adding a second
 * measurement never compounds an earlier rescale. The current room (say, a
 * draft read from photos) can be the shape too, keeping its doors and windows.
 */
export default function RoomSketch({ onSave, units = 'mm', current, startWithCurrent = false }: RoomSketchProps) {
  const [mode, setMode] = useState<Mode>({ kind: 'rectangle' });
  // A bare number is in the project's units, so an inch project needs its own defaults (3000 would be 250 ft).
  const [width, setWidth] = useState(units === 'in' ? `10'` : '3000');
  const [depth, setDepth] = useState(units === 'in' ? `13'` : '4000');
  const [base, setBase] = useState<Room | null>(() => (startWithCurrent && current ? shapeOf(current) : null));
  // Typed measured lengths by wall id; only lengths that parse count.
  const [measured, setMeasured] = useState<Record<string, string>>(() => (startWithCurrent && current ? typedMeasurements(current, units) : {}));

  const widthMm = parseLength(width, units);
  const depthMm = parseLength(depth, units);

  function startFrom(polygon: Point[], initialMeasured: Record<number, string> = {}) {
    const walls = polygon.map(() => ({ id: newId(), thicknessMm: WALL_THICKNESS_MM }));
    setBase({ polygon, walls, openings: [] });
    setMeasured(
      Object.fromEntries(Object.entries(initialMeasured).map(([i, mm]) => [walls[Number(i)].id, mm]))
    );
  }

  function startFromCurrent(room: Room) {
    setBase(shapeOf(room));
    setMeasured(typedMeasurements(room, units));
  }

  function startOver() {
    setBase(null);
    setMeasured({});
    setMode({ kind: 'rectangle' });
  }

  const result = useMemo(() => {
    if (!base) return null;
    const measurements: Measurement[] = base.walls.flatMap((w) => {
      const mm = parseLength(measured[w.id] ?? '', units);
      return mm === null ? [] : [{ wallId: w.id, lengthMm: mm, source: 'user' as const }];
    });
    if (measurements.length === 0) return { ...rescaleRoomToMeasurements(base), oneWayOnly: false, measuredAny: false };
    // A measured wall means the size is no longer only an estimate.
    const { sizeEstimated: _estimated, ...measuredBase } = { ...base, measurements };
    const withMeasurements: Room = measuredBase;
    return { ...rescaleRoomToMeasurements(withMeasurements), oneWayOnly: measuredInOneDirectionOnly(withMeasurements), measuredAny: true };
  }, [base, measured, units]);

  if (base && result) {
    const room = result.room;
    return (
      <section className="flex flex-col gap-3">
        <PlanThumbnail room={room} label="Room outline preview" className="max-h-72 w-full max-w-md border bg-white" />
        <ol className="flex flex-col gap-2 text-sm">
          {room.walls.map((w, i) => (
            <li key={w.id} className="flex flex-wrap items-center gap-2">
              <span className="w-32">
                Wall {i + 1} · {units === 'in' ? formatLength(wallLengthMm(room, i), 'in') : `${Math.round(wallLengthMm(room, i)).toLocaleString()} mm`}
              </span>
              <label className="flex items-center gap-1">
                <span className="sr-only">Wall {i + 1} measured length ({units === 'in' ? 'ft/in' : 'mm'})</span>
                <LengthInput
                  className="w-28 rounded border px-2 py-1"
                  units={units}
                  placeholder={units === 'in' ? 'measured' : 'measured mm'}
                  value={measured[w.id] ?? ''}
                  onChange={(text) => setMeasured((m) => ({ ...m, [w.id]: text }))}
                />
              </label>
            </li>
          ))}
        </ol>
        {!result.measuredAny && <p className="text-sm text-gray-600">Measure at least two walls that meet at a corner.</p>}
        {result.oneWayOnly && (
          <p className="text-sm text-gray-600">
            You measured walls running one way only — measure one that meets them at a corner to fix the size the other way.
          </p>
        )}
        {result.residual > SCALE_DISAGREEMENT_WARN && (
          <p role="alert" className="text-sm text-amber-700">
            Your measurements disagree by {Math.round(result.residual * 100)}% — the sketched shape doesn&apos;t
            match them. Check the numbers, or start over and redraw.
          </p>
        )}
        <div className="flex gap-2">
          <button type="button" className="rounded bg-black px-4 py-2 text-white" onClick={() => onSave(room)}>
            Save room
          </button>
          <button type="button" className="rounded border px-4 py-2" onClick={startOver}>
            Start over
          </button>
        </div>
      </section>
    );
  }

  if (mode.kind === 'draw') {
    const { points } = mode;
    const problem = closeProblem(points);
    const setPoints = (next: Point[]) => setMode({ kind: 'draw', points: next });
    return (
      <section className="flex flex-col gap-3">
        <p className="text-sm text-gray-600">
          Tap each corner of the room in order. {points.length} corner{points.length === 1 ? '' : 's'}.
        </p>
        <svg
          data-testid="sketch-canvas"
          viewBox={`0 0 ${CANVAS_MM} ${CANVAS_MM}`}
          className="aspect-square w-full max-w-md touch-manipulation border bg-white"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            if (rect.width === 0) return;
            const p = snapToGrid(
              [((e.clientX - rect.left) / rect.width) * CANVAS_MM, ((e.clientY - rect.top) / rect.height) * CANVAS_MM],
              GRID_MM
            );
            const last = points[points.length - 1];
            if (!last || last[0] !== p[0] || last[1] !== p[1]) setPoints([...points, p]);
          }}
        >
          <Grid />
          {points.length > 1 && (
            <polyline points={points.map((p) => p.join(',')).join(' ')} fill="none" stroke="black" strokeWidth={60} />
          )}
          {points.map((p, i) => (
            <circle key={i} cx={p[0]} cy={p[1]} r={90} fill={i === 0 ? 'red' : 'black'} />
          ))}
        </svg>
        {points.length >= 3 && problem && <p className="text-sm text-amber-700">{problem}</p>}
        <div className="flex gap-2">
          <button
            type="button"
            className="rounded bg-black px-4 py-2 text-white disabled:opacity-40"
            disabled={problem !== null}
            onClick={() => startFrom(points)}
          >
            Close shape
          </button>
          <button
            type="button"
            className="rounded border px-4 py-2 disabled:opacity-40"
            disabled={points.length === 0}
            onClick={() => setPoints(points.slice(0, -1))}
          >
            Undo corner
          </button>
          <button type="button" className="rounded border px-4 py-2" onClick={startOver}>
            Start over
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col gap-1">
          <span>Width ({units === 'in' ? 'ft/in' : 'mm'})</span>
          <LengthInput className="w-28 rounded border px-2 py-1" units={units} value={width} onChange={setWidth} />
        </label>
        <label className="flex flex-col gap-1">
          <span>Depth ({units === 'in' ? 'ft/in' : 'mm'})</span>
          <LengthInput className="w-28 rounded border px-2 py-1" units={units} value={depth} onChange={setDepth} />
        </label>
        <button
          type="button"
          className="rounded bg-black px-4 py-2 text-white disabled:opacity-40"
          disabled={widthMm === null || depthMm === null}
          onClick={() => {
            if (widthMm === null || depthMm === null) return;
            startFrom(
              [
                [0, 0],
                [widthMm, 0],
                [widthMm, depthMm],
                [0, depthMm],
              ],
              { 0: width, 1: depth }
            );
          }}
        >
          Use rectangle
        </button>
      </div>
      {current && (
        <p className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
          <button type="button" className="rounded border px-3 py-1" onClick={() => startFromCurrent(current)}>
            Correct the current room
          </button>
          Keeps its shape, doors and windows; type the walls you measured.
        </p>
      )}
      <p className="text-sm text-gray-600">
        Not a rectangle?{' '}
        <button type="button" className="underline" onClick={() => setMode({ kind: 'draw', points: [] })}>
          Draw corners
        </button>
      </p>
    </section>
  );
}

/** A room's shape to measure against: everything but its earlier measurements (which become the typed values). */
function shapeOf(room: Room): Room {
  const { measurements: _measurements, ...shape } = room;
  return shape;
}

/** A room's measurements as the text the inputs show, by wall id. */
function typedMeasurements(room: Room, units: 'mm' | 'in'): Record<string, string> {
  return Object.fromEntries(
    (room.measurements ?? []).map((m) => [m.wallId, units === 'in' ? formatLength(m.lengthMm, 'in') : String(Math.round(m.lengthMm))])
  );
}

/** Why the drawn corners can't be closed into a room yet, or null if they can. */
function closeProblem(points: Point[]): string | null {
  if (points.length < 3) return 'Add at least three corners.';
  if (polygonSelfIntersects(points)) return 'The walls cross each other — undo a corner and try again.';
  if (Math.abs(signedPolygonArea(points)) < 1) return 'The corners are all in a line.';
  return null;
}

function Grid() {
  const lines = [];
  for (let v = GRID_LINE_MM; v < CANVAS_MM; v += GRID_LINE_MM) {
    lines.push(<line key={`v${v}`} x1={v} y1={0} x2={v} y2={CANVAS_MM} stroke="#e5e7eb" strokeWidth={10} />);
    lines.push(<line key={`h${v}`} x1={0} y1={v} x2={CANVAS_MM} y2={v} stroke="#e5e7eb" strokeWidth={10} />);
  }
  return <g>{lines}</g>;
}
