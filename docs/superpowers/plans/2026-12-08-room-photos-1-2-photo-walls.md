# Room from photos 1.2 — Photos tagged with the walls they show

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each photo can be tagged, by tapping walls on a small plan, with the one or two walls it shows (left to right); the photo panel shows which walls are covered by two or more photos, one, or none.

**Architecture:** `Photo` gains an optional ordered `walls` list of wall ids. The existing photo PATCH route accepts `walls` alongside `label`, validated against the project's room. A pure `wallCoverage` helper counts photos per wall. `PlanThumbnail` learns to show several picked walls; `PhotoCapture` gets the room and adds the tagging control and coverage line. No model call changes: the tags are read by 1.3.

**Tech Stack:** TypeScript, Zod, Next.js route handler (read `node_modules/next/dist/docs/` before changing route code), React, Vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-01-room-from-photos-accuracy-design.md` — "1.2 Photos tagged with walls".

## Global Constraints

- Photos aren't part of the undoable plan: tag edits are direct writes, like labels and reference marks.
- Older photos without tags keep working everywhere (the field is optional).
- Branch `feat/room-photos-1-2`; commits end with the two attribution lines. `npm run typecheck`, `npm run lint`, `npm test` green at each commit.
- Photo limit stays `MAX_PHOTOS = 8` (the one-shot draft still sends every photo to the model). The spec's "6–10 photos" guidance becomes "6–8".

## Review Focus

1. **The room changes after tagging** (a new sketch gives new wall ids) — tags naming walls that no longer exist are ignored in coverage and in the picker, never crash, and the user can re-tag.
2. **A third wall tapped** — a photo holds at most two walls; tapping a third replaces the second (the most recent pick wins), never silently grows the list.
3. **Offline** — the picker is disabled like the label field.
4. **Closet projects** — no room walls to tag; the tagging control doesn't appear.
5. **A PATCH with only `walls`** (no `label`) must not clear the label, and vice versa.

---

### Task 1: Schema, coverage helper, and the PATCH route

**Files:** Modify `src/lib/plan/schemas.ts` (PhotoSchema), `src/app/api/projects/[id]/photos/[photoId]/route.ts` (+ its test). Create `src/lib/plan/photo-walls.ts` (+ test).

**Interfaces — Produces:**
```ts
// schemas.ts, PhotoSchema
/** Wall ids this photo shows, left to right as seen in the photo (1–2). */
walls: z.array(z.string().min(1)).min(1).max(2).optional(),

// photo-walls.ts
export const MAX_WALLS_PER_PHOTO = 2;
export interface WallCoverage { wallId: string; index: number; photos: number }
/** One entry per room wall, in wall order: how many photos are tagged with it. Unknown ids are ignored. */
export function wallCoverage(room: Room, photos: Photo[]): WallCoverage[];
/** Toggle `wallId` in a photo's ordered wall list: remove it if present; else append, dropping the oldest past the limit. */
export function toggleWall(walls: readonly string[], wallId: string): string[];
```
**Route:** body `{ label?: string; walls?: string[] }`, at least one key. `walls`: array of strings, ≤ 2, unique, each an id in `found.project.room.walls` → 400 otherwise ("walls must be up to 2 of the room's wall ids"). `[]` clears. Each key only changes its own field.

- [ ] **Step 1: Failing tests.**
  - `photo-walls.test.ts`: `wallCoverage` counts 0/1/2 per wall in wall order, ignores an unknown id and photos without `walls`; `toggleWall([], 'a')` → `['a']`, `(['a'], 'a')` → `[]`, `(['a','b'], 'c')` → `['b','c']`, `(['a','b'], 'a')` → `['b']`.
  - `schemas.test.ts`: a photo with `walls: ['a','b']` parses; `walls: []` and three walls are rejected.
  - Route test (`route.test.ts`, PATCH): `stores the walls a photo shows, in order` (`['w2','w1']` saved as given, label untouched); `clears the walls with an empty list`; `leaves the walls alone when only the label changes`; `rejects an unknown wall id, a repeat, or more than two` (400 each, project unchanged); `rejects a body with neither label nor walls` (400).
- [ ] **Step 2:** `npx vitest run src/lib/plan/photo-walls.test.ts src/lib/plan/schemas.test.ts "src/app/api/projects/[id]/photos/[photoId]/route.test.ts"` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same command → PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(photos): store which walls a photo shows`.

### Task 2: Tag walls in the photo panel, and show coverage

**Files:** Modify `src/components/PlanThumbnail.tsx`, `src/components/PhotoCapture.tsx` (+ `PhotoCapture.test.tsx`), `src/components/ProjectEditor.tsx` (pass `room` for kitchens).

**Interfaces:**
- Consumes: `wallCoverage`, `toggleWall`, `MAX_WALLS_PER_PHOTO` (Task 1); PATCH `{ walls }`.
- `PlanThumbnail`: new optional `selectedWallIds?: string[]` (drawn picked like `selectedWallId`; each picked wall labelled in its `aria-label`, e.g. "Wall 2, left"/"Wall 1, right" when two are picked, "Wall 2, picked" when one).
- `PhotoCapture`: new optional prop `room?: Room`. When given:
  - In the opened photo: "Which walls does this photo show? Tap one, or two for a corner — left one first." + `PlanThumbnail` with `onPickWall` → `toggleWall` → optimistic update + `savePhoto(PATCH { walls })`. Below it, when two are picked: "Left: Wall 2 · Right: Wall 1" and a **Swap** button. Disabled offline (no `onPickWall` → read-only thumbnail).
  - Grid tile: a small badge "W2 · W1" when tagged.
  - Under the grid, when there are photos: a line per state — "In two or more photos: Wall 1, Wall 2" / "In one photo: Wall 3" / "Not in any photo yet: Wall 4" (omit empty groups), and "Aim for every wall in at least two photos — 6–8 photos for most kitchens."
- `ProjectEditor`: `<PhotoCapture … room={project.room} />` (the kitchen room panel only).

- [ ] **Step 1: Failing tests** in `PhotoCapture.test.tsx` (follow its existing fetch mocking):
  - `tags a photo with the walls it shows, left one first` — open photo 1, tap "Wall 2" then "Wall 1" → PATCH bodies `{ walls: ['w2'] }` then `{ walls: ['w2','w1'] }`; text "Left: Wall 2 · Right: Wall 1"; Swap → PATCH `{ walls: ['w1','w2'] }`.
  - `keeps at most two walls: a third tap replaces the older one` — tap 1, 2, 3 → last PATCH `{ walls: ['w2','w3'] }`.
  - `shows which walls are covered by two photos, one, or none` — photos tagged `['a']`, `['a','b']` on a 4-wall room → "two or more photos: Wall 1", "one photo: Wall 2", "any photo yet: Wall 3, Wall 4".
  - `ignores tags for walls the room no longer has` — a photo tagged `['gone']` → no badge, coverage counts nothing.
  - `has no wall picker without a room` — no "Which walls" text.
- [ ] **Step 2:** `npx vitest run src/components/PhotoCapture.test.tsx` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run src/components` → PASS.
- [ ] **Step 5:** Commit `feat(photos): tap the walls each photo shows; see which walls are covered`.

### Task 3: Check and record

- [ ] Full `npm run typecheck`, `npm run lint`, `npm test`; Playwright `tests/e2e/project.spec.ts` (photo upload + reference marker still work).
- [ ] Tick **Phase 1.2** in the spec's Progress list (note "6–8 photos" there and in 1.2's text); commit `docs: 1.2 done`.
