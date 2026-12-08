/**
 * npm run eval:extract [-- <words from a kitchen's name>] [--measure none|one|two] [--describe] [--save <dir>] [--photos-only]
 * npm run eval:extract -- --read-photos [<words>] [--describe]
 * npm run eval:extract -- --propose [<words>] [--describe]
 *
 * How well does the configured vision model read a room from photos? Renders
 * photos of each sample kitchen (whose true room is known), runs the same
 * extraction the app runs, and prints how far the answer is from the truth.
 * Calls the real model in .env.local: one request per kitchen (two if the
 * first answer is rejected). With --save <dir> --photos-only it only writes the
 * sample photos and calls nothing.
 *
 * --read-photos: instead, read each photo on its own (step 1.3) with the true
 * room given and the walls each photo shows tagged, and score what it says is
 * along each wall against the truth. One request per photo.
 *
 * --propose: the whole of step 1.4 — the true room without its doors, windows
 * or units, its photos tagged, read and cross-checked into one proposal
 * (`readRoom`), committed and scored against the truth. One request per photo,
 * plus one per wall the photos disagree on.
 *
 * --measure: how many walls the user measured (default one; two = two walls
 * meeting at a corner). --describe: also pass a written description of the
 * room as the hint, as a user might type it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCatalog } from '../src/lib/catalog/loader';
import { extractRoom, providerFromEnv, readPhotoWalls, readRoom, type LLMProvider } from '../src/lib/llm';
import { commitRevision } from '../src/lib/plan/diff';
import type { Catalog } from '../src/lib/catalog/loader';
import { distance, type Point } from '../src/lib/plan/geometry';
import { cornerViews, visibleWalls } from '../src/lib/plan/room-photo';
import type { Photo, Project } from '../src/lib/plan/schemas';
import { addPlacement, scoreLayout, scoreProposal, scoreReading, scoreRoom, type LayoutScore, type PlacementScore, type RoomScore } from '../tests/support/room-score';
import { SHAPED_KITCHENS, type KitchenExample } from '../tests/support/sample-kitchens';
import { buildExample, photoJpeg } from '../tests/support/sample-photos';

/** The app asks for 3–6 photos; more corners than that are thinned out evenly. */
const MOST_PHOTOS = 6;

function thin<T>(all: T[], most: number): T[] {
  if (all.length <= most) return all;
  return Array.from({ length: most }, (_, i) => all[Math.floor((i * all.length) / most)]);
}

/** The wall the user would measure: the one with a window, else the one with a door, else the first. */
function wallToMeasure(truth: Project): { index: number; description: string } {
  const { walls, openings } = truth.room;
  // Only a wall that can't be mistaken for another: "the wall with the window" needs there to be one.
  for (const kind of ['window', 'door'] as const) {
    const withIt = openings.filter((o) => o.kind === kind);
    const wallIds = new Set(withIt.map((o) => o.wallId));
    if (wallIds.size === 1) return { index: walls.findIndex((w) => wallIds.has(w.id)), description: `the wall with the ${kind}` };
  }
  const poly = truth.room.polygon as Point[];
  const lengths = poly.map((p, i) => distance(p, poly[(i + 1) % poly.length]));
  return { index: lengths.indexOf(Math.max(...lengths)), description: 'the longest wall' };
}

const fmt = (p: PlacementScore) => `${p.inOrder}/${p.want} in order, ${p.placed} placed${p.meanErrorMm === null ? '' : ` (mean ${p.meanErrorMm} mm off)`}${p.extra ? `, ${p.extra} extra` : ''}`;

/** Step 1.3: read each sample photo on its own, with its walls tagged and the true room given, and score it. */
async function readPhotos(kitchens: KitchenExample[], provider: LLMProvider, catalog: Catalog, describe: boolean): Promise<void> {
  const all: Array<{ openings: PlacementScore; items: PlacementScore }> = [];
  let failed = 0;
  for (const example of kitchens) {
    const truth = buildExample(example, catalog);
    const cameras = thin(cornerViews(truth), MOST_PHOTOS);
    const scores: typeof all = [];
    console.log(`
${example.name}: ${cameras.length} photos`);
    for (const [i, camera] of cameras.entries()) {
      const spans = visibleWalls(truth, camera).slice(0, 2);
      const label = spans.map((s) => `wall ${truth.room.walls.findIndex((w) => w.id === s.wallId) + 1}`).join(' + ');
      if (spans.length === 0) {
        console.log(`  photo ${i + 1}: sees no wall, skipped`);
        continue;
      }
      const photo: Photo = { id: `p${i}`, path: `photos/p${i}.jpg`, width: 1024, height: 768, walls: spans.map((s) => s.wallId) };
      const started = Date.now();
      try {
        const reading = await readPhotoWalls({
          project: { ...truth, items: [], photos: [photo] },
          photo,
          bytes: await photoJpeg(truth, camera),
          provider,
          hint: describe ? example.description : undefined,
        });
        const score = scoreReading(truth, reading, spans, catalog);
        scores.push(score);
        const said = reading.walls.map((w) => `[${w.elements.map((e) => e.kind).join(', ')}]`).join(' ');
        console.log(`  photo ${i + 1} (${label}) ${((Date.now() - started) / 1000).toFixed(0)} s: openings ${fmt(score.openings)}; items ${fmt(score.items)}`);
        console.log(`      read: ${said}`);
      } catch (err) {
        failed += 1;
        console.log(`  photo ${i + 1} (${label}) FAILED: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      }
    }
    if (scores.length) {
      console.log(`  ${example.name} total: openings ${fmt(addPlacement(scores.map((s) => s.openings)))}; items ${fmt(addPlacement(scores.map((s) => s.items)))}`);
    }
    all.push(...scores);
  }
  console.log(`
All photos (${all.length} read, ${failed} failed):`);
  console.log(`  openings ${fmt(addPlacement(all.map((s) => s.openings)))}`);
  console.log(`  items    ${fmt(addPlacement(all.map((s) => s.items)))}`);
}

/** Step 1.4: read every photo of each kitchen into one proposal on the true room, and score it. */
async function propose(kitchens: KitchenExample[], provider: LLMProvider, catalog: Catalog, describe: boolean): Promise<void> {
  const all: Array<{ openings: PlacementScore; items: PlacementScore }> = [];
  let good = 0;
  for (const example of kitchens) {
    const truth = buildExample(example, catalog);
    const cameras = thin(cornerViews(truth), MOST_PHOTOS).filter((c) => visibleWalls(truth, c).length > 0);
    const bytes = new Map<string, Buffer>();
    const photos: Photo[] = [];
    for (const [i, camera] of cameras.entries()) {
      const id = `p${i}`;
      photos.push({ id, path: `photos/${id}.jpg`, width: 1024, height: 768, walls: visibleWalls(truth, camera).slice(0, 2).map((s) => s.wallId) });
      bytes.set(id, await photoJpeg(truth, camera));
    }
    const start = { ...truth, room: { ...truth.room, openings: [] }, items: [], photos, revision: 1 };
    const started = Date.now();
    console.log(`
${example.name}: ${photos.length} photos`);
    try {
      const result = await readRoom({ project: start, catalog, provider, readPhoto: async (p) => bytes.get(p.id)!, hint: describe ? example.description : undefined });
      const got = commitRevision(start, result.patch, { baseRevision: result.baseRevision, source: 'llm', summary: result.summary });
      const score = scoreProposal(truth, got, catalog);
      all.push(score);
      if (score.openingsGood) good += 1;
      console.log(`  ${((Date.now() - started) / 1000).toFixed(0)} s: openings ${fmt(score.openings)}${score.openingsGood ? ' (all right)' : ''}; items ${fmt(score.items)}`);
      for (const [i, w] of result.report.entries()) {
        if (w.elements.length) console.log(`      wall ${i + 1}: ${w.elements.map((e) => `${e.kind}${e.status === 'agreed' ? '' : `(${e.status})`}`).join(', ')}`);
      }
      for (const warning of result.warnings) console.log(`      ! ${warning}`);
    } catch (err) {
      console.log(`  FAILED: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    }
  }
  const items = addPlacement(all.map((s) => s.items));
  console.log(`
All kitchens (${all.length} proposed of ${kitchens.length}):`);
  console.log(`  openings ${fmt(addPlacement(all.map((s) => s.openings)))}; every opening right in ${good} of ${kitchens.length} (target: 4 of 5)`);
  console.log(`  items    ${fmt(items)}; ${items.want ? Math.round((100 * items.placed) / items.want) : 0}% placed (target: 80%)`);
}

function layoutColumns(layout: LayoutScore | undefined): string {
  if (!layout?.comparable || !layout.openings || !layout.items) return 'layout n/a';
  const o = layout.openings;
  return `openings ${o.inOrder}/${o.want} placed ${o.placed}  items ${layout.items.placed}/${layout.items.want}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const photosOnly = args.includes('--photos-only');
  const describe = args.includes('--describe');
  const valueOf = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const saveDir = valueOf('--save');
  const measure = valueOf('--measure') ?? 'one';
  if (!['none', 'one', 'two'].includes(measure)) throw new Error(`--measure must be none, one or two, not "${measure}"`);
  const takesValue = new Set(['--save', '--measure']);
  const words = args.filter((a, i) => !a.startsWith('--') && !takesValue.has(args[i - 1])).map((w) => w.toLowerCase());
  const kitchens = SHAPED_KITCHENS.filter((k) => words.every((w) => k.name.toLowerCase().includes(w)));
  if (kitchens.length === 0) throw new Error(`no sample kitchen matches "${words.join(' ')}"`);

  const catalog = loadCatalog();
  const provider = photosOnly ? undefined : providerFromEnv({ onCall: (call) => console.log(`    model call: ${JSON.stringify(call)}`) });
  const rows: Array<{ name: string; seconds: number; score?: RoomScore; layout?: LayoutScore; error?: string }> = [];
  if (provider && args.includes('--read-photos')) {
    console.log(`read photos: describe=${describe ? 'yes' : 'no'}, model=${process.env.LLM_VISION_MODEL ?? process.env.LLM_MODEL ?? '(default)'}`);
    return readPhotos(kitchens, provider, catalog, describe);
  }
  if (provider && args.includes('--propose')) {
    console.log(`propose: describe=${describe ? 'yes' : 'no'}, model=${process.env.LLM_VISION_MODEL ?? process.env.LLM_MODEL ?? '(default)'}`);
    return propose(kitchens, provider, catalog, describe);
  }
  if (provider) console.log(`variant: measure=${measure} describe=${describe ? 'yes' : 'no'}, model=${process.env.LLM_VISION_MODEL ?? process.env.LLM_MODEL ?? '(default)'}`);

  for (const example of kitchens) {
    const truth = buildExample(example, catalog);
    const jpegs = await Promise.all(thin(cornerViews(truth), MOST_PHOTOS).map((camera) => photoJpeg(truth, camera)));
    const photos: Photo[] = jpegs.map((_, i) => ({ id: `p${i}`, path: `photos/p${i}.jpg`, width: 1024, height: 768 }));
    if (saveDir) {
      mkdirSync(saveDir, { recursive: true });
      jpegs.forEach((jpeg, i) => writeFileSync(join(saveDir, `${example.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i + 1}.jpg`), jpeg));
    }
    if (!provider) {
      console.log(`${example.name}: ${photos.length} photos${saveDir ? ` saved to ${saveDir}` : ' (pass --save <dir> to keep them)'}`);
      continue;
    }
    const wall = wallToMeasure(truth);
    const poly = truth.room.polygon as Point[];
    const lengthOf = (i: number) => Math.round(distance(poly[i % poly.length], poly[(i + 1) % poly.length]));
    const measurements = [
      { description: wall.description, lengthMm: lengthOf(wall.index) },
      // Walls run clockwise, so the next one is on the right as you face this one from inside: the two meet at a corner.
      { description: `the wall to the right of ${wall.description}`, lengthMm: lengthOf(wall.index + 1) },
    ].slice(0, { none: 0, one: 1, two: 2 }[measure]);
    const hint = describe ? example.description : undefined;

    console.log(`\n${example.name}: ${photos.length} photos${measurements.length ? `, ${measurements.map((m) => `${m.description} = ${m.lengthMm} mm`).join(', ')}` : ', nothing measured'}${hint ? `; described as "${hint}"` : ''}`);
    const started = Date.now();
    try {
      // An empty room of the same kind, as a new project has before its photos are read.
      const blank: Project = { ...truth, items: [], photos, room: { ...truth.room, polygon: [[0, 0], [3000, 0], [3000, 3000], [0, 3000]], walls: truth.room.walls.slice(0, 4), openings: [] } };
      const result = await extractRoom({ project: blank, provider, measurements, hint, readPhoto: async (photo) => jpegs[photos.indexOf(photo)] });
      const score = scoreRoom(truth.room, result.room);
      // Extraction places no items today; scoring the read room with none says so honestly.
      const layout = scoreLayout(truth, { ...blank, room: result.room, items: [] }, catalog);
      rows.push({ name: example.name, seconds: (Date.now() - started) / 1000, score, layout });
      console.log(`    confidence ${result.confidence}; notes: ${result.notes}`);
      console.log(`    outline: ${JSON.stringify(result.room.polygon.map(([x, y]) => [Math.round(x), Math.round(y)]))}`);
      for (const w of result.warnings) console.log(`    warning: ${w}`);
    } catch (err) {
      rows.push({ name: example.name, seconds: (Date.now() - started) / 1000, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
    }
  }

  if (photosOnly) return;
  const signed = (n: number) => `${n > 0 ? '+' : ''}${n}%`;
  console.log('\nResult (sizes are the error against the true room)');
  for (const row of rows) {
    const s = row.score;
    const detail = s
      ? `${s.good ? 'GOOD' : 'OFF '}  sides ${s.sides.got}/${s.sides.want}  area ${signed(s.areaErrorPct)}  long side ${signed(s.longSideErrorPct)}  short side ${signed(s.shortSideErrorPct)}  doors ${s.doors.got}/${s.doors.want}  windows ${s.windows.got}/${s.windows.want}  ${layoutColumns(row.layout)}`
      : `FAILED  ${row.error}`;
    console.log(`  ${row.name.padEnd(32)} ${row.seconds.toFixed(0).padStart(4)} s  ${detail}`);
  }
  console.log(`\n${rows.filter((r) => r.score?.good).length} of ${rows.length} good; ${rows.filter((r) => r.layout?.openingsGood).length} of ${rows.length} with doors and windows on the right walls, placed within 300 mm.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
