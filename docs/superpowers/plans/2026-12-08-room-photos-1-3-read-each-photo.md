# Room from photos 1.3 — Read each photo on its own

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One vision request per photo returns what is along each wall the photo shows, left to right (doors, windows, sink, dishwasher, cooker, fridge, tall units, stretches of plain cabinets), with rough widths and positions; a scoring run measures how well those readings match the sample kitchens before 1.4 builds proposals from them.

**Architecture:** A new prompt + Zod schema + check (`src/lib/llm/prompts.ts`, `schemas.ts`), and a reader `readPhotoWalls` (`src/lib/llm/read-photo.ts`) that sends one photo with the known walls it is tagged with (or all walls, asking which it shows, when untagged), validates, and retries once — the retry loop is shared with `extractRoom`. Scoring: `visibleWalls` (`room-photo.ts`) works out which walls a sample camera sees, so the eval can tag sample photos as a user would; readings are compared with the truth through the 1.0 sequence scorer, with plain cabinets merged into stretches on both sides.

**Tech Stack:** TypeScript, Zod, the existing OpenAI-compatible provider (OpenRouter free models), Vitest, tsx eval script.

**Spec:** `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` — "1.3 Read each photo on its own". The job wiring ("runs as one job") moves to 1.4, where the job's result is the proposal; 1.3 ships the reader and its measurement.

## Global Constraints

- Free OpenRouter models only (`nvidia/nemotron-3.5-super-vl:free`, fallback `inclusionai/ling-3.2-flash:free`); `LLM_TIMEOUT_MS` ≥ 120000; never print the API key; reasoning traces never logged (they reach the provider's `onReasoning` sink as today).
- Bump `PROMPT_VERSION` (`1.4.0` → `1.5.0`).
- Branch `feat/room-photos-1-3`; commits end with the two attribution lines; typecheck, lint, tests green at each commit.
- Eval runs go in the background, one at a time; a run stopped by the low-memory guard is not restarted unasked.

## Review Focus

1. **The model names a wall it wasn't given, skips one it was given, or lists a wall twice** — rejected with a specific issue and retried once; then `PhotoReadError`.
2. **Widths or positions outside the wall** (a 5 m cabinet on a 3 m wall, `fromLeftMm` < 0) — rejected the same way; `fromLeftMm` may be `null` when no corner is in view.
3. **An untagged photo** — all walls offered; the model must pick one or two; more than two is rejected.
4. **A transport error or 429** — not retried by the reader (the provider handles 429s); it propagates as today.
5. **A photo showing a wall with nothing on it** — an empty `elements` list is valid.

---

### Task 1: Which walls a camera sees (for tagging sample photos)

**Files:** Modify `src/lib/plan/room-photo.ts` (+ `room-photo.test.ts`).

**Interfaces — Produces:**
```ts
export interface VisibleWall {
  wallId: string;
  /** The visible part, mm from the wall's left end as seen from inside the room (elevation x). */
  fromMm: number;
  toMm: number;
}
/** Walls the camera sees at least `minMm` of, facing it, left to right in the photo. Occlusion by items ignored. */
export function visibleWalls(project: Project, camera: Camera, minMm = 1000): VisibleWall[];
```
Approach: sample each wall every 50 mm; a sample is visible when it is in front of the camera and within ±fov/2 of its forward direction, and the wall faces the camera (camera on the wall's inward side). Visible span = min..max visible sample, converted to elevation x (same left-from-inside convention as `wallElevations`). Order by the screen x of the span's centre.

- [ ] **Step 1: Failing tests:** in a 4000 × 3000 room, a camera at (2000, 2900) looking at (2000, 0) sees only wall 0 (the top wall) — and with fov 120° from (300, 2700) looking at (4000, 0) it sees wall 0 then wall 1, left to right, each with `0 ≤ fromMm < toMm ≤ length`; a camera looking at a wall from outside the room sees nothing; for each sample kitchen, every `cornerViews` camera sees at least one wall.
- [ ] **Step 2:** `npx vitest run src/lib/plan/room-photo.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same → PASS.
- [ ] **Step 5:** Commit `feat(plan): which walls a camera sees`.

### Task 2: The photo-reading prompt, schema and check

**Files:** Modify `src/lib/llm/prompts.ts`, `src/lib/llm/schemas.ts` (+ tests).

**Interfaces — Produces:**
```ts
// schemas.ts
export const READ_KINDS = ['door', 'window', 'sink', 'dishwasher', 'range', 'fridge', 'tall', 'cabinets'] as const;
export const PhotoReadingSchema = z.object({
  confidence: z.number().min(0).max(1),
  walls: z.array(z.object({
    wall: z.number().int().positive(),          // the wall number as given in the prompt
    leftEndVisible: z.boolean(),
    rightEndVisible: z.boolean(),
    elements: z.array(z.object({
      kind: z.enum(READ_KINDS),
      widthMm: z.number().positive(),
      fromLeftMm: z.number().nullable(),        // left edge from the wall's left end; null if no corner is in view
      confidence: z.number().min(0).max(1),
    })),
  })),
  notes: z.string(),
});
export type PhotoReadingAnswer = z.infer<typeof PhotoReadingSchema>;
/** Walls: those offered (numbers + lengths). tagged = the photo's tags were given, so every offered wall must be answered. */
export function checkPhotoReading(answer: PhotoReadingAnswer, offered: Array<{ number: number; lengthMm: number }>, tagged: boolean): CheckResult<PhotoReadingAnswer>;

// prompts.ts
export interface ReadPromptWall { number: number; lengthMm: number; position: 'left' | 'right' | 'only' | 'unknown'; leftNeighbour: number; rightNeighbour: number }
export function buildReadPhotoPrompt(input: { walls: ReadPromptWall[]; tagged: boolean; hint?: string }): { system: string; user: string };
```
Check rules (each a specific, model-readable issue): tagged → every offered wall exactly once; untagged → 1–2 offered walls, none twice; no unknown wall numbers; `widthMm` ≤ 1.1 × wall length; `fromLeftMm` null or within [0, length]. Elements are re-sorted by `fromLeftMm` when all are known (the model's order is kept otherwise).
Prompt content (system): kitchen photo reader; "left" and "right" as seen in the photo, standing in the room facing the wall; list everything standing against each wall, in order from its left end; doors and windows are elements; each appliance separate; plain base cabinets between appliances as one `cabinets` element with their total width; corner units count as cabinets; tall pantry/oven housings are `tall`; give `fromLeftMm` only when the wall's left corner is in the photo; do not guess what is outside the photo; exact JSON shape; `prompt v1.5.0`. User: the walls with lengths, which side of the photo each is on, and their neighbours; for untagged photos, "say which one or two of these walls the photo shows".

- [ ] **Step 1: Failing tests:** `prompts.test.ts` — the prompt names each wall with its length and side, mentions the neighbours, says "which one or two" only when untagged, contains `v1.5.0`. `schemas.test.ts` — a good answer passes; missing tagged wall, duplicate wall, unknown wall, 3 walls untagged, oversized width, negative `fromLeftMm` each fail with an issue naming the problem; an empty `elements` list passes; out-of-order elements with known positions come back sorted.
- [ ] **Step 2:** `npx vitest run src/lib/llm/prompts.test.ts src/lib/llm/schemas.test.ts` → FAIL.
- [ ] **Step 3:** Implement; bump `PROMPT_VERSION` (update any test pinning it).
- [ ] **Step 4:** Same → PASS.
- [ ] **Step 5:** Commit `feat(ai): prompt and checks for reading one photo's walls`.

### Task 3: The reader, with the shared retry

**Files:** Create `src/lib/llm/read-photo.ts` (+ test). Modify `src/lib/llm/extract.ts` (use the shared retry), `src/lib/llm/index.ts` (export).

**Interfaces:**
- Consumes: Task 2.
- Produces:
```ts
// a shared helper (in read-photo.ts or a new src/lib/llm/ask.ts)
export async function askVisionWithOneRetry<T>(provider: LLMProvider, prompt: { system: string; user: string }, images: ImageAttachment[], schema: OutputSchema<T>, check: (answer: T) => CheckResult<T>): Promise<CheckResult<T>>;
// extractRoom keeps throwing ExtractionError(issues) when this returns ok: false.

export interface ReadElement { kind: (typeof READ_KINDS)[number]; widthMm: number; fromLeftMm: number | null; confidence: number }
export interface WallReading { wallId: string; leftEndVisible: boolean; rightEndVisible: boolean; elements: ReadElement[] }
export interface PhotoReading { photoId: string; confidence: number; notes: string; walls: WallReading[] }
export class PhotoReadError extends Error { constructor(readonly photoId: string, readonly issues: string[]) }
export async function readPhotoWalls(input: { project: Project; photo: Photo; bytes: Buffer; provider: LLMProvider; hint?: string }): Promise<PhotoReading>;
```
Walls offered: the photo's `walls` tags that the room still has (positions `left`/`right` for two, `only` for one; neighbours from the room order); none → all walls, `position: 'unknown'`. Wall numbers are 1-based room order; mapped back to ids.

- [ ] **Step 1: Failing tests** with a stub provider (as `extract.test.ts` does): tagged photo → reading mapped to wall ids, in the tags' order; first answer invalid (missing wall) → second request carries "previous answer was rejected" and the issue, and its answer is used; two invalid → `PhotoReadError` with the issues; untagged photo → all walls offered, answer with one wall accepted; a stale tag (wall gone) is dropped from what's offered; a non-`LLMResponseError` from the provider propagates unchanged. `extract.test.ts` stays green.
- [ ] **Step 2:** `npx vitest run src/lib/llm/read-photo.test.ts` → FAIL.
- [ ] **Step 3:** Implement; switch `extractRoom` to the shared retry.
- [ ] **Step 4:** `npx vitest run src/lib/llm` → PASS.
- [ ] **Step 5:** Commit `feat(ai): read one photo's walls, checked and retried once`.

### Task 4: Score readings against the sample kitchens

**Files:** Modify `tests/support/room-score.ts` (+ test), `scripts/eval-extraction.ts`.

**Interfaces:**
- Consumes: `visibleWalls` (T1), `readPhotoWalls` (T3), `wallSequences`, `alignSequences`.
- Produces (room-score.ts):
```ts
/** The truth as a reading would give it: plain cabinets and corner units merged into `cabinets` stretches; only what lies in [fromMm, toMm]. */
export function readableSequence(seq: WallSequence, span?: { fromMm: number; toMm: number }): WallElement[];
export function scoreReading(truth: Project, reading: PhotoReading, spans: VisibleWall[], catalog: Catalog): { openings: PlacementScore; items: PlacementScore };
```
`readableSequence`: elements whose centre lies inside the span; consecutive `base`/`corner` elements (gap ≤ 100 mm) become one `cabinets` element spanning them. A reading element's centre = `fromLeftMm + widthMm / 2` (when `fromLeftMm` is null, the pair counts as in order but never as placed). `placement()` becomes exported for this.
- Eval: `npm run eval:extract -- --read-photos [words]` — for each kitchen and each `cornerViews` photo: tags = `visibleWalls` (the first two), `readPhotoWalls` with the true room, then `scoreReading`. Prints a line per photo (walls, openings in order/placed, items in order/placed, seconds) and a total per kitchen and overall; a failed photo prints FAILED with its error and the run continues.

- [ ] **Step 1: Failing tests:** `readableSequence` merges the U-shaped kitchen's wall 0 to `cabinets, sink, dishwasher, cabinets` (corner + sink-base… check against the real sequence when writing; sinks and dishwashers stay separate), and a span keeps only what's inside; `scoreReading` with a reading built from the truth itself scores everything in order and placed; with `fromLeftMm: null` everywhere, in order but 0 placed.
- [ ] **Step 2:** `npx vitest run tests/unit/room-score.test.ts` → FAIL.
- [ ] **Step 3:** Implement scorer and eval mode; `npm run typecheck && npm run lint`.
- [ ] **Step 4:** `npx vitest run tests/unit/room-score.test.ts` → PASS; commit `test(eval): score per-photo readings`.
- [ ] **Step 5:** Run `npm run eval:extract -- --read-photos` against the free models (background, one run); record the table in the spec's Results log, tick **Phase 1.3** (noting the job wiring moved to 1.4); commit `docs: 1.3 results`.
