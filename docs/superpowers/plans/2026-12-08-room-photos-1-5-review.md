# Room from photos 1.5 — Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the photos are read into a proposal, the review shows, per wall, what each element is, whether the photos agree on it, which photos it came from and whether its place along the wall was seen or guessed; uncertain things are drawn dashed on the proposed plan.

**Architecture:** `readRoom` already returns a per-wall `report`; it gains, per element, the ids of what it added to the plan, whether it was added / already there / left out, and whether its place was seen. The report types move to a client-safe module (`src/lib/plan/photo-review.ts`) with a zod parser, travel on the job result into `Proposal.review`, and `DiffPreview` renders them as a list (`PhotoReviewList`) and passes the uncertain ids to the proposed `PlanThumbnail`.

**Tech Stack:** Next.js (see `node_modules/next/dist/docs/`), React, Vitest + Testing Library, zod.

**Spec:** `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` (§ 1.5 Review; anti-goal "Silent guesses"; 1.4 results: positions are mostly guessed)

## Global Constraints

- Anything the photos don't agree on is shown as uncertain, never presented as fact (anti-goal "Silent guesses").
- Nothing is applied without `DiffPreview`'s Apply; the review only shows.
- "How the AI worked this out" (`ReasoningDetail`) stays as is, one entry per request.
- Reasoning traces stay on the job only — never logged, never sent to Sentry.
- No model calls in this step; no prompt change.
- After `npm test`, restore `tests/integration/__snapshots__/example-layouts.test.ts.snap` with `git checkout --`.
- Files may be CRLF: keep each file's line endings.

## Review Focus

1. A proposal from a job finished before this deploy (no `report`, or an old `report` without `ids`/`outcome`/`placed`) → the review list is simply absent; the preview still works. (Task 4 test.)
2. A photo deleted between reading and review → its number is left out of "photos …"; no "photo 0". (Task 6 test.)
3. A wall that was photographed but where nothing was seen → "Nothing seen along it." rather than an empty heading. (Task 6 test.)
4. An element left out (didn't fit, or overlapped) → listed as "left out", not counted as guessed, not drawn. (Tasks 3 and 6 tests.)
5. A stretch of cabinets filled with several catalog units → one row in the list, all its units dashed when uncertain. (Tasks 3 and 5 tests.)

---

### Task 1: Review types and parser

**Files:**
- Create: `src/lib/plan/photo-review.ts`
- Test: `src/lib/plan/photo-review.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ReviewStatus = 'agreed' | 'single' | 'uncertain';
  /** added: new in the proposal; already: matched to an opening the room has; left-out: didn't fit or couldn't be placed. */
  export type ReviewOutcome = 'added' | 'already' | 'left-out';
  export interface ReviewElement {
    kind: ReadKind; status: ReviewStatus; photoIds: string[];
    /** Ids in the proposed plan: new items/openings, or the existing opening matched. Empty when left out. */
    ids: string[];
    /** seen: a photo gave its place along the wall (or it was already there); guessed: packed by the fit. */
    placed: 'seen' | 'guessed';
    outcome: ReviewOutcome;
  }
  export interface ReviewWall { wallId: string; photoIds: string[]; elements: ReviewElement[] }
  export function parsePhotoReview(value: unknown): ReviewWall[] | undefined;
  export function reviewCounts(walls: ReviewWall[]): { agreed: number; single: number; uncertain: number; guessed: number };
  export function uncertainIds(walls: ReviewWall[]): Set<string>;
  ```
  `ReadKind`/`READ_KINDS` come from `src/lib/llm/schemas.ts`.

- [ ] **Step 1: Write the failing tests** — `photo-review.test.ts`:
  - `parsePhotoReview` returns the walls for a valid value; returns `undefined` for `undefined`, `'x'`, and for an old 1.4 report element lacking `ids`/`outcome`/`placed` (`{ kind: 'sink', status: 'agreed', photoIds: ['p1'] }`).
  - `reviewCounts` on one wall with elements `[agreed added guessed, single added seen, uncertain added guessed, uncertain left-out guessed]` → `{ agreed: 1, single: 1, uncertain: 2, guessed: 2 }` (left-out elements are counted by status but never as guessed; `already` counts as seen).
  - `uncertainIds` returns the ids of uncertain elements only (`['a','b']` from an uncertain stretch, not a single's `['c']`).
- [ ] **Step 2: Run** `npx vitest run src/lib/plan/photo-review.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement** with a zod schema (`z.array(wall)` via `safeParse`).
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(photos): review types for the photo reading`.

### Task 2: Fitted elements remember where they came from

**Files:**
- Modify: `src/lib/plan/fit-walls.ts`
- Test: `src/lib/plan/fit-walls.test.ts`

**Interfaces:**
- Produces: `FittedElement` gains `source: number` (index into the `CheckedWall.elements` it came from; every piece of a stretch carries the same index) and replaces `existing?: boolean` with `existingId?: string` (the matched opening's id). New
  ```ts
  export function fittedAdditions(project: Project, walls: FittedWall[], catalog: Catalog):
    { removals: Command[]; additions: Array<{ command: Command; wallIndex: number; element: FittedElement }> };
  ```
  `fittedCommands` stays, returning `[...removals, ...additions.map((a) => a.command)]` (same order as now: removals, openings, units).

- [ ] **Step 1: Write the failing tests** — in `fit-walls.test.ts`:
  - a wall read as `[door(with place), cabinets 1200, sink]` fits to elements whose `source` is `[0, 1, 1, 2]` in x order.
  - a read window matched to the room's existing window carries `existingId` equal to that opening's id (update the existing "not added twice" test from `existing: true` to this).
  - `fittedAdditions` returns one addition per new opening/unit with the element and wall index, and no addition for the matched opening.
- [ ] **Step 2: Run** `npx vitest run src/lib/plan/fit-walls.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** (`Slot` keeps the element index; `fittedCommands` delegates).
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `refactor(plan): fitted elements keep their source and the opening they matched`.

### Task 3: readRoom reports ids, outcome and placement

**Files:**
- Modify: `src/lib/llm/read-room.ts`, `src/lib/llm/index.ts` (export `ReviewWall` type instead of `ReadReportWall`)
- Test: `src/lib/llm/read-room.test.ts`

**Interfaces:**
- Consumes: Task 1 types, Task 2 `fittedAdditions`, `FittedElement.source/existingId`.
- Produces: `ReadRoomResult.report: ReviewWall[]`. For each wall element k: `ids` = ids created by the additions whose `element.source === k` (found by comparing the plan's item/opening ids before and after compiling each addition), or `[existingId]`; `outcome` = `already` if matched, `added` if any id, else `left-out` (dropped by the fit, shrunk to nothing, or refused by `compileCommands`); `placed` = `seen` if matched or any sighting has `centreMm !== null`, else `guessed`. `ReadReportWall` is removed.

- [ ] **Step 1: Write the failing tests** — in `read-room.test.ts`:
  - "links each reported element to what it added": with `[DOOR, SINK]` twice, after commit the door row's `ids` equal the new opening's id and the sink row's `ids` equal the new item's id; both `outcome: 'added'`; door `placed: 'seen'` (fromLeftMm 200), sink `placed: 'guessed'`.
  - "a stretch of cabinets reports every unit it became": `[el('cabinets', 1200)]` twice → that row's `ids` has length 2 and both are items of the committed plan.
  - "an opening the room already has is reported as already there": project with a door on wall `a`; reading `[DOOR]` → `outcome: 'already'`, `ids: [that door's id]`, `placed: 'seen'`.
  - "an element that couldn't be placed is reported left out": the overlapping-windows case → one window row `outcome: 'left-out'`, `ids: []`; and five 800 mm sinks on the 3000 mm wall → at least one row `left-out`.
- [ ] **Step 2: Run** `npx vitest run src/lib/llm/read-room.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same, then `npx tsc --noEmit` — Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `feat(ai): the photo reading says what each element became`.

### Task 4: The review travels on the proposal

**Files:**
- Modify: `src/lib/plan/proposal.ts`
- Test: `src/lib/plan/proposal.test.ts`

**Interfaces:**
- Produces: `Proposal.review?: ReviewWall[]` ("Photo reading only: what each wall's photos showed."); `ReadingResponse.report?: unknown`; `proposalFromReading` sets `review` only when `parsePhotoReview(r.report)` returns walls.

- [ ] **Step 1: Write the failing tests:** `proposalFromReading` with a valid report → `review` equals it; with no report, or a 1.4-shaped report → no `review` key.
- [ ] **Step 2: Run** `npx vitest run src/lib/plan/proposal.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(photos): carry the reading's review on the proposal`.

### Task 5: Uncertain things drawn dashed

**Files:**
- Modify: `src/components/PlanThumbnail.tsx`
- Test: `src/components/PlanThumbnail.test.tsx` (create if absent)

**Interfaces:**
- Produces: `PlanThumbnail` prop `uncertainIds?: ReadonlySet<string>`. An item in it is drawn with fill `#fecaca`, stroke `#b91c1c`, dashed (`strokeDasharray` of `stroke * 2`); an opening in it keeps its colour and is dashed. Both get `data-uncertain="true"`.

- [ ] **Step 1: Write the failing test:** a room with two items and two openings, `uncertainIds` naming one item and one opening → exactly those two elements have `data-uncertain` and a `stroke-dasharray`; without the prop none do.
- [ ] **Step 2: Run** `npx vitest run src/components/PlanThumbnail.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(plan): draw uncertain things dashed`.

### Task 6: The review in DiffPreview

**Files:**
- Create: `src/components/PhotoReviewList.tsx`
- Modify: `src/components/DiffPreview.tsx`
- Test: `src/components/PhotoReviewList.test.tsx`, `src/components/DiffPreview.test.tsx`

**Interfaces:**
- Consumes: Task 1 (`reviewCounts`, `uncertainIds`), Task 4 (`proposal.review`), Task 5 (`uncertainIds` prop).
- Produces: `PhotoReviewList({ review, photos, room }: { review: ReviewWall[]; photos: Photo[]; room: Room })`.

Copy (exact):
- Group `role="group"`, `aria-label="What the photos show"`, heading "What the photos show".
- Counts: `"{agreed} agreed by two or more photos · {single} seen in one photo · {uncertain} uncertain"`.
- When guessed > 0: `"Where {guessed} of them sit along the wall is a guess — no photo showed it. Check them against the room before you apply."` (`{guessed} === 1` → "Where 1 of them sits").
- Per wall with photos (walls with no photo are skipped; the warnings already name them): heading `"Wall {n} · photo(s) {list}"` with n = index of `wallId` in `room.walls` + 1 and photo numbers = index in `photos` + 1, unknown ids skipped, joined "1, 2 and 3". No elements → "Nothing seen along it."
- Element row: label (Door, Window, Sink, Dishwasher, Range, Fridge, Tall unit, Cabinets), a status word (Agreed — green; One photo — gray; Uncertain — amber, bold), "photos 1 and 2" / "photo 1", then "place guessed" when `placed === 'guessed'` and not left out, "already in the room" for `already`, "left out" for `left-out`.
- Under the proposed plan, when any uncertain ids are drawn: "Dashed red: the photos disagree on it."

DiffPreview: renders `PhotoReviewList` after the warnings when `proposal.review` is set; passes `uncertainIds(proposal.review)` to the proposed `PlanThumbnail`; shows `SourcePhotos` whenever `proposal.review` is set (as well as for room patches).

- [ ] **Step 1: Write the failing tests** — `PhotoReviewList.test.tsx`:
  - counts line and guessed sentence for a two-wall review (values from the review).
  - wall heading "Wall 2 · photos 1 and 3"; a row shows "Sink", "Uncertain", "photos 1 and 3", "place guessed".
  - a deleted photo id is skipped: `photoIds: ['p1','gone']` → "photo 1".
  - a photographed wall with no elements shows "Nothing seen along it."; a wall with no photos isn't listed.
  - a left-out row says "left out" and not "place guessed".
  - `DiffPreview.test.tsx`: an llm proposal with `review` shows the "What the photos show" group, the dashed legend, and an uncertain item with `data-uncertain` inside the "Proposed plan" image; a proposal without `review` shows neither.
- [ ] **Step 2: Run** `npx vitest run src/components/PhotoReviewList.test.tsx src/components/DiffPreview.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(photos): review what the photos show, wall by wall`.

### Task 7: Whole suite and progress

**Files:**
- Modify: `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` (tick 1.5 with a one-line note)

- [ ] **Step 1: Run** `npm test`, restore the snapshot, `npx tsc --noEmit`, `npm run lint` — Expected: all pass, 0 lint errors.
- [ ] **Step 2: Tick 1.5** in Progress: "— per wall in the review: agreed / one photo / uncertain, photos, place seen or guessed; uncertain things dashed on the plan".
- [ ] **Step 3: Commit** `docs: 1.5 done`.
