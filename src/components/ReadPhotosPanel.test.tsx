import { render, screen, fireEvent, waitFor, act, cleanup as cleanupRender } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { markOffline, markOnline } from '@/lib/client/online';
import type { Photo, Room } from '@/lib/plan/schemas';
import ReadPhotosPanel from './ReadPhotosPanel';

const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const JOB = '9d0c8b7a-1234-4abc-8def-0123456789ab';
const KEY = `kd-job:read:${ID}`;
const RESULT = {
  patch: [{ op: 'replace', path: '/name', value: 'x' }],
  baseRevision: 3,
  summary: 'Doors, windows and units from photos',
  confidence: 0.7,
  notes: '',
  warnings: [],
  report: [],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const job = (status: string, extra: Record<string, unknown> = {}) => json({ id: JOB, kind: 'read', status, ...extra });
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const photo = (id: string, walls?: string[]): Photo => ({ id, path: `photos/${id}.jpg`, width: 64, height: 48, ...(walls ? { walls } : {}) });
const TAGGED = [photo('p1', ['a']), photo('p2', ['a', 'b'])];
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

function setup(photos: Photo[] = TAGGED) {
  const onProposal = vi.fn();
  render(<ReadPhotosPanel projectId={ID} photos={photos} room={ROOM} onProposal={onProposal} />);
  return { onProposal, button: () => screen.getByRole('button', { name: /read the photos/i }) as HTMLButtonElement };
}

describe('ReadPhotosPanel', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    sessionStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    act(() => markOnline());
  });

  it('starts a read job and proposes its result', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock.mockResolvedValueOnce(json({ jobId: JOB }, 202)).mockResolvedValueOnce(job('done', { result: RESULT }));
    const { onProposal, button } = setup();
    fireEvent.click(button());
    expect(await screen.findByText(/reading 2 photos/i)).not.toBeNull();
    await tick(1500);
    await waitFor(() => expect(onProposal).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/projects/${ID}/read`);
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(onProposal.mock.calls[0][0]).toMatchObject({ summary: 'Doors, windows and units from photos', source: 'llm', baseRevision: 3 });
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('picks up a job started before the page was left', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock.mockResolvedValueOnce(json({ jobId: JOB }, 202)).mockImplementation(async () => job('running'));
    const first = setup();
    fireEvent.click(first.button());
    await tick(1500);
    cleanupRender();
    expect(sessionStorage.getItem(KEY)).toContain(JOB);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(job('done', { result: RESULT }));
    const second = setup();
    await tick(1500);
    await waitFor(() => expect(second.onProposal).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/jobs/${JOB}`);
  });

  it('shows why a job failed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock
      .mockResolvedValueOnce(json({ jobId: JOB }, 202))
      .mockResolvedValueOnce(job('failed', { error: { status: 502, error: 'None of the photos could be read.' } }));
    const { onProposal, button } = setup();
    fireEvent.click(button());
    await tick(1500);
    expect((await screen.findByRole('alert')).textContent).toBe('None of the photos could be read.');
    expect(onProposal).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
  });

  it('cannot start without photos or offline', () => {
    const none = setup([]);
    expect(none.button().disabled).toBe(true);
    cleanupRender();
    const some = setup();
    expect(some.button().disabled).toBe(false);
    act(() => markOffline());
    expect(some.button().disabled).toBe(true);
    expect(some.button().title).toBe('Offline');
  });

  it('asks for walls to be tapped when a photo has none', () => {
    setup([photo('p1', ['a']), photo('p2', ['gone'])]);
    expect(screen.getByText(/photos without walls tapped are read less reliably/i)).not.toBeNull();
    cleanupRender();
    setup();
    expect(screen.queryByText(/without walls tapped/i)).toBeNull();
  });
});
