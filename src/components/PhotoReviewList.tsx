import React from 'react';
import type { ReadKind } from '@/lib/llm/schemas';
import { reviewCounts, type ReviewElement, type ReviewStatus, type ReviewWall } from '@/lib/plan/photo-review';
import type { Photo, Room } from '@/lib/plan/schemas';

interface PhotoReviewListProps {
  review: ReviewWall[];
  photos: Photo[];
  room: Room;
}

const KIND_LABEL: Record<ReadKind, string> = {
  door: 'Door',
  window: 'Window',
  sink: 'Sink',
  dishwasher: 'Dishwasher',
  range: 'Range',
  fridge: 'Fridge',
  tall: 'Tall unit',
  cabinets: 'Cabinets',
};

const STATUS: Record<ReviewStatus, { word: string; className: string }> = {
  agreed: { word: 'Agreed', className: 'text-green-700' },
  single: { word: 'One photo', className: 'text-gray-600' },
  uncertain: { word: 'Uncertain', className: 'font-semibold text-amber-700' },
};

const join = (xs: number[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/**
 * What a photo reading found along each photographed wall: for every element,
 * whether the photos agree on it, which photos showed it, and whether its
 * place along the wall was seen or guessed.
 */
export default function PhotoReviewList({ review, photos, room }: PhotoReviewListProps) {
  const counts = reviewCounts(review);
  /** "photos 1 and 3" / "photo 2", by the photos' order on the page; deleted photos are skipped. */
  const photoList = (ids: string[]) => {
    const numbers = [...new Set(ids.map((id) => photos.findIndex((p) => p.id === id) + 1).filter((n) => n > 0))].sort((a, b) => a - b);
    return numbers.length === 0 ? '' : `${numbers.length === 1 ? 'photo' : 'photos'} ${join(numbers)}`;
  };
  const walls = review.filter((w) => w.photoIds.length > 0);

  return (
    <div role="group" aria-label="What the photos show" className="flex flex-col gap-2 text-sm">
      <h3 className="font-medium">What the photos show</h3>
      <p className="text-gray-700">
        {counts.agreed} agreed by two or more photos · {counts.single} seen in one photo · {counts.uncertain} uncertain
      </p>
      {counts.guessed > 0 && (
        <p className="text-amber-700">
          Where {counts.guessed} of them {counts.guessed === 1 ? 'sits' : 'sit'} along the wall is a guess — no photo showed it. Check them
          against the room before you apply.
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {walls.map((w) => {
          const n = room.walls.findIndex((rw) => rw.id === w.wallId) + 1;
          const shown = photoList(w.photoIds);
          const heading = `Wall ${n}${shown ? ` · ${shown}` : ''}`;
          return (
            <li key={w.wallId} aria-label={heading} className="flex flex-col gap-1">
              <p className="font-medium">{heading}</p>
              {w.elements.length === 0 ? (
                <p className="text-gray-600">Nothing seen along it.</p>
              ) : (
                <ul className="flex flex-col gap-0.5 pl-3">
                  {w.elements.map((e, k) => (
                    <ElementRow key={k} element={e} photos={photoList(e.photoIds)} />
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ElementRow({ element: e, photos }: { element: ReviewElement; photos: string }) {
  const status = STATUS[e.status];
  const note =
    e.outcome === 'left-out' ? 'left out' : e.outcome === 'already' ? 'already in the room' : e.placed === 'guessed' ? 'place guessed' : '';
  return (
    <li className="flex flex-wrap gap-x-2">
      <span className="font-medium">{KIND_LABEL[e.kind]}</span>
      <span className={status.className}>{status.word}</span>
      {photos && <span className="text-gray-600">{photos}</span>}
      {note && <span className={e.outcome === 'added' ? 'text-amber-700' : 'text-gray-600'}>{note}</span>}
    </li>
  );
}
