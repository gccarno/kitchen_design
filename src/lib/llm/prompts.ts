/**
 * Prompt builders for LLM interactions. Each function returns `{ system, user }`
 * so callers can construct their provider request. Prompts are versioned via
 * the `PROMPT_VERSION` constant, which is embedded in the system prompt.
 */

import type { ReferenceObject } from '../plan/schemas';
import type { ReadKind } from './schemas';

export const PROMPT_VERSION = '1.4.0';

export interface ExtractPromptPhoto {
  /** 0-based position in the attached images. */
  index: number;
  /** Size of the image as SENT to the model (after downscaling). */
  width: number;
  height: number;
  wallHint?: 'north' | 'east' | 'south' | 'west' | 'unknown';
  /** The user's words for what the photo shows, e.g. "sink wall". */
  label?: string;
  /** Reference object with `pixelBox` already mapped to the sent image's pixels. */
  reference?: ReferenceObject;
}

export interface ExtractPromptInput {
  photos: ExtractPromptPhoto[];
  /** Tape-measured walls, described in the user's words. */
  measurements: Array<{ description: string; lengthMm: number }>;
  /** Optional free-form hint (e.g. "galley kitchen, the fridge is by the door"). */
  hint?: string;
}

/**
 * Build the prompt that asks the vision LLM for a room outline.
 *
 * Design rules (intentional):
 *  - Always millimetres, and the exact response shape.
 *  - Measured walls are the scale; the server rescales to them afterwards,
 *    so the model's job is mainly the SHAPE and PROPORTIONS, plus saying
 *    which edge each measurement belongs to.
 *  - Reference objects are only a secondary hint (a single photo's scale
 *    is valid only at the object's depth).
 *  - Uncertainty goes into `confidence` and `notes`, never silent guesses.
 */
export function buildExtractRoomPrompt(input: ExtractPromptInput): { system: string; user: string } {
  const system = [
    `You are a room-outline extractor for a kitchen design app. (prompt v${PROMPT_VERSION})`,
    '',
    'You will be given photos of one room. Produce the floor outline as seen from above, in millimetres, as a single JSON object.',
    '',
    'Scale:',
    '- The user tape-measured some walls. Those lengths are exact: use them as the scale. After you answer, the app rescales your outline so every measured wall matches its measurement, so getting the SHAPE and PROPORTIONS right matters most.',
    '- A reference object (credit card, sheet of paper, coin) may be boxed in some photos. It is only a secondary hint: its scale holds at its own distance from the camera, not across the room.',
    '',
    'Return this exact shape:',
    '{',
    '  "confidence": <number 0..1, how sure you are>,',
    '  "polygonMm": [[x0,y0], [x1,y1], ...],   // >= 3 vertices, tracing the perimeter',
    '  "walls": [{"thicknessMm": 120}, ...],   // exactly one per polygon edge',
    '  "openings": [{"wallIdx": k, "kind": "door"|"window"|"pass_through", "positionMm": <mm along wall>, "widthMm": <mm>, "heightMm": <mm>}, ...],',
    '  "measuredWalls": [k, ...],              // for each measurement, in order, the wall index it measures',
    '  "notes": "<free-form caveats, e.g. assumed depth, occluded corner>"',
    '}',
    '',
    'Rules:',
    '- All distances are in MILLIMETRES. Do not return inches.',
    '- polygonMm is closed implicitly: do not repeat the first vertex at the end.',
    '- walls[i] is the edge from polygonMm[i] to polygonMm[i+1] (the last wall closes back to vertex 0). Return exactly N walls for N vertices.',
    '- openings[].wallIdx references a wall index (0..N-1). positionMm is measured along the wall from its start vertex; positionMm + widthMm must not exceed the wall length.',
    '- measuredWalls[j] is the wall index (0..N-1) that measurement j describes. Use the descriptions and the photos to match them.',
    '- If you cannot see part of the room clearly, give your best guess, lower confidence, and say so in notes.',
    '- Return ONLY the JSON object. No prose, no markdown fences.',
  ].join('\n');

  const n = input.photos.length;
  const lines: string[] = [`Attached: ${n === 1 ? '1 photo' : `${n} photos`}, in this order.`];
  for (const p of input.photos) {
    const details: string[] = [];
    if (p.label) details.push(`the user says it shows ${JSON.stringify(p.label)}`);
    if (p.wallHint && p.wallHint !== 'unknown') details.push(`faces the ${p.wallHint} wall`);
    if (p.reference) {
      const r = p.reference;
      details.push(`a ${r.kind} is boxed at [${r.pixelBox.join(', ')}] px; the box spans its ${r.side} edge, which is ${r.knownSizeMm} mm`);
    }
    const line = `- Photo ${p.index + 1} (${p.width}×${p.height} px)${details.length ? `: ${details.join('; ')}` : ''}`;
    lines.push(line);
  }

  lines.push('');
  if (input.measurements.length === 0) {
    lines.push(
      'There are no measured walls: estimate sizes from the photos, and lower your confidence. measuredWalls must be [].',
      'Scale from things of standard size that you can see: a kitchen counter is about 900 mm high, a base cabinet about 600 mm deep, a dishwasher about 600 mm wide, a range 600 to 760 mm wide, an interior door about 2030 mm high and 810 to 910 mm wide, a refrigerator about 1800 mm tall. Say in "notes" which ones you used.'
    );
  } else {
    lines.push('Measured walls:');
    input.measurements.forEach((m, i) => lines.push(`- Measurement ${i + 1}: "${m.description}" = ${m.lengthMm} mm`));
    lines.push(`measuredWalls must have exactly ${input.measurements.length} entries, in the order above.`);
  }
  if (input.hint) lines.push('', `User hint: ${input.hint}`);

  return { system, user: lines.join('\n') };
}

export const REFINE_PROMPT_VERSION = '1.2.0';

export interface RefinePromptInput {
  /** From describePlanForLLM. */
  planText: string;
  /** From describeCatalogForLLM. */
  catalogText: string;
  message: string;
  /** Recent chat turns, oldest first. */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

/**
 * Build the prompt that turns a chat request into plan-edit commands.
 * Design rules: the model names things only by refs from the plan text, uses
 * wall + alongMm for anything against a wall (the server does the geometry),
 * and says so in `reply` instead of guessing when a request is unclear.
 * Whole layouts use `addRun` (one per wall): the server packs each run
 * around doors, windows, corners, and existing items.
 */
export function buildRefinePrompt(input: RefinePromptInput): { system: string; user: string } {
  const system = [
    `You edit kitchen floor plans for a design app. (refine prompt v${REFINE_PROMPT_VERSION})`,
    '',
    'You receive the current plan and a request. Reply with ONE JSON object:',
    '{',
    '  "commands": [ ...zero or more commands, applied in order... ],',
    '  "summary": "<one short line describing the change, e.g. Move the fridge to the north wall>",',
    '  "reply": "<a short message to the user: what you did, or a question / why you could not>"',
    '}',
    '',
    'Commands (exact shapes):',
    '- {"type":"addItem","catalogId":"<catalog id>","wall":"w1","alongMm":1200}   // against a wall; alongMm = item centre measured from the wall start corner (omit for the middle)',
    '- {"type":"addItem","catalogId":"<catalog id>","x":1500,"y":2000,"rotationDeg":0}   // free-standing (islands, tables)',
    '- {"type":"addRun","wall":"w1","items":["<catalog id>","<catalog id>",...],"from":"start"|"end"|"centre"}   // a row of items along a wall, listed from its start corner to its end; the app packs them back to back, skipping doors (and windows, for wall cabinets and tall items) and keeping clear of other runs; "from" = which corner the row is pushed against (default start)',
    '- {"type":"moveItem","item":"i1","wall":"w2"}   // or add "alongMm", or use "x"/"y" instead of "wall"',
    '- {"type":"rotateItem","item":"i1","rotationDeg":90}   // absolute; 0 = front faces south',
    '- {"type":"removeItem","item":"i1"}',
    '- {"type":"addOpening","wall":"w3","kind":"door"|"window"|"pass_through","alongMm":1500,"widthMm":900}',
    '- {"type":"removeOpening","opening":"o1"}',
    '- {"type":"setWallThickness","wall":"w2","thicknessMm":150}',
    '- {"type":"renameProject","name":"..."}',
    '- {"type":"setFinishes","cabinetColor":"white","doorStyle":"shaker","countertop":"quartz"}   // the kitchen\'s look; every field is optional, left out = unchanged. cabinetColor: Natural wood, White, Light grey, Sage green, Navy, Charcoal, or a #rrggbb code; doorStyle: slab, shaker, glass; countertop: laminate, butcher-block, quartz, granite',
    '',
    'Rules:',
    '- Refer to walls, openings, and items ONLY by the refs in the plan (w1, o1, i1, ...). Use catalog ids ONLY from the catalog list.',
    '- For anything against a wall (cabinets, appliances, sinks), use "wall" (+ optional "alongMm"): the app places the item flush against that wall, facing into the room.',
    '- Match compass words ("north wall") and descriptions ("the fridge") to the refs using the plan text.',
    '- All distances are millimetres.',
    '- Do only what was asked. Do not add, move, or remove anything else.',
    '',
    'Layouts (e.g. "design an L-shaped kitchen"):',
    '- Use one addRun per wall: L-shape = two walls meeting at a corner, U-shape = three walls, galley = two opposite walls, one-wall = one. Prefer walls without doors.',
    '- Include a sink base, a range, a fridge, and a dishwasher (next to the sink) unless the user says otherwise; fill the rest of each run with base cabinets (base-…), leaving counter space (at least one base cabinet) beside the range and the sink.',
    '- Keep the sink, range, and fridge in a work triangle (each 1200–2700 mm apart). Put the sink under a window if there is one; never the range. Put the fridge at the end of a run, not in the middle.',
    '- Optionally add wall cabinets (wall-…) and a range hood with a second addRun on the same wall with the same "from" as the base run; they go above base cabinets automatically. Give them the same widths, in the same order, as the base run below (a hood of the same width as the range, in its place, nothing over the fridge) so the hood lands above the range.',
    '- A run must fit: add up its widths. Budget the wall length minus doors, minus about 600 mm for each corner a run on the neighbouring wall already uses (in an L, the second run loses 600 mm at the shared corner). Prefer fewer, wider cabinets and leave a little spare.',
    '- Islands and tables are free-standing: addItem with x/y, keeping about 1000 mm clear from the runs.',
    '- If the room already has items, keep them and design around them, unless the user asks to start over (then removeItem them first).',
    '',
    '- If the request is a question, unclear, or impossible with these commands, return "commands": [] and explain in "reply".',
    '- Return ONLY the JSON object. No prose, no markdown fences.',
  ].join('\n');

  const turns = (input.history ?? []).map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`);
  const user = [
    'Current plan:',
    input.planText,
    '',
    'Catalog (id: name, width × depth × height, mount):',
    input.catalogText,
    ...(turns.length ? ['', 'Recent conversation:', ...turns] : []),
    '',
    `Request: ${input.message}`,
  ].join('\n');

  return { system, user };
}

// --- Reading one photo (room-from-photos step 1.3), and settling disagreements (1.4) ---

export const READ_PROMPT_VERSION = '1.1.0';

export interface ReadPromptWall {
  /** 1-based, the room's wall order. */
  number: number;
  lengthMm: number;
  /** Where the wall is in the photo: the user tagged it, or 'unknown' for an untagged photo. */
  position: 'left' | 'right' | 'only' | 'unknown';
  leftNeighbour: number;
  rightNeighbour: number;
}

/** The read prompts' shared rules and answer shape, after a paragraph saying what is given. */
function readSystemPrompt(task: string): string {
  return [
    `You read kitchen photos for a kitchen design app. (read prompt v${READ_PROMPT_VERSION})`,
    '',
    task,
    '',
    'Kinds:',
    '- "door", "window": openings in the wall.',
    '- "sink", "dishwasher", "range" (cooker, hob, stove or oven under a counter), "fridge": each one on its own.',
    '- "tall": a tall cupboard or oven housing reaching above the counter.',
    '- "cabinets": a stretch of plain base cabinets or counter between other things, as ONE element with its total width. Corner units count as cabinets.',
    'Leave out islands, tables, chairs, wall cupboards and things hanging above the counter.',
    '',
    'Sizes and places:',
    '- widthMm: your best estimate. Standard widths help: cabinets come in 300, 400, 450, 600, 800, 900 mm; dishwashers 450 or 600; ranges 600, 760 or 900; fridges 600 to 910; doors about 800 to 900.',
    '- fromLeftMm: the element\'s left edge, measured from the wall\'s left corner, only when that corner is in the photo. Otherwise null.',
    '- leftEndVisible / rightEndVisible: whether each end of the wall is in the photo.',
    '- Only list what you can see. Do not guess what is outside the photo. Put doubts in confidence (0..1, per element and overall) and notes.',
    '',
    'Return this exact JSON shape and nothing else:',
    '{',
    '  "confidence": <0..1>,',
    '  "walls": [{"wall": <number>, "leftEndVisible": true|false, "rightEndVisible": true|false,',
    '             "elements": [{"kind": "...", "widthMm": <mm>, "fromLeftMm": <mm or null>, "confidence": <0..1>}, ...]}, ...],',
    '  "notes": "<short>"',
    '}',
  ].join('\n');
}

const describeWall = (w: ReadPromptWall) => {
  const where = w.position === 'left' ? 'on the left of the photo' : w.position === 'right' ? 'on the right of the photo' : w.position === 'only' ? 'filling the photo' : '';
  return `- Wall ${w.number}: ${Math.round(w.lengthMm)} mm long${where ? `, ${where}` : ''}; Wall ${w.leftNeighbour} meets its left end and Wall ${w.rightNeighbour} its right end.`;
};

/**
 * Ask for what stands along each wall a photo shows, in order. The room's
 * outline and sizes are already known, so the model only says *what* is where.
 */
export function buildReadPhotoPrompt(input: { walls: ReadPromptWall[]; tagged: boolean; hint?: string }): { system: string; user: string } {
  const system = readSystemPrompt(
    'The room has already been measured. You are given one photo and the walls it shows. For each wall, list what stands against it, in order from its LEFT end to its RIGHT end, as you see it standing in the room facing that wall (the photo\'s left is the wall\'s left).'
  );
  const lines = input.tagged
    ? ['This photo shows these walls:', ...input.walls.map(describeWall), '', 'List every one of them.']
    : ['The room\'s walls:', ...input.walls.map(describeWall), '', 'Say which one or two of these walls the photo shows, and list only those.'];
  if (input.hint) lines.push('', `What the user says about the room: ${input.hint}`);
  return { system, user: lines.join('\n') };
}

const KIND_NAME: Record<ReadKind, string> = {
  door: 'a door',
  window: 'a window',
  sink: 'a sink',
  dishwasher: 'a dishwasher',
  range: 'a range',
  fridge: 'a fridge',
  tall: 'a tall unit',
  cabinets: 'cabinets',
};
const theKind = (k: ReadKind) => (k === 'cabinets' ? 'the cabinets' : `the ${KIND_NAME[k].replace(/^an? /, '')}`);
const listKinds = (ks: ReadKind[]) => (ks.length ? ks.map((k) => KIND_NAME[k]).join(' then ') : 'nothing');

/**
 * Ask about one wall that several photos disagree on: all its photos at once,
 * what they agreed on, and each disagreement, for the whole wall again.
 */
export function buildResolveWallPrompt(input: {
  wall: ReadPromptWall;
  photoCount: number;
  agreed: ReadKind[];
  conflicts: Array<{ between: [ReadKind | null, ReadKind | null]; sides: Array<{ photos: number[]; kinds: ReadKind[] }> }>;
  hint?: string;
}): { system: string; user: string } {
  const system = readSystemPrompt(
    'The room has already been measured. You are given several photos of ONE wall, taken from different places, that were read differently. Look at all of them together and list what stands against the wall, in order from its LEFT end to its RIGHT end, as you see it standing in the room facing that wall. Answer for this one wall only.'
  );
  const photos = (ns: number[]) => (ns.length === 1 ? `photo ${ns[0]}` : `photos ${ns.join(' and ')}`);
  const disagreements = input.conflicts.map(({ between: [before, after], sides }) => {
    const from = before ? theKind(before) : 'the left end of the wall';
    const to = after ? theKind(after) : 'the right end of the wall';
    const said = sides.map((s) => `${photos(s.photos)} ${s.photos.length === 1 ? 'shows' : 'show'} ${listKinds(s.kinds)}`).join(' and ');
    return `- Between ${from} and ${to}, ${said}.`;
  });
  const lines = [
    `There are ${input.photoCount} photos of this wall:`,
    describeWall(input.wall),
    '',
    `The photos agree on these, left to right: ${input.agreed.length ? input.agreed.join(', ') : 'nothing yet'}.`,
    'They disagree here:',
    ...disagreements,
    '',
    'Look again and list the whole wall, left to right, once.',
  ];
  if (input.hint) lines.push('', `What the user says about the room: ${input.hint}`);
  return { system, user: lines.join('\n') };
}
