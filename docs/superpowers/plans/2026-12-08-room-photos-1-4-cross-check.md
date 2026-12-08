# Room from photos 1.4 — Cross-check the readings and build one proposal

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A "Read the photos" job reads every photo (1.3), lines the readings of each wall up against each other, asks the model once more about walls where photos disagree, fits what was seen to each wall's real length with catalog sizes, and returns one proposal of doors, windows, cabinets and appliances for review in `DiffPreview`.

**Architecture:** Two pure modules do the work without a model: `cross-check.ts` aligns per-wall sequences across photos (agreed / single / conflict → uncertain), `fit-walls.ts` snaps sizes to the catalog, fits each wall and emits plan commands. `llm/read-room.ts` orchestrates: read each photo, cross-check, one resolve request per conflicted wall, fit, `compileCommands`. A new job kind `read`, a route `POST /api/projects/[id]/read`, and a `ReadPhotosPanel` in the photos section run it.

**Tech Stack:** TypeScript, Zod, Next.js route handler (read `node_modules/next/dist/docs/` before route code), React, Vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` — "1.3" (job wiring, moved here) and "1.4 Cross-check and build one proposal". 1.3 results (Results log, 2026-12-08): openings found on the right wall 16/18 but placed poorly (mean 0.5 m off); fridges read as `tall`; cabinet stretches split/merged differently (24 extras).

## Global Constraints

- Free OpenRouter models only; `LLM_TIMEOUT_MS` ≥ 120000; never print the API key; reasoning traces kept on the job only, never logged or sent to Sentry.
- Nothing is applied without `DiffPreview`: the job returns `{ patch, baseRevision, … }`; the project is unchanged until the user confirms.
- Photos are read in sequence, one request each (free-model rate limits). At most `MAX_RESOLVE_CALLS = 4` follow-up requests per job.
- Silent guesses are an anti-goal: every element carries a status; anything dropped to make a wall fit is named in a warning.
- Branch `feat/room-photos-1-4` (exists; first commit fixes the flaky upload test). Commits end with the two attribution lines. `npm run typecheck`, `npm run lint`, `npm test` green at each commit.

## Review Focus

1. **A wall that no photo shows** — nothing placed on it, its existing items left alone, a warning names it; no crash. (Task 4 test.)
2. **Some photos fail to read** (bad answer twice) — the job goes on with the rest and warns; all failing → the job fails with "None of the photos could be read". (Task 4 tests.)
3. **More seen on a wall than fits its length** — stretches shrink first, then the least-supported items are dropped and named; the patch still compiles. (Task 2 test.)
4. **A plan that already has doors, windows or units** — an opening already on the wall is not added twice (it anchors the fit instead); floor units on read walls are replaced (shown in the diff); an island or a unit on an unread wall is untouched. (Task 2 tests.)
5. **A read job running 30+ minutes** — not presumed dead and re-run while still going: its stale limit covers every call it may make. (Task 5 test.)

---

### Task 1: Cross-check the readings of each wall

**Files:** Create `src/lib/plan/cross-check.ts` (+ `cross-check.test.ts`).

**Interfaces — Consumes:** `PhotoReading`, `WallReading`, `ReadElement` (`src/lib/llm/read-photo.ts`, type-only import), `ReadKind` (`llm/schemas.ts`), `alignSequences` (`plan/align.ts`).
**Produces:**
```ts
export type ElementStatus = 'agreed' | 'single' | 'conflict' | 'uncertain';
export interface Sighting { photoId: string; widthMm: number; /** From the wall's left end; null when not placed. */ centreMm: number | null; confidence: number }
export interface CheckedElement { kind: ReadKind; status: ElementStatus; sightings: Sighting[]; /** Elements competing for the same slot share a group. */ conflictGroup?: number }
export interface WallConflict { group: number; /** The agreed elements either side of the slot (null = the wall's end). */ between: [ReadKind | null, ReadKind | null]; sides: Array<{ photoIds: string[]; kinds: ReadKind[] }> }
export interface CheckedWall { wallId: string; photoIds: string[]; leftEndSeen: boolean; rightEndSeen: boolean; elements: CheckedElement[]; conflicts: WallConflict[] }
/** One wall's elements as compared: adjacent `cabinets` merged into one stretch; centre = fromLeft + width/2. */
export function prepareWall(w: WallReading): Array<{ kind: ReadKind; widthMm: number; centreMm: number | null; confidence: number }>;
export const compatible: (a: ReadKind, b: ReadKind) => boolean; // same kind, or fridge/tall
export function crossCheck(room: Room, readings: PhotoReading[]): CheckedWall[]; // one per room wall, wall order
export function applyResolution(wall: CheckedWall, resolution: WallReading): CheckedWall;
/** Any element still in conflict becomes uncertain. */
export function settle(wall: CheckedWall): CheckedWall;
```

**Algorithm (`crossCheck`, per wall):** the wall's readings in photo order. Start the consensus from the reading with the most elements (ties: higher photo confidence, then earlier). Align each other reading onto the consensus with `alignSequences(consensus, prepared, compatible)`. Matched → add a sighting. Then walk each *slot* (the run between two consecutive matched pairs, or a wall end): unmatched on one side only → insert the newcomers into the consensus in order (single sighting). Unmatched on **both** sides → a conflict: both sides' elements go into the consensus, consensus side first, all with `status: 'conflict'` and one new `conflictGroup`; a `WallConflict` is recorded. **Exception at an end slot:** if either reading did not see that end of the wall (`leftEndVisible`/`rightEndVisible` false), it is not a conflict — the end-hidden reading's elements are inserted next to the anchor, the other's toward the wall end. A merged element's kind is `fridge` if any sighting said fridge, else the first kind. Statuses after all readings: conflict stays; ≥ 2 sightings → `agreed`; else `single`. `leftEndSeen`/`rightEndSeen` = any reading saw it.

**`applyResolution`:** align the resolution's `prepareWall` onto the wall's elements. Conflicted elements matched → `agreed`, plus a sighting with `photoId: 'resolution'`. A conflict group with at least one matched member drops its unmatched members and its `WallConflict`. Groups with none matched stay as they are. Non-conflict elements are untouched; the resolution adds nothing new.

- [ ] **Step 1: Failing tests** (`cross-check.test.ts`; build `PhotoReading`s inline on a 4-wall room):
  - `merges adjacent cabinets into one stretch, spanning both` — `[cabinets 600 @0, cabinets 900 @600, sink]` → `[cabinets width 1500 centre 750, sink]`.
  - `marks elements two photos show in the same order as agreed` — p1 `[door, cabinets, sink]`, p2 `[cabinets, sink]` (left end hidden) → door single, cabinets and sink agreed with 2 sightings each, no conflicts.
  - `treats a fridge and a tall unit as the same thing, called a fridge` — p1 `[tall]`, p2 `[fridge]` → one element, kind `fridge`, agreed.
  - `records a conflict when two photos put different things in the same slot` — p1 `[window, sink, range]`, p2 `[window, dishwasher, range]` (both ends seen) → elements `[window, sink, dishwasher, range]`, sink and dishwasher `conflict` with one group; `conflicts[0]` = `{ between: ['window', 'range'], sides: [{photoIds:['p1'], kinds:['sink']}, {photoIds:['p2'], kinds:['dishwasher']}] }`.
  - `does not call it a conflict when one photo cannot see that end of the wall` — p1 `[door, cabinets]` both ends seen, p2 `[window, cabinets]` left end hidden → no conflicts; order `[door, window, cabinets]`.
  - `gives every wall an entry, empty when no photo shows it` — 4 walls, readings of wall a only → walls b–d with `photoIds: []`, no elements.
  - `applyResolution keeps the side the follow-up confirms` — the sink/dishwasher conflict + resolution `[window, sink, range]` → `[window, sink(agreed), range]`, no conflicts.
  - `settle marks what is still in conflict as uncertain` — unresolved conflict → both `uncertain`.
- [ ] **Step 2:** `npx vitest run src/lib/plan/cross-check.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same → PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(plan): cross-check what each photo saw along each wall`.

### Task 2: Fit each wall and turn it into plan commands

**Files:** Create `src/lib/plan/fit-walls.ts` (+ test). Modify `src/lib/plan/walls.ts` (+ test): add `startIsLeft`; `src/lib/llm/read-photo.ts` uses it in `neighbours` (behaviour unchanged).

**Interfaces — Consumes:** `CheckedWall`, `CheckedElement` (Task 1); `wallElevations` (existing openings/items on a wall, `x` from the left end); `compileCommands`, `Command`; `OPENING_DEFAULTS`.
**Produces:**
```ts
// walls.ts
/** True when wall i's start corner is on your left as you face it from inside the room. */
export function startIsLeft(room: Room, i: number): boolean;
// fit-walls.ts
/** Standard base-cabinet widths filling a stretch (see below). */
export function fillStretch(widthMm: number): number[];
/** The floor catalog item for a read kind at about this width (sink/dishwasher/range/fridge/tall; tall ≥ 750 mm → the standard fridge). */
export function catalogFor(kind: 'sink' | 'dishwasher' | 'range' | 'fridge' | 'tall', widthMm: number, catalog: Catalog): CatalogItem;
export interface FittedElement { kind: ReadKind; status: ElementStatus; photoIds: string[]; /** Left edge from the wall's left end. */ xMm: number; widthMm: number; catalogId?: string; /** Already in the room (an opening matched to it): not added again. */ existing?: boolean }
export interface FittedWall { wallId: string; wallIndex: number; elements: FittedElement[]; dropped: CheckedElement[] }
export function fitWall(project: Project, wallIndex: number, wall: CheckedWall, catalog: Catalog): FittedWall;
/** removeItem for floor units on walls that were read, then addOpening for new openings, then addItem per unit. */
export function fittedCommands(project: Project, walls: FittedWall[], catalog: Catalog): Command[];
```
**Values and rules:**
- `fillStretch`: snap to the nearest 50 mm; `n = floor(t / 600)` pieces of 600; remainder `r`: `r ≥ 300` → add the largest of 300/400/450 ≤ r; `200 ≤ r < 300` with `n ≥ 1` → the last 600 becomes an 800; less → left as a gap. Cabinets use the 560-deep `base-<w>x560x720` items.
- `catalogFor`: floor items tagged with the kind's tag (`sink`, `dishwasher`, `range`, `fridge`, `tall`), nearest width, ties to the smaller, then catalog order.
- `fitWall`:
  1. Read openings are matched in order (same kind) to the wall's existing openings; matched ones take the existing position and get `existing: true`.
  2. Element sizes: median sighting width (openings: `OPENING_DEFAULTS` if none); units snapped via `catalogFor`; stretches via `fillStretch` (one `FittedElement` per piece, contiguous). Known position = median sighting centre.
  3. Doors with a position are fixed (clamped onto the wall); they split the floor into segments. Windows are not floor elements.
  4. Per segment: if the widths exceed it, refill every stretch scaled down by the shortfall; still over → drop elements (uncertain, then single, then agreed; rightmost first) into `dropped` until it fits.
  5. Positions: forward pass `x = max(known left edge ?? cursor, cursor)`; then backward pass `x = min(x, limit − w)`.
  6. Windows: known position, clamped; else centred between the floor elements either side of it in the sequence (or the wall end).
- `fittedCommands`: wall refs `w${i+1}`; `alongMm` is the centre from the wall's **start** corner: `startIsLeft ? c : length − c`. Only walls with `photoIds.length > 0` lose their floor units (elevation pieces of kind `base`/`appliance`/`tall`).

- [ ] **Step 1: Failing tests:**
  - `walls.test.ts`: `startIsLeft` is true for every wall of a clockwise (y-down) rectangle and false for the same rectangle listed anticlockwise.
  - `fit-walls.test.ts`:
    - `fillStretch`: `2400 → [600,600,600,600]`, `2000 → [600,600,800]`, `1050 → [600,450]`, `320 → [300]`, `250 → []`.
    - `catalogFor`: `('sink', 850)` → `sink-base-800`; `('tall', 900)` → `fridge-standard-910`; `('tall', 480)` → `tall-500x560x2100`; `('range', 700)` → `range-760`.
    - `places a door where the photos agree and packs units around it` — 4000 mm wall, door centre 1000 w 900; `[door, sink 800, cabinets 1200]` with no positions → door x 550; sink x 1450; cabinet pieces (600, 600) at 2250 and 2850.
    - `keeps everything on the wall, pushing back from the far end` — positions that would run past 4000 come back with the last element ending at ≤ 4000.
    - `drops the least-supported units when the photos show more than fits, and says which` — 2000 mm wall, agreed range 900 + single fridge 910 + uncertain cabinets 600 → cabinets dropped, then fridge; `dropped` lists them; the range stays.
    - `does not add a door the room already has; places the units around it` — room with a door on the wall at x 2000, reading `[cabinets, door, cabinets]` → door `existing: true` at 2000, no `addOpening` from `fittedCommands`.
    - `replaces units on read walls only` — project with a base cabinet on wall 1 and an island; wall 1 read → commands start with `removeItem` for the cabinet only; compiling the commands with `compileCommands` gives a valid plan with the island still there.
    - `measures alongMm from the wall's start corner` — a wall whose start is on the right: a sink centred 1000 from the left of a 3000 wall → `alongMm` 2000.
- [ ] **Step 2:** `npx vitest run src/lib/plan/fit-walls.test.ts src/lib/plan/walls.test.ts` → FAIL.
- [ ] **Step 3:** Implement; switch `read-photo.ts` `neighbours` to `startIsLeft`.
- [ ] **Step 4:** `npx vitest run src/lib/plan src/lib/llm/read-photo.test.ts` → PASS; typecheck.
- [ ] **Step 5:** Commit `feat(plan): fit what the photos saw to each wall, as plan commands`.

### Task 3: Ask again about a wall where photos disagree

**Files:** Modify `src/lib/llm/prompts.ts` (+ test), `src/lib/llm/read-photo.ts` (+ test).

**Interfaces — Consumes:** `CheckedWall`, `WallConflict` (Task 1); `askVisionWithOneRetry`, `checkPhotoReading`, `PhotoReadingSchema`.
**Produces:**
```ts
// prompts.ts — READ_PROMPT_VERSION becomes '1.1.0'
export function buildResolveWallPrompt(input: { wall: ReadPromptWall; photoCount: number; agreed: ReadKind[]; conflicts: Array<{ between: [ReadKind | null, ReadKind | null]; sides: Array<{ photos: number[]; kinds: ReadKind[] }> }>; hint?: string }): { system: string; user: string };
// read-photo.ts
/** One request with every photo of this wall: its full sequence, settling the disagreements. Null when the answer is rejected twice. */
export function resolveWall(input: { project: Project; wall: CheckedWall; photos: Array<{ photo: Photo; bytes: Buffer }>; provider: LLMProvider; hint?: string }): Promise<WallReading | null>;
```
Prompt: same system rules and JSON shape as the read prompt, one wall (`position: 'only'`); the user part lists what the photos agreed on in order and each disagreement as "Between the window and the range, photo 1 shows a sink and photo 2 shows a dishwasher." (photo numbers = order in this request; "the left end"/"the right end" for null). Asks for the whole wall, left to right.

- [ ] **Step 1: Failing tests:**
  - `prompts.test.ts`: `buildResolveWallPrompt` user text contains `Between the window and the range, photo 1 shows a sink and photo 2 shows a dishwasher`; a null side reads `the left end of the wall`; the JSON shape line is shared with the read prompt.
  - `read-photo.test.ts` (StubProvider as in this file): `resolveWall sends every photo of the wall in one request and returns its reading` (2 images; reading for the wall id); `resolveWall returns null when the answer is rejected twice` (two answers with an unknown wall).
- [ ] **Step 2:** `npx vitest run src/lib/llm/prompts.test.ts src/lib/llm/read-photo.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same → PASS.
- [ ] **Step 5:** Commit `feat(ai): ask once more about a wall the photos disagree on`.

### Task 4: Read the whole room into one proposal

**Files:** Create `src/lib/llm/read-room.ts` (+ test); export from `src/lib/llm/index.ts`. Modify `src/lib/jobs/errors.ts` (+ test): `ReadRoomError` → 502.

**Interfaces — Consumes:** Tasks 1–3, `readPhotoWalls`, `compileCommands`.
**Produces:**
```ts
export const MAX_RESOLVE_CALLS = 4;
export class ReadRoomError extends Error { constructor(readonly issues: string[]) } // name 'ReadRoomError'
export interface ReadReportWall { wallId: string; photoIds: string[]; elements: Array<{ kind: ReadKind; status: Exclude<ElementStatus, 'conflict'>; photoIds: string[]; catalogId?: string }> }
export interface ReadRoomResult { patch: JsonPatchOp[]; baseRevision: number; summary: string; confidence: number; notes: string; warnings: string[]; report: ReadReportWall[] }
export function readRoom(input: { project: Project; catalog: Catalog; provider: LLMProvider; readPhoto: (photo: Photo) => Promise<Buffer>; hint?: string; makeId?: () => string }): Promise<ReadRoomResult>;
```
Behaviour: photos in project order; `PhotoReadError` → skip with warning `Photo n couldn't be read, so it was left out.`; any other error propagates. All skipped → `ReadRoomError(['None of the photos could be read.'])`. Resolve requests go to walls with conflicts, most conflicts first, at most `MAX_RESOLVE_CALLS`; then `settle` every wall. `summary` = `Doors, windows and units from photos`; `confidence` = mean photo confidence; `notes` = non-empty photo notes joined with ` · `, ≤ 500 chars. Warnings, in order: skipped photos; `Wall n isn't in any photo, so nothing was placed on it.`; `Wall n: more than fits its length was seen; left out: sink, cabinets.`; `k things the photos disagree on are marked uncertain.`; `Replaces the units already on walls 1, 2.` (only when it removes any).

- [ ] **Step 1: Failing tests** (`read-room.test.ts`, StubProvider queueing answers per request; 4-wall room, photos tagged):
  - `reads each photo in turn and proposes what two photos agree on` — 2 photos of wall 1 agreeing `[door, sink]` → 2 requests; patch commits (via `commitRevision`) to a plan with one door and one sink on wall 1; `report[0].elements` statuses `agreed`.
  - `asks once more about a wall the photos disagree on, and keeps what it confirms` — sink vs dishwasher; third answer confirms sink → 3 requests; a sink, no dishwasher; no "uncertain" warning.
  - `marks a disagreement uncertain when the follow-up fails` — third and fourth answers rejected → sink and dishwasher both `uncertain` in `report` (placed, since they fit); warning `2 things the photos disagree on are marked uncertain.`
  - `goes on without a photo it cannot read, and says so` / `fails when no photo can be read` (`ReadRoomError`).
  - `says which walls no photo shows` — warnings include `Wall 3 isn't in any photo`.
  - `does not change the project it was given`.
- [ ] **Step 2:** `npx vitest run src/lib/llm/read-room.test.ts src/lib/jobs/errors.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same → PASS; typecheck.
- [ ] **Step 5:** Commit `feat(ai): read every photo, cross-check, and propose one layout`.

### Task 5: Run it as a job

**Files:** Modify `src/lib/jobs/types.ts` (`JOB_KINDS` + `'read'`), `handlers.ts` (+ test), `run.ts`, `dispatch.ts` (+ test). Create `src/app/api/projects/[id]/read/route.ts` (+ test, mirroring the extract route's). Modify `src/lib/plan/proposal.ts` (+ test).

**Interfaces — Produces:**
```ts
export const ReadInputSchema = z.object({ hint: z.string().trim().max(500).optional() });
export async function runRead(args: HandlerArgs): Promise<ReadRoomResult>;
/** Per-kind: extract/refine make ≤ 2 calls; read ≤ 2·MAX_PHOTOS + 2·MAX_RESOLVE_CALLS. */
export function staleJobMs(env?: Record<string, string | undefined>, kind?: JobKind): number; // kind defaults to 'extract'
// proposal.ts
export interface ReadingResponse { patch; baseRevision; summary; confidence; notes; warnings; reasoning?: unknown }
export function proposalFromReading(r: ReadingResponse): Proposal; // source 'llm'
```
Route `POST /api/projects/[id]/read`, body `{ hint? }` → 202 `{ jobId }`. Before any job: 400 invalid id / bad body / `upload at least one photo first` / closet project `photos are read into kitchens only` / `project.revision === 0` → `sketch the room first: the photos are read against its walls`; 404 unknown project; 503 no LLM. `ensureProgress` passes `job.kind` to `staleJobMs`.

- [ ] **Step 1: Failing tests:**
  - `dispatch.test.ts`: `gives a read job time for every call it may make` — `staleJobMs({ LLM_TIMEOUT_MS: '120000' }, 'read')` = `24 * (120000 + 60000) + 60000`; extract unchanged; `ensureProgress` does not requeue a read job running 30 minutes.
  - `handlers.test.ts`: `runRead reads the project's photos into a proposal` (stub provider, storage with photos).
  - route test: 202 + a `read` job created; each 400 above with the project unchanged and no job; 503 without an LLM.
  - `proposal.test.ts`: `proposalFromReading` keeps patch, baseRevision, summary, warnings, parsed reasoning.
- [ ] **Step 2:** run those files → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run src/lib/jobs src/app/api/projects src/lib/plan/proposal.test.ts` → PASS.
- [ ] **Step 5:** Commit `feat(jobs): read the photos as a job`.

### Task 6: "Read the photos" in the photo panel

**Files:** Create `src/components/ReadPhotosPanel.tsx` (+ test). Modify `src/components/ProjectEditor.tsx` (+ test).

**Interfaces:** `ReadPhotosPanel({ projectId, photos: Photo[], room: Room, onProposal: (p: Proposal) => void })`. Uses `startAndWait` / `waitForJob` / `rememberJob` / `recallJob` / `forgetJob` like `ExtractPanel` (job key `read:${projectId}`), `maxWaitMs: 60 * 60 * 1000`, `useOnline`.
- Heading (in ProjectEditor) **"Find doors, windows and units"**, shown in the photos section when `project.revision > 0`.
- Text: "Each photo is read on its own, then the photos are checked against each other. Allow about two minutes a photo."
- When any photo has no walls tapped: "Photos without walls tapped are read less reliably — tap the walls each one shows."
- Button **"Read the photos"**; disabled without photos or offline; while running: "Reading n photos…" and the slow hint after `SLOW_HINT_MS`. Error shown with `role="alert"`, and its Details/reasoning like ExtractPanel's.

- [ ] **Step 1: Failing tests:** `starts a read job and proposes its result` (POST to `/api/projects/P/read`, poll, `onProposal` gets summary `Doors, windows and units from photos`); `picks up a job started before the page was left`; `shows why a job failed`; `cannot start without photos or offline`; `asks for walls to be tapped when a photo has none`. ProjectEditor: `offers reading the photos once the room is set` (revision 2 → heading present; revision 0 → absent).
- [ ] **Step 2:** `npx vitest run src/components/ReadPhotosPanel.test.tsx src/components/ProjectEditor.test.tsx` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run src/components` → PASS.
- [ ] **Step 5:** Commit `feat(photos): read the photos into doors, windows and units`.

### Task 7: Measure it and record

- [ ] **Step 1:** Add `--propose` to `scripts/eval-extraction.ts`: per sample kitchen, the true room **without its openings or items**, photos tagged as in `--read-photos`, `readRoom` with the live provider; commit the patch and score with `scoreLayout` against the truth; print per kitchen openings/items in order and placed, plus totals against the Phase 1 targets.
- [ ] **Step 2:** Full `npm run typecheck`, `npm run lint`, `npm test` (log to a file; read the tail).
- [ ] **Step 3:** One background run: `LLM_MODEL=… LLM_VISION_MODEL='nvidia/nemotron-3.5-super-vl:free,inclusionai/ling-3.2-flash:free' npm run eval:extract -- --propose`.
- [ ] **Step 4:** Results table in the spec's Results log; tick **Phase 1.4**; commit `docs: 1.4 results`.
