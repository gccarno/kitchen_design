import { render } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import React from 'react';
import type { PlacedItem, Room } from '@/lib/plan/schemas';
import PlanThumbnail from './PlanThumbnail';

const ROOM: Room = {
  polygon: [
    [0, 0],
    [3000, 0],
    [3000, 4000],
    [0, 4000],
  ],
  walls: ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 })),
  openings: [
    { id: 'o1', wallId: 'a', kind: 'door', positionMm: 200, widthMm: 900, heightMm: 2000 },
    { id: 'o2', wallId: 'b', kind: 'window', positionMm: 500, widthMm: 1200, heightMm: 1000 },
  ],
};
const item = (id: string, x: number): PlacedItem => ({
  id,
  catalogId: 'base-600x560x720',
  sizeMm: { w: 600, d: 560, h: 720 },
  position: { x, y: 280 },
  rotationDeg: 0,
});
const ITEMS = [item('i1', 1500), item('i2', 2200)];

describe('PlanThumbnail', () => {
  it('draws the things the photos disagree on dashed', () => {
    const { container } = render(<PlanThumbnail room={ROOM} items={ITEMS} label="Plan" uncertainIds={new Set(['i2', 'o1'])} />);
    const flagged = [...container.querySelectorAll('[data-uncertain="true"]')];
    expect(flagged).toHaveLength(2);
    expect(flagged.every((el) => el.getAttribute('stroke-dasharray'))).toBe(true);
    expect(flagged.map((el) => el.tagName.toLowerCase()).sort()).toEqual(['line', 'polygon']);
  });

  it('draws nothing dashed without them', () => {
    const { container } = render(<PlanThumbnail room={ROOM} items={ITEMS} label="Plan" />);
    expect(container.querySelectorAll('[data-uncertain], [stroke-dasharray]')).toHaveLength(0);
  });
});
