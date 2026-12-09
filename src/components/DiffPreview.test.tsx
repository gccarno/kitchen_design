import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { markOffline, markOnline } from '@/lib/client/online';
import DiffPreview, { type Proposal } from './DiffPreview';
import { planToJsonPatch } from '@/lib/plan/diff';
import { ProjectSchema, type Project, type Room } from '@/lib/plan/schemas';

const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';

const current: Project = ProjectSchema.parse({
  id: ID,
  name: 'Kitchen',
  units: 'mm',
  createdAt: 'x',
  updatedAt: 'x',
  revision: 2,
  photos: [],
  room: {
    polygon: [
      [0, 0],
      [3000, 0],
      [3000, 4000],
      [0, 4000],
    ],
    walls: ['a', 'b', 'c', 'd'].map((id) => ({ id, thicknessMm: 100 })),
    openings: [],
  },
  items: [],
  history: [],
});

const newRoom: Room = {
  polygon: [
    [0, 0],
    [3600, 0],
    [3600, 2700],
    [0, 2700],
  ],
  walls: ['n1', 'n2', 'n3', 'n4'].map((id) => ({ id, thicknessMm: 120 })),
  openings: [{ id: 'o', wallId: 'n1', kind: 'door', positionMm: 100, widthMm: 900, heightMm: 2100 }],
};

function llmProposal(extra: Partial<Proposal> = {}): Proposal {
  return {
    patch: planToJsonPatch(current, { ...current, room: newRoom }),
    baseRevision: 2,
    summary: 'Room from photos',
    source: 'llm',
    confidence: 0.72,
    notes: 'Left corner hidden by the fridge.',
    warnings: ['Your measurements disagree by 8%.'],
    ...extra,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function setup(proposal: Proposal = llmProposal()) {
  const onApplied = vi.fn();
  const onDiscard = vi.fn();
  render(<DiffPreview projectId={ID} current={current} proposal={proposal} onApplied={onApplied} onDiscard={onDiscard} />);
  return { onApplied, onDiscard };
}

describe('DiffPreview', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('draws the current and proposed plans side by side', () => {
    setup();
    expect(screen.getByRole('img', { name: /current plan/i })).not.toBeNull();
    expect(screen.getByRole('img', { name: /proposed plan/i })).not.toBeNull();
  });

  it('draws both plans at the same scale (shared viewBox)', () => {
    setup();
    const a = screen.getByRole('img', { name: /current plan/i }).getAttribute('viewBox');
    const b = screen.getByRole('img', { name: /proposed plan/i }).getAttribute('viewBox');
    expect(a).toBe(b);
  });

  it('lists the changes in words', () => {
    setup();
    expect(screen.getByText(/Room outline: 3000 × 4000 mm.*→ 3600 × 2700 mm/)).not.toBeNull();
    expect(screen.getByText(/All walls replaced: 4 walls/)).not.toBeNull();
    expect(screen.getByText(/Door on wall 1 \(900 mm wide\)/)).not.toBeNull();
  });

  it('shows the model confidence, notes, and warnings for LLM proposals', () => {
    setup();
    expect(screen.getByText(/72%/)).not.toBeNull();
    expect(screen.getByText('Left corner hidden by the fridge.')).not.toBeNull();
    expect(screen.getByText('Your measurements disagree by 8%.')).not.toBeNull();
  });

  it("folds the models' reasoning away, marking the tries that were rejected", () => {
    setup(
      llmProposal({
        reasoning: [
          { model: 'nvidia/nemotron-3.5-super-vl:free', outcome: 'bad_json', text: 'First go.' },
          { model: 'nvidia/nemotron-3.5-super-vl:free', outcome: 'ok', text: 'Photo 1 shows the sink wall.' },
        ],
      })
    );
    const details = screen.getByText('How the AI worked this out').closest('details')!;
    expect(details.open).toBe(false);
    const items = within(details).getAllByRole('listitem');
    expect(items[0].textContent).toContain('Try 1 · nemotron-3.5-super-vl (its answer was rejected');
    expect(items[1].textContent).toBe('Try 2 · nemotron-3.5-super-vlPhoto 1 shows the sink wall.');
  });

  it('shows no reasoning section when there is none', () => {
    setup();
    expect(screen.queryByText('How the AI worked this out')).toBeNull();
  });

  it('shows the photos a room from photos was made from, and a bigger one when tapped', () => {
    const withPhotos = { ...current, photos: [{ id: 'a', path: 'photos/a.jpg', width: 400, height: 300, label: 'sink wall' }, { id: 'b', path: 'photos/b.jpg', width: 400, height: 300 }] };
    render(<DiffPreview projectId={ID} current={withPhotos} proposal={llmProposal()} onApplied={vi.fn()} onDiscard={vi.fn()} />);
    const strip = screen.getByRole('group', { name: /your photos/i });
    const thumbs = strip.querySelectorAll('img');
    expect([...thumbs].map((i) => i.getAttribute('src'))).toEqual([`/api/projects/${ID}/photos/a?w=320`, `/api/projects/${ID}/photos/b?w=320`]);
    expect(screen.queryByAltText(/full size/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /photo 1: sink wall/i }));
    expect(screen.getByAltText(/photo 1, full size/i).getAttribute('src')).toBe(`/api/projects/${ID}/photos/a`);
  });

  it('shows no photos for a change that leaves the room alone, or one the user made', () => {
    const withPhotos = { ...current, photos: [{ id: 'a', path: 'photos/a.jpg', width: 400, height: 300 }] };
    const rename = llmProposal({ patch: [{ op: 'replace', path: '/name', value: 'New' }] });
    const { unmount } = render(<DiffPreview projectId={ID} current={withPhotos} proposal={rename} onApplied={vi.fn()} onDiscard={vi.fn()} />);
    expect(screen.queryByRole('group', { name: /your photos/i })).toBeNull();
    unmount();
    render(<DiffPreview projectId={ID} current={withPhotos} proposal={llmProposal({ source: 'user' })} onApplied={vi.fn()} onDiscard={vi.fn()} />);
    expect(screen.queryByRole('group', { name: /your photos/i })).toBeNull();
  });

  it('flags low confidence', () => {
    setup(llmProposal({ confidence: 0.35 }));
    expect(screen.getByText(/low confidence/i)).not.toBeNull();
  });

  it('does not show a confidence for the user’s own edits', () => {
    setup(llmProposal({ source: 'user', confidence: undefined, notes: undefined, warnings: [] }));
    expect(screen.queryByText(/confidence/i)).toBeNull();
  });

  it('applies by posting the patch to the revisions endpoint', async () => {
    const saved = { ...current, room: newRoom, revision: 3 };
    fetchMock.mockResolvedValueOnce(json({ project: saved }));
    const { onApplied } = setup();
    fireEvent.click(screen.getByRole('button', { name: /apply/i }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledWith(saved));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/projects/${ID}/revisions`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      baseRevision: 2,
      patch: llmProposal().patch,
      summary: 'Room from photos',
      source: 'llm',
    });
  });

  it('sends only one request when Apply is double-clicked', async () => {
    let resolve!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    setup();
    const apply = screen.getByRole('button', { name: /apply/i });
    fireEvent.click(apply);
    fireEvent.click(apply);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve(json({ project: current }));
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
  });

  it('explains a stale proposal (409) and blocks re-applying it', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'plan changed', currentRevision: 3 }, 409));
    const { onApplied } = setup();
    fireEvent.click(screen.getByRole('button', { name: /apply/i }));
    expect(await screen.findByText(/changed elsewhere/i)).not.toBeNull();
    expect((screen.getByRole('button', { name: /apply/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('shows the server’s reason when an edit is rejected', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'edit would leave the plan invalid: item outside' }, 400));
    setup();
    fireEvent.click(screen.getByRole('button', { name: /apply/i }));
    expect(await screen.findByText(/item outside/)).not.toBeNull();
  });

  it('refuses a patch that does not apply to the current plan', () => {
    setup(llmProposal({ patch: [{ op: 'remove', path: '/items/5' }] }));
    expect(screen.getByText(/can’t be applied/i)).not.toBeNull();
    expect((screen.getByRole('button', { name: /apply/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('blocks Apply when the result would fail plan validation (e.g. an item left outside the room)', () => {
    const withFridge: Project = {
      ...current,
      items: [{ id: 'f', catalogId: 'fridge-600', sizeMm: { w: 600, d: 650, h: 1850 }, position: { x: 2500, y: 3500 }, rotationDeg: 0 }],
    };
    const onApplied = vi.fn();
    render(
      <DiffPreview
        projectId={ID}
        current={withFridge}
        proposal={llmProposal({ patch: planToJsonPatch(withFridge, { ...withFridge, room: newRoom }) })}
        onApplied={onApplied}
        onDiscard={vi.fn()}
      />
    );
    expect(screen.getByRole('alert').textContent).toMatch(/"fridge-600" is outside the room/);
    expect((screen.getByRole('button', { name: /apply/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says so when a proposal changes nothing', () => {
    setup(llmProposal({ patch: [] }));
    expect(screen.getByText(/no changes/i)).not.toBeNull();
  });

  it('discards without calling the server', () => {
    const { onDiscard } = setup();
    fireEvent.click(screen.getByRole('button', { name: /discard/i }));
    expect(onDiscard).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('DiffPreview offline', () => {
  afterEach(() => act(() => markOnline()));
  it('disables Apply while offline and never calls the server', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    setup();
    act(() => markOffline());
    const apply = screen.getByRole('button', { name: /apply/i }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    expect(apply.title).toBe('Offline');
    fireEvent.click(apply);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('DiffPreview of a photo reading', () => {
  const sink = { id: 'n7', catalogId: 'sink-base-800', sizeMm: { w: 800, d: 560, h: 720 }, position: { x: 1000, y: 280 }, rotationDeg: 0 };
  const reading = (extra: Partial<Proposal> = {}): Proposal => ({
    patch: planToJsonPatch(current, { ...current, items: [sink] }),
    baseRevision: 2,
    summary: 'Doors, windows and units from photos',
    source: 'llm',
    confidence: 0.6,
    warnings: [],
    ...extra,
  });
  const review = [
    {
      wallId: 'a',
      photoIds: [],
      elements: [{ kind: 'sink' as const, status: 'uncertain' as const, photoIds: [], ids: ['n7'], placed: 'guessed' as const, outcome: 'added' as const }],
    },
  ];

  it('shows what the photos show and draws the uncertain sink dashed on the proposed plan', () => {
    setup(reading({ review }));
    expect(screen.getByRole('group', { name: 'What the photos show' })).not.toBeNull();
    expect(screen.getByText('Dashed red: the photos disagree on it.')).not.toBeNull();
    const proposed = screen.getByRole('img', { name: 'Proposed plan' });
    expect(proposed.querySelectorAll('[data-uncertain="true"]')).toHaveLength(1);
  });

  it('shows neither without a review', () => {
    setup(reading());
    expect(screen.queryByRole('group', { name: 'What the photos show' })).toBeNull();
    expect(screen.queryByText(/Dashed red/)).toBeNull();
  });
});
