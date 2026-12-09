/**
 * What a photo reading found along each wall (room-from-photos step 1.5): for
 * every element, whether the photos agree on it, which photos showed it, what
 * it became in the proposed plan and whether its place was seen or guessed.
 * Shared by the server (which builds it) and the review (which shows it).
 */
import { z } from 'zod';
import { READ_KINDS, type ReadKind } from '../llm/schemas';

export type ReviewStatus = 'agreed' | 'single' | 'uncertain';
/** added: new in the proposal; already: matched to an opening the room has; left-out: didn't fit or couldn't be placed. */
export type ReviewOutcome = 'added' | 'already' | 'left-out';

export interface ReviewElement {
  kind: ReadKind;
  status: ReviewStatus;
  photoIds: string[];
  /** Ids in the proposed plan: new items/openings, or the existing opening matched. Empty when left out. */
  ids: string[];
  /** seen: a photo gave its place along the wall (or it was already there); guessed: packed by the fit. */
  placed: 'seen' | 'guessed';
  outcome: ReviewOutcome;
}

export interface ReviewWall {
  wallId: string;
  photoIds: string[];
  elements: ReviewElement[];
}

const ReviewSchema = z.array(
  z.object({
    wallId: z.string(),
    photoIds: z.array(z.string()),
    elements: z.array(
      z.object({
        kind: z.enum(READ_KINDS),
        status: z.enum(['agreed', 'single', 'uncertain']),
        photoIds: z.array(z.string()),
        ids: z.array(z.string()),
        placed: z.enum(['seen', 'guessed']),
        outcome: z.enum(['added', 'already', 'left-out']),
      })
    ),
  })
);

/** The review in a job's result, or undefined when it is missing or from an older shape. */
export function parsePhotoReview(value: unknown): ReviewWall[] | undefined {
  const parsed = ReviewSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function reviewCounts(walls: ReviewWall[]): { agreed: number; single: number; uncertain: number; guessed: number } {
  const counts = { agreed: 0, single: 0, uncertain: 0, guessed: 0 };
  for (const e of walls.flatMap((w) => w.elements)) {
    counts[e.status]++;
    if (e.outcome === 'added' && e.placed === 'guessed') counts.guessed++;
  }
  return counts;
}

/** The plan ids of everything the photos disagree on. */
export function uncertainIds(walls: ReviewWall[]): Set<string> {
  return new Set(walls.flatMap((w) => w.elements.filter((e) => e.status === 'uncertain').flatMap((e) => e.ids)));
}
