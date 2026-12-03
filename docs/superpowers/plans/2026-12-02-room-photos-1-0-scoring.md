# Room from photos 1.0 — Scoring that covers placement, plus a baseline

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the extraction scoring test say, per wall, whether doors, windows, counters and appliances are on the right wall, in the right order, near the right spot — and record today's numbers for two measured walls and a written room description, before any product change.

**Architecture:** A pure "what is along each wall, left to right" reader (`wallSequences`) built on the existing `wallElevations`, and a generic sequence alignment (`alignSequences`) — both in `src/lib/plan`, because Phase 1.3/1.4 reuse them in product code. The test-only scorer (`tests/support/room-score.ts`) matches the read room's walls to the true ones and compares sequences. The eval script gains measurement and description variants and prints the new columns.

**Tech Stack:** TypeScript, Vitest (`npm test`), tsx script (`npm run eval:extract`), free OpenRouter vision model from `.env.local`.

**Spec:** `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` (section "1.0 Measure first"). Plans for 1.1–1.5 are written after this baseline is in, since it may change the targets.

## Global Constraints

- Free OpenRouter models only (`nvidia/nemotron-3.5-super-vl:free`, fallback `inclusionai/ling-3.2-flash:free`); no paid model without the user's approval.
- `LLM_TIMEOUT_MS` stays ≥ 120000.
- Never print or commit the API key; reasoning traces are never logged.
- Commit only on branch `feat/room-photos-phase1`; commit messages end with the two attribution lines (`Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01WDyY59yyzHHpkBS1nNWYR8`).
- `npm run typecheck`, `npm run lint` and `npm test` pass at every commit.
- Position tolerance for "placed right": **300 mm** (spec, Phase 1 targets).

## Review Focus

1. **The read outline starts at a different corner or runs the other way round** (models do this) — walls must still be matched to the right true wall; a rectangle's two equal-length candidates are told apart by the openings on them.
2. **The read room has a different number of sides** (the chimney breast read as a rectangle) — placement scores are reported as not comparable ("n/a"), never as a crash or as 0.
3. **A wall with only a door or window and no cabinets** — `wallElevations` drops such walls today; the sequence reader must keep them, or every door on an empty wall scores as missing.
4. **A corner cabinet** touches two walls — it appears on both in truth and in the read room, so it is scored consistently and not double-penalised.
5. **Things that are not along a wall** (island, table, chairs, wall-hung hood) — excluded from item scores on both sides, so the island in the chimney-breast kitchen is neither "missing" nor "extra".

---

### Task 1: What is along each wall, left to right

**Files:**
- Modify: `src/lib/plan/elevation.ts:102` (`wallElevations`)
- Create: `src/lib/plan/wall-sequence.ts`
- Test: `src/lib/plan/wall-sequence.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // elevation.ts — default unchanged for existing callers
  export function wallElevations(project: Project, catalog: Catalog, opts?: { keepEmpty?: boolean }): WallElevation[];

  // wall-sequence.ts
  export type ElementKind = 'door' | 'window' | 'sink' | 'dishwasher' | 'range' | 'fridge' | 'corner' | 'tall' | 'base' | 'other';
  export interface WallElement { kind: ElementKind; centreMm: number; widthMm: number; }   // centre from the wall's left end, seen from inside
  export interface WallSequence { wallIndex: number; lengthMm: number; elements: WallElement[]; }  // elements sorted by centreMm
  export function elementKindOf(tag: string | undefined): ElementKind;
  export function wallSequences(project: Project, catalog: Catalog): WallSequence[];  // one per wall, in wall order, empty walls included
  ```
- Rules: items come from `wallElevations(..., { keepEmpty: true })` pieces, **floor level only** (piece kind `base`, `appliance`, `tall`; `wall` and `counter-appliance` pieces skipped). Openings come from the same elevation's `openings` (doors and windows; `pass_through` → `other`). `elementKindOf`: tag `sink`→sink, `dishwasher`, `range`, `fridge`, `corner`, `tall`, `base`/`filler`→base, anything else→other.

- [ ] **Step 1: Write the failing tests** in `wall-sequence.test.ts`, building the U-shaped and walk-through galley kitchens via `buildExample(SHAPED_KITCHENS[i], loadCatalog())` from `tests/support/sample-photos.ts`:
  - `it('lists each wall left to right, doors and windows included')` — U-shaped: `wallSequences(...)` has 4 entries; on wall index 0 (w1) the non-opening kinds in order are `['corner', 'sink', 'dishwasher', 'corner']` and the openings are exactly one `window` with `widthMm` 800 whose `centreMm` equals the matching `wallElevations` opening's `x + w / 2`; wall index 2 (w3) has exactly one element, a `door`. (Openings and items overlap along a wall, so assert their orders separately, never one mixed order.)
  - `it('keeps a wall that has only an opening')` — galley: wall 0 (w1) has exactly one element, kind `door`.
  - `it('leaves out islands, tables, chairs and wall-hung items')` — chimney-breast kitchen: no element anywhere has a kind other than door/window/sink/dishwasher/range/fridge/corner/tall/base, and the total element count equals the openings (2) plus the floor run on w7 (6).
  - `it('maps catalog tags to kinds')` — `elementKindOf('sink')==='sink'`, `('filler')==='base'`, `('microwave')==='other'`, `(undefined)==='other'`.
  - In `elevation.test.ts`: `it('keeps walls with nothing on them when asked')` — an empty-items project gives `[]` by default and one entry per wall with `{ keepEmpty: true }`.

- [ ] **Step 2: Run and see them fail**
  Run: `npx vitest run src/lib/plan/wall-sequence.test.ts src/lib/plan/elevation.test.ts`
  Expected: FAIL — module `./wall-sequence` not found; `keepEmpty` test returns `[]`.

- [ ] **Step 3: Implement** — in `wallElevations`, replace `if (pieces.length === 0) return;` with a check that honours `opts.keepEmpty` (and skips the `top`/counter work cheaply when empty). Then `wall-sequence.ts` as specified above; centre = `x + w / 2`.

- [ ] **Step 4: Run and see them pass**
  Run: `npx vitest run src/lib/plan && npm run typecheck`
  Expected: all pass (existing elevation snapshot tests unchanged).

- [ ] **Step 5: Commit** — `feat(plan): read what is along each wall, left to right`

### Task 2: Align two sequences

**Files:**
- Create: `src/lib/plan/align.ts`
- Test: `src/lib/plan/align.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** Longest-common-subsequence alignment. Pairs in order; [i, null] = only in a, [null, j] = only in b. */
  export function alignSequences<A, B>(a: readonly A[], b: readonly B[], same: (x: A, y: B) => boolean): Array<[number | null, number | null]>;
  ```
- Used by: Task 3 (scoring) and Phase 1.4 (cross-checking photos).

- [ ] **Step 1: Write the failing tests**
  - `it('pairs equal sequences one to one')` — `alignSequences([1,2,3],[1,2,3],eq)` → `[[0,0],[1,1],[2,2]]`.
  - `it('marks missing and extra elements')` — `['sink','dw','range']` vs `['sink','range','fridge']` → `[[0,0],[1,null],[2,1],[null,2]]`.
  - `it('handles empty sides')` — `([], ['x'])` → `[[null,0]]`; `([], [])` → `[]`.
  - `it('keeps order: a swap is one match plus a miss and an extra')` — `['a','b']` vs `['b','a']` → exactly one pair with both indices set.

- [ ] **Step 2: Run** `npx vitest run src/lib/plan/align.test.ts` — Expected: FAIL, module not found.

- [ ] **Step 3: Implement** with the standard O(n·m) LCS table and a backtrack; on ties prefer advancing `a` first (deterministic output for the tests above).

- [ ] **Step 4: Run** `npx vitest run src/lib/plan/align.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** — `feat(plan): align two sequences (LCS)`

### Task 3: Score placement per wall

**Files:**
- Modify: `tests/support/room-score.ts`
- Test: `tests/unit/room-score.test.ts`

**Interfaces:**
- Consumes: `wallSequences`, `WallElement`, `ElementKind` (Task 1); `alignSequences` (Task 2).
- Produces:
  ```ts
  export const PLACED_WITHIN_MM = 300;
  export interface PlacementScore {
    want: number;           // elements in the truth
    inOrder: number;        // matched by alignment on the right wall
    placed: number;         // inOrder and centre within PLACED_WITHIN_MM
    missing: number; extra: number;
    meanErrorMm: number | null;   // over inOrder pairs; null when none
  }
  export interface LayoutScore {
    comparable: boolean;          // false when side counts differ; the scores below are then null
    openings: PlacementScore | null;   // doors + windows (+ other openings)
    items: PlacementScore | null;      // everything else
    /** Every wall has the right doors and windows, each within PLACED_WITHIN_MM. */
    openingsGood: boolean;
  }
  export function matchWalls(truth: Project, got: Project): number[] | null;  // got wall index for each truth wall; null if side counts differ
  export function scoreLayout(truth: Project, got: Project, catalog: Catalog): LayoutScore;
  ```
- `matchWalls`: try every start offset in both directions (j = (s + i) mod n and j = (s − i) mod n). Pick the mapping with the fewest walls whose door count or window count differ; break ties by the smallest sum of |length difference|; break remaining ties by the lowest offset, forward first.
- `scoreLayout`: per matched wall pair, align openings with openings and items with items separately (`same` = equal kind), then sum counts across walls. An element of the right kind on the wrong wall counts as missing on one wall and extra on the other.

- [ ] **Step 1: Write the failing tests** (build projects with `buildExample` on the sample kitchens; helpers to rotate the polygon start corner and reverse its direction must also move `walls`/`openings.wallId` consistently and recompute `positionMm` for the reversed direction — or simpler: build the "got" project from a modified copy of the `KitchenExample` with the room polygon rotated, so `compileCommands` does it):
  - `it('scores the true layout as perfect')` — U-shaped vs itself: `comparable` true, `items` = `{ want: n, inOrder: n, placed: n, missing: 0, extra: 0, meanErrorMm: 0 }`, `openingsGood` true.
  - `it('matches walls when the outline starts at another corner or runs the other way')` — galley with the polygon rotated by one corner, and reversed: `openingsGood` true, `items.placed === items.want`. (Commands name walls `w1…`; when rotating, rename the walls in the copied commands so the same physical wall is used.)
  - `it('counts a shifted item as in order but not placed')` — move the galley's w2 run by `from: 'end'` instead of `'start'`: `inOrder === want`, `placed < want`, `meanErrorMm > 300`.
  - `it('counts nothing placed when the read room has no items')` — truth vs truth with `items: []`: `items.inOrder === 0`, `items.missing === items.want`, `openings` unaffected.
  - `it('is not comparable when the sides differ')` — chimney breast vs a 4-sided room: `{ comparable: false, openings: null, items: null, openingsGood: false }`.
  - `it('fails openingsGood for a door on the wrong wall')` — U-shaped with the door command moved to w1: `openingsGood` false, `openings.missing === 1 && openings.extra === 1`.

- [ ] **Step 2: Run** `npx vitest run tests/unit/room-score.test.ts` — Expected: the new tests FAIL (`scoreLayout` not exported); the existing `scoreRoom` tests still pass.

- [ ] **Step 3: Implement** `matchWalls` and `scoreLayout` as specified; `scoreRoom` is unchanged.

- [ ] **Step 4: Run** `npx vitest run tests/unit/room-score.test.ts && npm run typecheck` — Expected: PASS.

- [ ] **Step 5: Commit** — `test(eval): score doors, windows and items per wall`

### Task 4: Eval variants and new columns

**Files:**
- Modify: `scripts/eval-extraction.ts`
- Modify: `tests/support/sample-kitchens.ts` (add `description`)

**Interfaces:**
- Consumes: `scoreLayout`, `LayoutScore` (Task 3).
- `KitchenExample` gains `description?: string` — what a user would type into the hint box, hand-written, naming shape and where the door and windows are, **no sizes**. Values:
  - U-shaped: `"Rectangular kitchen. Cabinets along three walls in a U; the door is in the middle of the fourth wall, the window is over the sink, opposite the door."`
  - Cut-off corner: `"Five-sided room: one corner is cut off at an angle and the door is in that angled wall. One long run of cabinets with a window over the sink; a round dining table in the middle."`
  - Galley: `"Long narrow galley, a door in the middle of each short end wall. Cabinets down both long walls: sink and dishwasher on one, fridge and cooker on the other. No windows."`
  - Accessible one-wall: `"Rectangular room with all the cabinets on one long wall. Wide door in the opposite long wall, near one end; a large window in the short wall to the right of the cabinets."`
  - Chimney breast: `"Rectangular room except a chimney breast sticking out of the middle of one long wall. The cabinets run along the opposite long wall with an island in front; the door is on one short wall, the window on the other."`
  (Check each against the kitchen's commands and renders while writing; correct the wording if a render disagrees.)
- CLI: `npm run eval:extract -- [words] [--measure none|one|two] [--describe] [--save <dir>] [--photos-only]`. `--measure` defaults to `one` (today's behaviour). `--no-measure` is removed (replaced by `--measure none`; update the header comment). `two` = `wallToMeasure`'s wall plus the next wall clockwise, described as `"the wall to the right of <first description>"` — the two meet at a corner. `--describe` passes the kitchen's `description` as `hint`.

- [ ] **Step 1: Implement** the variant parsing, the second measurement and the hint; after `scoreRoom`, compute `scoreLayout(truth, { ...blank, room: result.room, items: [] }, catalog)` — extraction places no items today, so this measures that honestly.
- [ ] **Step 2: Print** per row, after the existing columns: `openings <inOrder>/<want> placed <placed>` and `items <placed>/<want>`, or `layout n/a` when not comparable; and at the end, besides "N of M good", `N of M with openings right` (`openingsGood`). Print the variant at the top: `variant: measure=<x> describe=<yes|no>, model=<LLM_VISION_MODEL>`.
- [ ] **Step 3: Check without calling a model**
  Run: `npm run eval:extract -- --photos-only --save <scratchpad>/eval-photos` then `npm run typecheck && npm run lint && npm test`
  Expected: 5 kitchens' photos written; all checks pass.
- [ ] **Step 4: Commit** — `test(eval): measurement and description variants, placement columns`

### Task 5: Record the baseline

**Files:**
- Modify: `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` (Results log, Progress)

- [ ] **Step 1: Run the four variants** against the free model (each ~5 × 90 s; run in the background, one after another, never in parallel — free-model rate limits):
  `npm run eval:extract -- --measure one`, `-- --measure two`, `-- --measure one --describe`, `-- --measure two --describe`.
  Expected: each finishes with a result table. A kitchen that fails with an error is recorded as FAILED, not retried silently.
- [ ] **Step 2: Record** under **Results log**: date, model, one table per variant (kitchen, sides, area, long/short side, doors, windows, openings placed, items placed), and two or three lines on what changed between variants. Tick **Phase 1.0** in Progress. If the numbers argue for different Phase 1 targets, write the proposed change under the targets marked "proposed after baseline" — the user decides.
- [ ] **Step 3: Commit** — `docs: baseline for room-from-photos scoring`
