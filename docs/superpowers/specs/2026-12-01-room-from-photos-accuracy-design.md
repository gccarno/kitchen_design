# Room from photos: accuracy roadmap

Status: approved by the user (2026-12-02); Phase 1 in progress. This document is the reference across sessions: update the
**Progress** list as work lands, and record measured results under **Results log**.

## Progress

- [x] Phase 1.0 — Scoring test covers items and the new inputs; baseline numbers recorded (3 of 4 variants; "two walls + description" still to run)
- [x] Phase 1.1 — Room shell from the sketch + measured walls (no shape guessing) — sketch is the default; photo reading is a draft to correct; measured walls both ways set width and depth
- [x] Phase 1.2 — Photos tagged with the wall(s) they show — tap 1–2 walls (left first) per photo; coverage shown under the grid
- [x] Phase 1.3 — Read each photo on its own: what is along its wall(s), in order — reader + checks + scoring; the job wiring moved to 1.4 (its result is the proposal)
- [x] Phase 1.4 — Cross-check the readings and build one proposal — built (job + "Read the photos" panel); far from the targets on the samples (see Results log): positions are the weak point
- [x] Phase 1.5 — Review UI: agreement per wall, uncertain items flagged — per wall in the review: agreed / one photo / uncertain, which photos, place seen or guessed; uncertain things dashed on the plan
- [ ] Phase 1 check on the user's own kitchen (only with the user's go-ahead)
- [ ] Phase 2 — ARCore measuring (native plugin), with the AI labelling what the camera sees
- [ ] Phase 3 — AR preview of the proposed design

## Why

The user tried "Get room from photos" on their own kitchen and everything came out wrong: overall size,
shape, doors and windows, and counters and appliances (which the feature never placed at all).

The scoring test (`npm run eval:extract`, `scripts/eval-extraction.ts`) agrees. On the five sample
kitchens with one measured wall, 0 of 5 were good (nemotron, 2026-11-25):

| Kitchen | Sides | Area | Short side | Doors |
|---|---|---|---|---|
| U-shaped | 4/4 | −26.5% | −21.9% | 0/1 |
| Cut-off corner | 4/5 | −12.5% | −16.7% | 1/1 |
| Walk-through galley | 4/4 | +12% | +12% | 0/2 |
| Accessible one-wall | 4/4 | −20% | 0% (long side −20%) | 1/1 |
| Chimney breast | 4/8 | −27.3% | −21.1% | 1/1 |

Three failures, every time: the unmeasured direction is guessed (12–27% off), every room comes back a
rectangle, and doors are missed. Windows were all found.

Root cause: one free vision model is asked to do everything at once from 3–6 photos: shape, scale,
openings. It is bad at geometry and size, and reasonably good at saying *what* it sees. The plan moves
geometry to the user (sketch + tape, later the phone's AR) and keeps the model on recognition, where
its answers can be checked against each other.

## Goals

- Room size and shape right by construction, not by the model's guess.
- Doors, windows, counters and appliances placed on the right wall, in the right order, near the right
  position.
- Photos cross-check each other: each wall's contents read from every photo that shows it; agreement is
  trusted, disagreement is re-asked or shown to the user.
- Every step measurable in the scoring test before it ships.

## Non-goals

- Photogrammetry / true 3D reconstruction from photos (COLMAP etc.): needs 30+ overlapping photos,
  fails on plain walls and glossy fronts, needs server compute the Render plan doesn't have.
- A realistic scanned textured mesh of the room.
- Wall (upper) cabinets, unless the catalog already models them — the builder checks.

## Anti-goals (would make this a failure even if it works)

- Silent guesses. Anything the photos don't agree on is shown as uncertain, never presented as fact.
- Applying anything without the existing review step (`DiffPreview`).
- Paid models. Free OpenRouter models only; a paid model is tried only with the user's approval.

## Constraints

- Free models (`nvidia/nemotron-3.5-super-vl:free`, `inclusionai/ling-3.2-flash:free` as fallback);
  vision calls take 75–115 s each. Long work runs as a job (`src/lib/jobs`), which already survives the
  user leaving the page.
- `LLM_TIMEOUT_MS` stays ≥ 120000.
- Reasoning traces are kept on the job only — never logged, never sent to Sentry.
- Render builds omit dev dependencies; reproduce `NODE_ENV=production` builds before merging dependency
  changes.
- `AGENTS.md`: read `node_modules/next/dist/docs/` before writing Next.js code.
- Commit/push only when the user asks; branch off `main`.

## Approaches considered

1. **Tune the single photo request** (ask for 2 measurements, add a shape choice, also list items).
   Smallest change, but keeps the one-shot request that is failing, and makes it bigger. Rejected as
   the main path; its cheap parts (two measurements, a description) are measured in 1.0.
2. **Guided steps + photos cross-checked by the model** — chosen for Phase 1. The user sets shape and
   size; the model reads each photo separately; code reconciles the readings.
3. **Stronger paid vision model.** Likely helps everything; costs per request; only with approval, and
   only if Phase 1 falls short.
4. **Photogrammetry.** Rejected (see Non-goals).
5. **Phone AR (ARCore) for geometry, AI for labels** — chosen as Phase 2. Most accurate; needs a native
   Android plugin. No LiDAR needed: ARCore works with a normal camera on supported phones (those that
   can install "Google Play Services for AR"); expect ~1–5 cm error over a few metres; weak on blank walls,
   so corner taps beat waiting for wall detection.

The user chose the order: Phase 1 → Phase 2 → Phase 3.

## Phase 1 — Guided steps with cross-checked photos

### 1.0 Measure first

Extend the scoring test before changing the product, so every later step shows its effect.

- `tests/support/room-score.ts`: add an item score. Per wall: the sequence of kinds along it (door,
  window, sink base, dishwasher, range, fridge, base cabinet, tall unit, …) compared with the truth
  (order matches, missing, extra), and position error along the wall in mm. The sample kitchens
  (`tests/support/sample-kitchens.ts`) already contain items, built through `compileCommands`.
- `scripts/eval-extraction.ts`: variants — one measured wall (today), two walls meeting at a corner,
  each plus a shape/room description in the hint, and (once 1.1 exists) the true outline given.
  Record the baseline table under **Results log**.
- Limitation to remember: sample photos are simple renders (`src/lib/plan/room-photo.ts`). Real
  kitchens are harder; the real-kitchen check at the end of Phase 1 is the honest test.

### 1.1 Room shell from the sketch

- The room's outline and wall lengths come from `RoomSketch` (rectangle or tapped corners) plus
  measured walls — what the user enters is exact.
- The current whole-room photo reading stays available as an optional "draft the outline for me"
  start, whose result opens in the sketch editor for correction. *(Builder's call where it sits.)*
- Measuring: ask for two walls that meet at a corner when the user sketches a rectangle; the existing
  "measured in one direction only" warning (`src/lib/llm/extract.ts`) stays.

### 1.2 Photos tagged with walls

- With the outline known, each photo is tagged with the wall(s) it shows, by tapping walls on a small
  plan thumbnail (`PlanThumbnail`). A photo from a corner shows two walls — allow one or two, with
  which is on the left.
- Schema: `Photo` gains an optional wall-id list (today it has `wallHint` as a compass direction and a
  free `label`); older photos without tags still work (the model is asked which walls it sees).
- Guidance: aim for every wall seen in at least two photos (that's what makes cross-checking possible);
  6–8 photos for a typical kitchen (the app's limit is 8). Show which walls are covered once and which not at all.

### 1.3 Read each photo on its own

- One vision request per photo, given: that photo, the walls it is tagged with (length, which corner is
  left/right, neighbouring walls), and the catalog kinds to choose from.
- It returns, per wall, the elements along it from left to right: kind, rough width (mm), rough
  distance from the wall's left corner if a corner is visible, whether each end of the wall is in view,
  and a confidence. Doors and windows are elements too.
- Schema-validated with one retry, like `askWithOneRetry`. Reasoning traces collected as today.
- Runs as one job, photos in sequence (free-model rate limits). Expect several minutes; the job page
  already copes with the user leaving and coming back.

### 1.4 Cross-check and build one proposal

All in plain code, no model:

- For each wall, align the sequences from every photo that shows it (an LCS/diff-style alignment on
  kinds). An element seen in ≥ 2 photos in the same order is **agreed**. Seen once is **single**. Two
  photos disagreeing (different kind in the same slot, different order) is a **conflict**.
- Conflicts: one follow-up request per conflicted wall, with only the photos of that wall, asking it to
  resolve the specific disagreement. Still conflicting → marked uncertain.
- Sizes: snap widths to the catalog's standard widths; fit the run to the wall length (the sum of widths
  plus gaps can't exceed the wall; doors and windows hold their positions). If it can't fit, that wall is
  flagged.
- Output: openings and items as existing commands (`addOpening`, `addItem` with `wall` + `alongMm`,
  `addRun`) compiled through `compileCommands`, as a normal proposal with `baseRevision`, reviewed in
  `DiffPreview`. The reasoning of every request is attached, as now.

### 1.5 Review

- `DiffPreview` shows, per wall: agreed / single / uncertain, and which photos each element came from.
  Uncertain items are drawn differently on the plan. *(Builder's call how.)*
- The existing "How the AI worked this out" stays, one entry per request.

### Phase 1 targets (my proposal; adjust after the baseline)

On the five sample kitchens with the outline given:
- doors and windows: right count on every wall in ≥ 4 of 5, positions within 300 mm;
- items: ≥ 80% in the right order on the right wall, positions within 300 mm;
- then the user's own kitchen, with a hand-drawn true plan, only if the user agrees to its photos
  being used.

## Phase 2 — ARCore measuring, AI labelling

Outline; to be designed in detail when Phase 1 is done.

- A custom Capacitor Android plugin (Kotlin + ARCore SDK; no official Capacitor ARCore plugin exists)
  opening a native camera view. Checks `ArCoreApk.checkAvailability` and falls back to the Phase 1 flow.
- User taps floor corners (hit tests on the detected floor) → outline in mm, flattened onto the floor
  plane → `Room` with measurements marked as from AR. Optional ceiling height. Taps on door/window
  edges place openings exactly.
- Photos captured during the session keep the camera pose and intrinsics. The model returns *what* is
  in each photo with a box in the image; the app casts a ray through the box's base onto the known
  wall plane to get `alongMm`. The model says what; AR says where.
- Open questions for then: AR view library (e.g. SceneView vs raw ARCore + GL), photo/pose schema,
  accuracy check against tape measurements, app size.

## Phase 3 — AR preview

Outline only. The scanned room and the plan share coordinates, so the proposed design can be drawn in
the real room through the camera; chat edits update it. Needs a native renderer (WebXR is not available
in the Android WebView) and 3D models per catalog item — start with the catalog's box sizes, as
`Kitchen3D` / `src/lib/plan/scene3d.ts` do.

## Left to the builder

Where the optional "draft outline" sits; how uncertain items look; the exact element kinds list (from
the catalog); alignment algorithm details; prompt wording (bump `PROMPT_VERSION`).

## Results log

(Record each scoring run: date, model, variant, table.)

### 2026-12-05 — baseline for 1.0 (nemotron-3.5-super-vl:free, ling-3.2-flash:free as fallback; one run each)

Columns: area / short-side error; doors and windows found; **openings** = doors and windows on the right wall
in order / total, and how many of those are within 300 mm; **items** = cabinets and appliances placed / total.
"n/a" = the read room has a different number of walls, so per-wall placement can't be compared.
Extraction places no items today, so items are 0 everywhere — this is the starting point Phase 1 has to move.

**Measure one wall** (today's flow) — 0 of 5 good; 0 of 5 with openings right:

| Kitchen | Sides | Area | Short side | Doors | Openings (placed) | Items |
|---|---|---|---|---|---|---|
| U-shaped | 4/4 | −23.5% | −18.7% | 1/1 | 2/2 (1) | 0/11 |
| Cut-off corner | 4/5 | −12.5% | −16.7% | 1/1 | n/a | n/a |
| Galley | 4/4 | +20% | +20% | 1/2 | 1/2 (0) | 0/8 |
| One-wall | 4/4 | −40% | −16.7% | 1/1 | 2/2 (1) | 0/8 |
| Chimney breast | 4/8 | −27.3% | −21.1% | 1/1 | n/a | n/a |

**Measure two walls meeting at a corner** — 1 of 5 good; 0 of 5 with openings right:

| Kitchen | Sides | Area | Short side | Doors | Openings (placed) | Items |
|---|---|---|---|---|---|---|
| U-shaped | 4/4 | 0% | 0% | 0/1 | 1/2 (1) | 0/11 |
| Cut-off corner | 4/5 | −30% | −33.3% | 1/1 | n/a | n/a |
| Galley | 4/4 | 0% | 0% | 1/2 | 1/2 (1) | 0/8 |
| One-wall | 4/4 | 0% | 0% | 1/1 | 2/2 (1) | 0/8 |
| Chimney breast | 4/8 | −63.7% | −60.5% | 1/1 | n/a | n/a |

**Measure one wall + written description** — 2 of 5 good; 1 of 5 with openings right:

| Kitchen | Sides | Area | Short side | Doors | Openings (placed) | Items |
|---|---|---|---|---|---|---|
| U-shaped | 4/4 | −29.4% | −25% | 1/1 | 2/2 (2) | 0/11 |
| Cut-off corner | 5/5 | −61.7% | −61.1% | 1/1 | 2/2 (1) | 0/6 |
| Galley | 4/4 | −4% | −4% | 2/2 | 2/2 (0) | 0/8 |
| One-wall | 4/4 | −4% | 0% | 1/1 | 2/2 (1) | 0/8 |
| Chimney breast | 8/8 | +28.2% | 0% | 1/1 | 2/2 (1) | 0/6 |

**Measure two walls + description** — run 2026-12-08 with 1.1's width-and-depth fit — 3 of 5 good;
1 of 5 with openings right:

| Kitchen | Sides | Area | Short side | Doors | Openings (placed) | Items |
|---|---|---|---|---|---|---|
| U-shaped | 4/4 | 0% | 0% | 1/1 | 2/2 (2) | 0/11 |
| Cut-off corner | 5/5 | −32.8% | −33.3% | 1/1 | 2/2 (1) | 0/6 |
| Galley | 4/4 | 0% | 0% | 2/2 | 2/2 (0) | 0/8 |
| One-wall | 4/4 | 0% | 0% | 1/1 | 2/2 (1) | 0/8 |
| Chimney breast | 4/8 | −63.7% | −60.5% | 1/1 | n/a | n/a |

Every rectangle is now exact, with every door and window on the right wall. Both misses are the eval's
choice of second wall on the non-rectangles: "the wall to the right" is a 2400 mm part-wall (cut-off
corner) and the 1500 mm chimney side, which the model stretched across the room. In the app after 1.1
the outline comes from the sketch, so the model no longer sets shape or size at all; what it still
gets wrong is *where* along a wall things are (6 of 10 openings within 300 mm), which is 1.3–1.4's job.

What this says:
- A second measured wall fixes the size of rectangles exactly (3 of 3 rectangles at 0%), as expected; it
  can't help a shape the model gets wrong. On the non-rectangles the eval's "wall to the right" was a short
  segment (1500 mm chimney side), which the model stretched to a full side (−60%): measuring two *full*
  walls matters, and the 1.1 sketch makes that moot.
- The description is what fixes **shape**: the cut-off corner and chimney breast came back with the right
  number of walls only when described, and the galley's second door appeared. But one measurement still
  leaves the other direction guessed (−61% on the cut-off corner).
- Openings land on the right wall far more often than they land in the right *place*: 9 of 10 on the
  right wall with a description, but only 5 within 300 mm. Positions along the wall need the per-photo
  readings of 1.3–1.4.
- Supports the 1.1 direction (outline + sizes from the user) plus a description, and keeps the Phase 1
  targets as written.

### 2026-12-08 — 1.3 per-photo readings (nemotron-3.5-super-vl:free; true room given; walls tagged from the camera)

`npm run eval:extract -- --read-photos`: 23 photos, one request each, 37–196 s each; 0 failed (no answer
rejected twice). "In order" = the right kind on the right wall in the right order; "placed" = also within
300 mm. Plain and corner cabinets count as one `cabinets` stretch on both sides.

| Kitchen | Photos | Openings in order (placed) | Items in order (placed) | Extra items |
|---|---|---|---|---|
| U-shaped | 4 | 4/4 (3) | 8/15 (2) | 5 |
| Cut-off corner | 5 | 3/4 (1) | 3/13 (1) | 4 |
| Galley | 4 | 3/4 (1) | 4/9 (1) | 4 |
| One-wall | 4 | 3/3 (0) | 2/9 (1) | 4 |
| Chimney breast | 6 | 3/3 (1) | 8/27 (2) | 7 |
| **All** | 23 | **16/18 (6)**, mean 500 mm off | **25/73 (7)**, mean 845 mm off | 24 |

What this says, for 1.4:
- **Doors and windows are recognised and put on the right wall** (16 of 18) — but their position along
  the wall is poor (mean 0.5 m off). Positions need cross-checking between photos and snapping, not trust.
- **The model never named a sink, range or fridge** on these renders: fridges came back as `tall`, the rest
  as `cabinets`. Partly the renders' fault — a sink or range is drawn as a plain box (`room-photo.ts`), so
  this undersells real photos — but 1.4 should treat `fridge`/`tall` as compatible, and the real-kitchen
  check is the honest test for appliance recognition.
- **Stretches of cabinets are the strongest signal**, and the commonest error is a stretch split or merged
  differently from the truth (24 extras). Alignment in 1.4 should merge adjacent `cabinets` before comparing.
- Positions are only given when a corner is in view; corner shots (two walls) give them more often.

### 2026-12-08 — 1.4 whole proposal (nemotron-3.5-super-vl:free; true room without its doors, windows or units; photos tagged)

`npm run eval:extract -- --propose`: per kitchen, every photo read (1.3), cross-checked, fitted to the walls and
committed, then scored against the truth with cabinets compared as stretches (`scoreProposal`). 23 photos, one
answer rejected once (then fine); **no wall had a disagreement**, so no follow-up requests were made. 6–12 min a kitchen.

| Kitchen | Photos | Openings in order (placed) | Items in order (placed) | Extra items |
|---|---|---|---|---|
| U-shaped | 4 | 2/2 (0) | 5/10 (2) | 1 |
| Cut-off corner | 5 | 1/2 (1), 1 extra | 2/6 (0) | 4 |
| Galley | 4 | 1/2 (0) | 2/8 (1) | 2 |
| One-wall | 4 | 2/2 (0), mean 1275 mm off | 1/6 (0) | 1 |
| Chimney breast | 6 | 2/2 (1) | 2/6 (0) | 7 |
| **All** | 23 | **8/10 (2)**, mean 583 mm off | **12/36 (3)**, mean 762 mm off | 15 |

Targets: every opening right in 4 of 5 kitchens → **0 of 5**; items 80% placed → **8%**.

What this says:
- **Order is about as good as one photo's (≈ ⅓ of items), and positions did not improve.** Most readings give no
  `fromLeftMm` (no corner in view), so the fit packs units from the wall's left end; cross-checking can't fix a
  position nobody gave. Positions need another source: the photo's own geometry (where in the frame each element
  sits, against the walls' known ends) or Phase 2's AR.
- **No disagreements were found** because the photos mostly see different stretches of a wall (one end each); the
  end-hidden rule merges rather than conflicts. The follow-up request is in place but went unused here.
- **The chimney-breast kitchen's walls 2–5 are in no photo**: 6 corner views of an 8-wall room, two walls tagged each.
  The coverage line (1.2) warns the user; the sample photo set is thin for this room.
- Fridges are still read as `tall`; wide tall units become fridges in the fit (≥ 750 mm), which helped on the U-shape.

