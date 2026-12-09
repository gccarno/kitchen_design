import { render, screen, within } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import React from 'react';
import type { ReviewElement, ReviewWall } from '@/lib/plan/photo-review';
import type { Photo, Room } from '@/lib/plan/schemas';
import PhotoReviewList from './PhotoReviewList';

const photo = (id: string): Photo => ({ id, path: `photos/${id}.jpg`, width: 64, height: 48 });
const PHOTOS = [photo('p1'), photo('p2'), photo('p3')];
const ROOM: Room = {
  polygon: [
    [0, 0],
    [3000, 0],
    [3000, 4000],
    [0, 4000],
  ],
  walls: ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 })),
  openings: [],
};
const row = (over: Partial<ReviewElement>): ReviewElement => ({
  kind: 'sink',
  status: 'agreed',
  photoIds: ['p1', 'p3'],
  ids: ['x'],
  placed: 'seen',
  outcome: 'added',
  ...over,
});
const REVIEW: ReviewWall[] = [
  { wallId: 'a', photoIds: ['p1', 'p2'], elements: [row({ kind: 'door' }), row({ kind: 'dishwasher', status: 'single', photoIds: ['p2'], placed: 'guessed' })] },
  { wallId: 'b', photoIds: ['p1', 'p3'], elements: [row({ status: 'uncertain', placed: 'guessed' })] },
  { wallId: 'c', photoIds: [], elements: [] },
];

const setup = (review: ReviewWall[] = REVIEW) => render(<PhotoReviewList review={review} photos={PHOTOS} room={ROOM} />);

describe('PhotoReviewList', () => {
  it('sums up how far the photos agree, and how many places are guessed', () => {
    setup();
    const group = screen.getByRole('group', { name: 'What the photos show' });
    expect(group.textContent).toContain('1 agreed by two or more photos · 1 seen in one photo · 1 uncertain');
    expect(group.textContent).toContain('Where 2 of them sit along the wall is a guess — no photo showed it.');
  });

  it('lists each wall with its photos, and each element with its status, photos and place', () => {
    setup();
    const wall2 = screen.getByRole('listitem', { name: 'Wall 2 · photos 1 and 3' });
    const sink = within(wall2).getByText('Sink').closest('li')!;
    expect(sink.textContent).toContain('Uncertain');
    expect(sink.textContent).toContain('photos 1 and 3');
    expect(sink.textContent).toContain('place guessed');
    const wall1 = screen.getByRole('listitem', { name: 'Wall 1 · photos 1 and 2' });
    expect(within(wall1).getByText('Dishwasher').closest('li')!.textContent).toContain('One photo');
    expect(within(wall1).getByText('Door').closest('li')!.textContent).not.toContain('place guessed');
  });

  it('skips a photo that has since been deleted', () => {
    setup([{ wallId: 'a', photoIds: ['p1', 'gone'], elements: [row({ photoIds: ['gone', 'p1'] })] }]);
    const wall = screen.getByRole('listitem', { name: 'Wall 1 · photo 1' });
    expect(within(wall).getByText('Sink').closest('li')!.textContent).toContain('photo 1');
    expect(wall.textContent).not.toMatch(/photo 0|photos/);
  });

  it('says when nothing was seen along a photographed wall, and leaves out walls no photo shows', () => {
    setup([
      { wallId: 'a', photoIds: ['p1'], elements: [] },
      { wallId: 'c', photoIds: [], elements: [] },
    ]);
    expect(screen.getByRole('listitem', { name: 'Wall 1 · photo 1' }).textContent).toContain('Nothing seen along it.');
    expect(screen.queryByRole('listitem', { name: /Wall 3/ })).toBeNull();
  });

  it('marks what was left out, without calling its place guessed', () => {
    setup([{ wallId: 'a', photoIds: ['p1'], elements: [row({ kind: 'fridge', placed: 'guessed', outcome: 'left-out', ids: [] }), row({ kind: 'window', outcome: 'already' })] }]);
    const fridge = screen.getByText('Fridge').closest('li')!;
    expect(fridge.textContent).toContain('left out');
    expect(fridge.textContent).not.toContain('place guessed');
    expect(screen.getByText('Window').closest('li')!.textContent).toContain('already in the room');
    expect(screen.getByRole('group').textContent).not.toContain('is a guess');
  });
});
