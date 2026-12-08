# Room from photos 1.1 — Room shell from the sketch and measured walls

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The room's size and shape come from what the user sketches and measures, not from the model's guess: measured walls running both ways fix the room's size in both directions, any room (including a photo draft) can be corrected in the sketch editor, and the photo reading becomes an optional "draft the outline" start.

**Architecture:** `rescaleRoomToMeasurements` (`src/lib/plan/scale.ts`) learns to scale the two plan axes separately when the measured walls run both ways (today it scales uniformly, so a second, perpendicular measurement can only "disagree"). The one-direction check moves from `extract.ts` into `scale.ts` so the sketch can warn too. `RoomSketch` gains a "correct the current room" start that keeps the room's walls, doors and windows. `ProjectEditor` puts the sketch first and calls the photo reading a draft.

**Tech Stack:** TypeScript, React (Next.js app — read `node_modules/next/dist/docs/` before Next-specific code; none expected here), Vitest + Testing Library, Playwright e2e (text only).

**Spec:** `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` — "1.1 Room shell from the sketch". Baseline (Results log, 2026-12-05): two perpendicular measurements already fix rectangles when the model honours them; a short or angled second wall still went badly, and nothing fixes a draft afterwards except one uniform rescale.

## Global Constraints

- Free OpenRouter models only; `LLM_TIMEOUT_MS` ≥ 120000; never print the API key; traces never logged.
- Nothing is applied without `DiffPreview`: every path here ends in `propose(...)`.
- Branch `feat/room-photos-1-1`; commits end with the two attribution lines.
- `npm run typecheck`, `npm run lint`, `npm test` green at each commit.
- The existing wording "You measured walls running in one direction only, so the room’s size the other way is the model’s estimate. Measure a wall that meets one of them at a corner to pin it down." stays for extraction (spec: "the existing warning stays").

## Review Focus

1. **Measurements that only run one way** (one wall, or two opposite walls) — must stay a uniform scale exactly as today; no axis may be stretched by a guess.
2. **Measured walls that are diagonal** (the cut-off corner's 45° wall alone, or with one other) — the two-axis fit is singular or ill-posed; fall back to uniform, never NaN/negative/zero scales.
3. **Correcting a room that has doors and windows** — they stay on the same walls, at the same fraction along them, after the fit.
4. **Correcting a room whose size was only estimated** (`sizeEstimated: true`) — saving with at least one measurement clears the flag; saving with none keeps it.
5. **Inch projects** — prefilled measured lengths show in feet/inches, not raw mm.

---

### Task 1: Scale the two axes separately when walls are measured both ways

**Files:** Modify `src/lib/plan/scale.ts`, `src/lib/plan/scale.test.ts`, `src/lib/llm/extract.ts` (use the moved check).

**Interfaces — Produces:**
```ts
export interface RescaleResult {
  room: Room;
  /** Uniform factor; for a two-axis fit, the geometric mean √(sx·sy). 1 with no measurements. */
  scale: number;
  /** Factors applied along plan x and y; equal for a uniform scale. */
  scaleXY: [number, number];
  residual: number;
}
/** True when there are measurements and every measured wall runs within 20° of the same direction. */
export function measuredInOneDirectionOnly(room: Room): boolean;
```
**Algorithm (`rescaleRoomToMeasurements`):** if `measuredInOneDirectionOnly(room)` or there's one measurement → today's uniform scale. Otherwise least squares on squared lengths: for each measured wall with vector (dx, dy) and measured L, a row `[dx², dy²] · [u, v] = L²`; solve the 2×2 normal equations for u = sx², v = sy². If the determinant is below 1e-9 of the squared row norm product (e.g. only diagonal walls) or u ≤ 0 or v ≤ 0 → uniform. Polygon scales about the first vertex by (sx, sy). Each opening's `positionMm` and `widthMm` scale by **its own wall's** new/old length ratio (uniform case: same as today). `residual` as today, using the resulting wall lengths.

- [ ] **Step 1: Failing tests** in `scale.test.ts`:
  - `it('scales each axis to two walls that meet at a corner')` — rect 3000×4000, w0 = 3300, w1 = 3600 → walls 0 and 1 come out 3300 and 3600 (±0.5), `residual` < 1e-6, `scaleXY` ≈ [1.1, 0.9].
  - `it('keeps a uniform scale when the measured walls face each other')` — w0 = 3300, w2 = 3300 → `scaleXY` [1.1, 1.1]; wall 1 = 4400.
  - `it('falls back to uniform for diagonal walls only')` — a five-sided room with only its 45° wall measured, then the same plus nothing else → uniform, finite, positive.
  - `it('keeps doors and windows at the same fraction along their walls')` — opening on w1 at 1000 of 4000, w0 = 3300 & w1 = 3600 → its `positionMm` = 900 and `widthMm` × 0.9.
  - Rewrite `averages the scale from two measurements and reports the residual` to use **opposite** walls (w0 = 3300, w2 = 2700 → scale 1.0, residual 300/2700); keep the `SCALE_DISAGREEMENT_WARN` assertion.
  - `describe('measuredInOneDirectionOnly')`: true for {w0}, {w0, w2}; false for {w0, w1}; false with no measurements.
- [ ] **Step 2:** `npx vitest run src/lib/plan/scale.test.ts` → new tests FAIL.
- [ ] **Step 3:** Implement; replace `extract.ts`'s private `measuredInOneDirectionOnly(extracted)` with the exported one on `candidate` (same 20° rule; delete the private copy). Extraction warning text unchanged.
- [ ] **Step 4:** `npx vitest run src/lib/plan/scale.test.ts src/lib/llm src/components/RoomSketch.test.tsx` → PASS, except RoomSketch's `warns when two measurements disagree about the scale`, which used perpendicular walls: change it to wall 1 = 3300 and wall 3 = 3600 (opposite walls, still 11%… recompute: sketch 3000 wide → factors 1.1 and 1.2 → mean 1.15, residual |3450−3300|/3300 ≈ 4.5% — below the warning; use 3300 and 3900 → mean 1.2, residual 300/3300 ≈ 9%; assert `/disagree.*9%/`). Ruling to ledger.
- [ ] **Step 5:** Commit `feat(plan): measured walls running both ways set the room's size both ways`.

### Task 2: Correct the current room in the sketch editor, with measuring guidance

**Files:** Modify `src/components/RoomSketch.tsx`, `src/components/RoomSketch.test.tsx`.

**Interfaces — Produces:**
```ts
interface RoomSketchProps {
  onSave: (room: Room) => void;
  units?: 'mm' | 'in';
  /** The project's room: offered as a start ("Correct the current room"), keeping its walls, doors and windows. */
  current?: Room;
  /** Open straight on the current room (used when coming from a photo draft). */
  startWithCurrent?: boolean;
}
```
- Start screen, when `current` is given: a button **"Correct the current room"** with the line "Keeps its shape, doors and windows; type the walls you measured."
- Measure stage additions: when no wall is measured, a hint "Measure at least two walls that meet at a corner."; when `measuredInOneDirectionOnly(base + measurements)`, a hint (not an alert) "You measured walls running one way only — measure one that meets them at a corner to fix the size the other way."
- Saving from the current room: keeps wall ids and openings; `measurements` = the typed ones; `sizeEstimated` dropped when at least one measurement, kept otherwise. Prefill: existing `current.measurements` shown as text with `formatLength(mm, units)` for inch projects, `String(Math.round(mm))` for mm.

- [ ] **Step 1: Failing tests** (new `describe('correcting the current room')`):
  - `it('offers the current room and keeps its doors, windows and wall ids')` — current = 3000×4000 with a door on wall 2; click "Correct the current room"; type wall 1 = 3300, wall 2 = 3600; save → wall ids equal current's, one door on the same wall id, its `positionMm` scaled by 0.9.
  - `it('clears the estimated-size flag only once a wall is measured')` — current with `sizeEstimated: true`: save with nothing typed → flag kept; type wall 1 → saved room has no `sizeEstimated`.
  - `it('prefills measurements already on the room, in feet and inches for an inch project')` — `units="in"`, current with a measurement of 3048 mm on wall 1 → that input's value is `10'`.
  - `it('opens straight on the current room when asked')` — `startWithCurrent` → the wall inputs show immediately.
  - `it('asks for two walls meeting at a corner, and says when they only run one way')` — after "Use rectangle", clear both prefilled inputs → "at least two walls that meet at a corner" shown; type wall 1 and wall 3 only → "one way only" shown; type wall 2 too → neither shown.
  - No `current` → no "Correct the current room" button (assert in the existing `has nothing to save before a shape exists` test).
- [ ] **Step 2:** `npx vitest run src/components/RoomSketch.test.tsx` → new tests FAIL.
- [ ] **Step 3:** Implement. `startFrom` gains an optional room argument (keep walls/openings); `startWithCurrent` initialises state lazily (no effect).
- [ ] **Step 4:** `npx vitest run src/components/RoomSketch.test.tsx` → PASS.
- [ ] **Step 5:** Commit `feat(sketch): correct the current room by typing measured walls`.

### Task 3: Sketch first; the photo reading becomes a draft

**Files:** Modify `src/components/ProjectEditor.tsx`, `src/components/ProjectEditor.test.tsx`; check `tests/e2e/*.spec.ts` still select by the same text.

- `ROOM_SOURCES` = `[['sketch', 'Sketch it'], ['photos', 'Draft from photos']]`; default `'sketch'` when nothing is remembered.
- Room step intro: "Sketch the room and type the walls you measured — that sets its size. Or let the AI draft the outline from photos, then correct it here."
- Photos section heading "Room from photos" → "Draft the outline from photos"; below `ExtractPanel`, a button **"Correct this room’s walls"** (shown when the project room has been changed from the new-project default, i.e. `project.revision > 0`) that switches to the sketch and remounts `RoomSketch` with `startWithCurrent` (a `key` counter).
- `RoomSketch` receives `current={project.room}`.

- [ ] **Step 1: Failing tests:** update `offers the room from photos or a sketch…` to expect `Sketch it` checked by default and the `Draft from photos` radio; add `it('sends a photo draft to the sketch for correction')` — project at revision 2 with a door, choose "Draft from photos", click "Correct this room’s walls" → `Sketch it` checked and the wall inputs visible.
- [ ] **Step 2:** `npx vitest run src/components/ProjectEditor.test.tsx` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run src/components` → PASS; `grep -rn "From photos" tests src` returns nothing stale.
- [ ] **Step 5:** Commit `feat(room): sketch first; photos draft an outline to correct`.

### Task 4: Measure the effect, record it

- [ ] **Step 1:** Full `npm run typecheck && npm run lint && npm test` (redirect to a log; read the tail).
- [ ] **Step 2:** With the live models passed on the command line, run `npm run eval:extract -- --measure two --describe` (the variant missing from the baseline; it now also exercises the two-axis fit). One run, in the background.
- [ ] **Step 3:** Add the table to the spec's Results log, tick **Phase 1.1** in Progress, commit `docs: 1.1 results`.
