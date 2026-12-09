import { describe, it, expect } from 'vitest';
import { parsePhotoReview, reviewCounts, uncertainIds, type ReviewElement, type ReviewWall } from './photo-review';

const row = (over: Partial<ReviewElement>): ReviewElement => ({
  kind: 'sink',
  status: 'agreed',
  photoIds: ['p1'],
  ids: ['x'],
  placed: 'guessed',
  outcome: 'added',
  ...over,
});
const wall = (elements: ReviewElement[]): ReviewWall => ({ wallId: 'a', photoIds: ['p1', 'p2'], elements });

describe('parsePhotoReview', () => {
  it('returns the walls of a valid review', () => {
    const review = [wall([row({}), row({ kind: 'door', status: 'single', placed: 'seen' })])];
    expect(parsePhotoReview(JSON.parse(JSON.stringify(review)))).toEqual(review);
  });

  it('returns nothing for a missing, malformed or 1.4-shaped report', () => {
    expect(parsePhotoReview(undefined)).toBeUndefined();
    expect(parsePhotoReview('x')).toBeUndefined();
    expect(parsePhotoReview([{ wallId: 'a', photoIds: ['p1'], elements: [{ kind: 'sink', status: 'agreed', photoIds: ['p1'] }] }])).toBeUndefined();
  });
});

describe('reviewCounts', () => {
  it('counts statuses, and guessed places only for what was added', () => {
    const review = [
      wall([
        row({ status: 'agreed' }),
        row({ status: 'single', placed: 'seen' }),
        row({ status: 'uncertain' }),
        row({ status: 'uncertain', outcome: 'left-out', ids: [] }),
      ]),
      wall([row({ kind: 'window', status: 'agreed', outcome: 'already', placed: 'seen' })]),
    ];
    expect(reviewCounts(review)).toEqual({ agreed: 2, single: 1, uncertain: 2, guessed: 2 });
  });
});

describe('uncertainIds', () => {
  it('collects the ids of uncertain elements only', () => {
    const review = [wall([row({ kind: 'cabinets', status: 'uncertain', ids: ['a', 'b'] }), row({ status: 'single', ids: ['c'] })])];
    expect([...uncertainIds(review)].sort()).toEqual(['a', 'b']);
  });
});
