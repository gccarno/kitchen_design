import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { markOffline, markOnline } from '@/lib/client/online';
import { act as actOffline } from '@testing-library/react';
import PhotoCapture, { MAX_PHOTOS, PICKER_PENDING_KEY, UPLOAD_TIMEOUT_MS } from './PhotoCapture';

const monitoring = vi.hoisted(() => ({ reportUploadFailure: vi.fn(), uploadStep: vi.fn(), reportPickerLost: vi.fn() }));
vi.mock('@/lib/client/monitoring', () => monitoring);
// No canvas in the test DOM: photos go up as they are unless a test says otherwise.
const shrink = vi.hoisted(() => ({ shrinkPhoto: vi.fn(async (file: Blob) => file) }));
vi.mock('@/lib/client/shrink-photo', () => shrink);
import type { Photo, Room } from '@/lib/plan/schemas';

const PROJECT = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const photo = (id: string, extra: Partial<Photo> = {}): Photo => ({
  id,
  path: `photos/${id}.jpg`,
  width: 400,
  height: 300,
  ...extra,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Tap a photo in the grid: its details (label, marking, remove) open below. */
function openPhoto(index = 0) {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^photo ${index + 1}\\b`, 'i') }));
}

/** Open the reference marker on a photo (it starts closed). */
function openMarker(index = 0) {
  openPhoto(index);
  fireEvent.click(screen.getByRole('button', { name: /mark a known-size object|edit the marked object/i }));
}

const thumbs = () => screen.queryAllByAltText('Room photo');

/** Make a rendered marker image measurable, then drag a box on it (display 200×150, natural 400×300). */
function drawBox(index = 0, { alreadyOpen = false } = {}) {
  if (!alreadyOpen) openMarker(index);
  const img = screen.getByAltText(/photo to mark/i) as HTMLImageElement;
  Object.defineProperty(img, 'naturalWidth', { value: 400, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: 300, configurable: true });
  img.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 200, height: 150, right: 200, bottom: 150, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  fireEvent.load(img);
  const surface = screen.getByTestId('reference-surface');
  fireEvent.pointerDown(surface, { pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(surface, { pointerId: 1, clientX: 110, clientY: 60 });
  fireEvent.pointerUp(surface, { pointerId: 1, clientX: 110, clientY: 60 });
}

describe('PhotoCapture', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers a camera input and a multi-select library input', () => {
    render(<PhotoCapture projectId={PROJECT} />);
    const camera = screen.getByLabelText(/take photo/i) as HTMLInputElement;
    const library = screen.getByLabelText(/choose photos/i) as HTMLInputElement;
    expect(camera.getAttribute('capture')).toBe('environment');
    expect(camera.accept).toBe('image/*');
    expect(library.multiple).toBe(true);
    expect(library.hasAttribute('capture')).toBe(false);
  });

  it('removes a photo after asking, and reports the new list', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ photos: [photo('b')] }));
    const onPhotosChange = vi.fn();
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a'), photo('b')]} onPhotosChange={onPhotosChange} />);
    openPhoto(0);
    fireEvent.click(screen.getByRole('button', { name: /remove photo/i }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /yes, remove/i }));
    await waitFor(() => expect(thumbs()).toHaveLength(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/projects/${PROJECT}/photos/a`);
    expect(init).toMatchObject({ method: 'DELETE' });
    // Reported from an effect after the list re-renders, so wait for it too.
    await waitFor(() => expect(onPhotosChange).toHaveBeenLastCalledWith([photo('b')]));
  });

  it('keeps the photo and says why when removing fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'photo not found' }, 404));
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} />);
    openPhoto(0);
    fireEvent.click(screen.getByRole('button', { name: /remove photo/i }));
    fireEvent.click(screen.getByRole('button', { name: /yes, remove/i }));
    expect(await screen.findByText(/couldn.t remove: photo not found/i)).toBeTruthy();
    expect(thumbs()).toHaveLength(1);
  });

  it(`stops offering new photos at ${MAX_PHOTOS}, and says how to add another`, () => {
    const full = Array.from({ length: MAX_PHOTOS }, (_, i) => photo(`p${i}`));
    render(<PhotoCapture projectId={PROJECT} initialPhotos={full} />);
    expect((screen.getByLabelText(/take photo/i) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/choose photos/i) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(new RegExp(`${MAX_PHOTOS} photos is the most`, 'i'))).toBeTruthy();
  });

  it('shows existing photos as a grid of small versions, and the full photo once tapped', () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a'), photo('b')]} />);
    const srcs = thumbs().map((i) => i.getAttribute('src'));
    expect(srcs).toEqual([`/api/projects/${PROJECT}/photos/a?w=320`, `/api/projects/${PROJECT}/photos/b?w=320`]);
    expect(screen.queryByRole('button', { name: /remove photo/i })).toBeNull();
    openPhoto(1);
    expect(screen.getByAltText(/photo 2, full size/i).getAttribute('src')).toBe(`/api/projects/${PROJECT}/photos/b`);
    openPhoto(1);
    expect(screen.queryByAltText(/full size/i)).toBeNull();
  });

  it('says what to photograph and how many there are', () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a'), photo('b')]} />);
    expect(screen.getByText(/take 3.6 photos/i)).toBeTruthy();
    expect(screen.getByText(`2 of ${MAX_PHOTOS} photos`)).toBeTruthy();
  });

  it('saves what a photo shows as its label, and names the photo by it', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ photo: photo('a', { label: 'sink wall' }) }));
    const onPhotosChange = vi.fn();
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} onPhotosChange={onPhotosChange} />);
    openPhoto(0);
    const input = screen.getByLabelText(/what does this photo show/i);
    fireEvent.change(input, { target: { value: 'sink wall' } });
    fireEvent.blur(input);
    await waitFor(() => expect(onPhotosChange).toHaveBeenLastCalledWith([photo('a', { label: 'sink wall' })]));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/projects/${PROJECT}/photos/a`);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ label: 'sink wall' });
    expect(screen.getByRole('button', { name: /^photo 1: sink wall/i })).toBeTruthy();
  });

  it('does not save a label that was not changed', () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a', { label: 'sink wall' })]} />);
    openPhoto(0);
    fireEvent.blur(screen.getByLabelText(/what does this photo show/i));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the shrunk photo, under the original name', async () => {
    shrink.shrinkPhoto.mockResolvedValueOnce(new Blob(['s'], { type: 'image/jpeg' }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ photo: photo('one') }, 201));
    render(<PhotoCapture projectId={PROJECT} />);
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files: [new File(['a much bigger original'], 'a.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(thumbs()).toHaveLength(1));
    const sent = (fetchMock.mock.calls[0][1].body as FormData).get('file') as File;
    expect(sent.size).toBe(1);
    expect(sent.name).toBe('a.jpg');
  });

  it('does not send a photo still too big after shrinking, and says why straight away', async () => {
    // Shrinking failed (the browser could not decode it), so the 26 MB original is all there is.
    const huge = new File(['x'], 'huge.jpg', { type: 'image/jpeg' });
    Object.defineProperty(huge, 'size', { value: 26 * 1024 * 1024 });
    render(<PhotoCapture projectId={PROJECT} />);
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files: [huge] } });
    expect(await screen.findByText(/too big to upload \(26 MB, the most is 20 MB\)/i)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(monitoring.reportUploadFailure).toHaveBeenCalledWith(expect.objectContaining({ status: 413, sizeBytes: 26 * 1024 * 1024 }));
    // Trying again would only fail the same way.
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
    expect(screen.getByRole('button', { name: /dismiss/i })).toBeTruthy();
  });

  it('offers to try a failed upload again, and sends the same photo', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(jsonResponse({ photo: photo('ok') }, 201));
    render(<PhotoCapture projectId={PROJECT} />);
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] } });
    fireEvent.click(await screen.findByRole('button', { name: /try again/i }));
    await waitFor(() => expect(thumbs()).toHaveLength(1));
    expect(((fetchMock.mock.calls[1][1].body as FormData).get('file') as File).name).toBe('a.jpg');
    expect(screen.queryByText(/failed to fetch/i)).toBeNull();
  });

  it(`uploads only what fits under ${MAX_PHOTOS}, and says which photos did not fit without sending them`, async () => {
    const six = Array.from({ length: MAX_PHOTOS - 2 }, (_, i) => photo(`p${i}`));
    fetchMock.mockResolvedValueOnce(jsonResponse({ photo: photo('n1') }, 201)).mockResolvedValueOnce(jsonResponse({ photo: photo('n2') }, 201));
    render(<PhotoCapture projectId={PROJECT} initialPhotos={six} />);
    const files = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'].map((n) => new File(['x'], n, { type: 'image/jpeg' }));
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files } });
    await waitFor(() => expect(thumbs()).toHaveLength(MAX_PHOTOS));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText(new RegExp(`c\\.jpg: didn.t fit`, 'i'))).toBeTruthy();
    expect(screen.getByText(new RegExp(`d\\.jpg: didn.t fit`, 'i'))).toBeTruthy();
    expect(monitoring.reportUploadFailure).not.toHaveBeenCalledWith(expect.objectContaining({ status: 409 }));
  });

  it('says why Try again is off while the room is full, and turns it on once a photo is removed', async () => {
    const almost = Array.from({ length: MAX_PHOTOS - 1 }, (_, i) => photo(`p${i}`));
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ photo: photo('last') }, 201))
      .mockResolvedValueOnce(jsonResponse({ photos: [] })) // DELETE
      .mockResolvedValueOnce(jsonResponse({ photo: photo('late') }, 201));
    render(<PhotoCapture projectId={PROJECT} initialPhotos={almost} />);
    const files = ['fits.jpg', 'late.jpg'].map((n) => new File(['x'], n, { type: 'image/jpeg' }));
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files } });
    await waitFor(() => expect(thumbs()).toHaveLength(MAX_PHOTOS));
    const retry = screen.getByRole('button', { name: /try again/i }) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(screen.getByText(/remove a photo to try again/i)).toBeTruthy();

    openPhoto(0);
    fireEvent.click(screen.getByRole('button', { name: /remove photo/i }));
    fireEvent.click(screen.getByRole('button', { name: /yes, remove/i }));
    await waitFor(() => expect((screen.getByRole('button', { name: /try again/i }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText(/remove a photo to try again/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    await waitFor(() => expect(screen.queryByText(/late\.jpg/)).toBeNull());
    expect(((fetchMock.mock.calls[2][1].body as FormData).get('file') as File).name).toBe('late.jpg');
    expect(thumbs()).toHaveLength(MAX_PHOTOS);
  });

  it('lets a failed upload be dismissed', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'file is not a readable image' }, 400));
    render(<PhotoCapture projectId={PROJECT} />);
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files: [new File(['x'], 'bad.jpg', { type: 'image/jpeg' })] } });
    fireEvent.click(await screen.findByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText(/not a readable image/i)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uploads each chosen file and shows it once saved', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ photo: photo('one') }, 201))
      .mockResolvedValueOnce(jsonResponse({ photo: photo('two') }, 201));
    const onPhotosChange = vi.fn();
    render(<PhotoCapture projectId={PROJECT} onPhotosChange={onPhotosChange} />);

    const files = [new File(['a'], 'a.jpg', { type: 'image/jpeg' }), new File(['b'], 'b.jpg', { type: 'image/jpeg' })];
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files } });

    await waitFor(() => expect(thumbs()).toHaveLength(2));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/upload');
    expect(init.method).toBe('POST');
    const form = init.body as FormData;
    expect(form.get('projectId')).toBe(PROJECT);
    expect((form.get('file') as File).name).toBe('a.jpg');
    // Reported from an effect after the list re-renders, so wait for it too.
    await waitFor(() => expect(onPhotosChange).toHaveBeenLastCalledWith([photo('one'), photo('two')]));
  });

  it('shows an upload error and keeps going with the next file', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'file is not a readable image' }, 400))
      .mockResolvedValueOnce(jsonResponse({ photo: photo('ok') }, 201));
    render(<PhotoCapture projectId={PROJECT} />);
    const files = [new File(['x'], 'bad.jpg', { type: 'image/jpeg' }), new File(['y'], 'good.jpg', { type: 'image/jpeg' })];
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files } });

    expect(await screen.findByText(/bad\.jpg.*not a readable image/i)).not.toBeNull();
    await waitFor(() => expect(thumbs()).toHaveLength(1));
  });

  it('reports a failed upload with its status, and a network failure as status 0', async () => {
    monitoring.reportUploadFailure.mockClear();
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'too big' }, 413)).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<PhotoCapture projectId={PROJECT} />);
    const files = [new File(['xx'], 'a.jpg', { type: 'image/jpeg' }), new File(['y'], 'b.jpg', { type: 'image/jpeg' })];
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files } });
    await waitFor(() => expect(monitoring.reportUploadFailure).toHaveBeenCalledTimes(2));
    expect(monitoring.reportUploadFailure.mock.calls[0][0]).toMatchObject({ status: 413, error: 'too big', sizeBytes: 2, mimeType: 'image/jpeg' });
    expect(monitoring.reportUploadFailure.mock.calls[1][0]).toMatchObject({ status: 0, error: 'Failed to fetch' });
  });

  it('saves a marked reference with PUT to the reference route', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ photo: photo('a', { referenceObject: { kind: 'credit_card', side: 'long', knownSizeMm: 85.6, pixelBox: [20, 20, 220, 120] } }) })
    );
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} />);
    drawBox();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/projects/${PROJECT}/photos/a/reference`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ kind: 'credit_card', side: 'long', pixelBox: [20, 20, 220, 120] });
    expect(await screen.findByText(/saved/i)).not.toBeNull();
  });

  it('clears a reference with DELETE', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ photo: photo('a') }));
    const withRef = photo('a', {
      referenceObject: { kind: 'credit_card', side: 'long', knownSizeMm: 85.6, pixelBox: [20, 20, 220, 120] },
    });
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[withRef]} />);
    openMarker();
    fireEvent.click(screen.getByRole('button', { name: /clear/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/projects/${PROJECT}/photos/a/reference`);
    expect(init.method).toBe('DELETE');
  });

  it('shows a photo without the reference marker until asked, and can close it again', () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} />);
    expect(screen.queryByTestId('reference-surface')).toBeNull();
    expect(screen.queryByLabelText('Reference object')).toBeNull();
    openPhoto(0);
    fireEvent.click(screen.getByRole('button', { name: /mark a known-size object \(optional\)/i }));
    expect(screen.getByTestId('reference-surface')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /done marking/i }));
    expect(screen.queryByTestId('reference-surface')).toBeNull();
  });

  it('offers to edit a photo that already has a marked object', () => {
    const withRef = photo('a', {
      referenceObject: { kind: 'credit_card', side: 'long', knownSizeMm: 85.6, pixelBox: [20, 20, 220, 120] },
    });
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[withRef]} />);
    openPhoto(0);
    expect(screen.getByRole('button', { name: /edit the marked object/i })).not.toBeNull();
  });

  it('passes a saved custom reference back to the marker with its size', () => {
    const withCustom = photo('a', {
      referenceObject: { kind: 'custom', side: 'long', knownSizeMm: 600, pixelBox: [0, 0, 100, 10] },
    });
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[withCustom]} />);
    openMarker();
    expect((screen.getByLabelText(/size \(mm\)/i) as HTMLInputElement).value).toBe('600');
  });
});

describe('PhotoCapture walls', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { walls: string[] };
      return jsonResponse({ photo: photo('a', body.walls.length ? { walls: body.walls } : {}) });
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const room: Room = {
    polygon: [
      [0, 0],
      [3000, 0],
      [3000, 4000],
      [0, 4000],
    ],
    walls: ['w1', 'w2', 'w3', 'w4'].map((id) => ({ id, thicknessMm: 100 })),
    openings: [],
  };
  const tapWall = (n: number) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^wall ${n}(,|$)`, 'i') }));
  const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

  it('tags a photo with the walls it shows, left one first, and can swap them', async () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} room={room} />);
    openPhoto(0);
    expect(screen.getByText(/which walls does this photo show/i)).toBeTruthy();
    tapWall(2);
    tapWall(1);
    expect(screen.getByText('Left: Wall 2 · Right: Wall 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    await waitFor(() => expect(sent()).toEqual([{ walls: ['w2'] }, { walls: ['w2', 'w1'] }, { walls: ['w1', 'w2'] }]));
    expect(screen.getByText('Left: Wall 1 · Right: Wall 2')).toBeTruthy();
  });

  it('keeps at most two walls: a third tap replaces the older one', async () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} room={room} />);
    openPhoto(0);
    tapWall(1);
    tapWall(2);
    tapWall(3);
    await waitFor(() => expect(sent().at(-1)).toEqual({ walls: ['w2', 'w3'] }));
  });

  it('shows which walls are covered by two photos, one, or none', () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a', { walls: ['w1'] }), photo('b', { walls: ['w1', 'w2'] })]} room={room} />);
    expect(screen.getByText(/two or more photos: Wall 1$/i)).toBeTruthy();
    expect(screen.getByText(/in one photo: Wall 2$/i)).toBeTruthy();
    expect(screen.getByText(/not in any photo yet: Wall 3, Wall 4$/i)).toBeTruthy();
    expect(screen.getByText(/every wall in at least two photos/i)).toBeTruthy();
    expect(screen.getByText('W1 · W2')).toBeTruthy();
  });

  it('ignores tags for walls the room no longer has', () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a', { walls: ['gone'] })]} room={room} />);
    expect(screen.queryByText(/two or more photos/i)).toBeNull();
    expect(screen.getByText(/not in any photo yet: Wall 1, Wall 2, Wall 3, Wall 4$/i)).toBeTruthy();
    expect(screen.queryByText(/^W\d/)).toBeNull();
  });

  it('has no wall picker or coverage without a room', () => {
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} />);
    openPhoto(0);
    expect(screen.queryByText(/which walls does this photo show/i)).toBeNull();
    expect(screen.queryByText(/not in any photo yet/i)).toBeNull();
  });
});

describe('PhotoCapture upload diagnostics', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    localStorage.clear();
    Object.values(monitoring).forEach((f) => f.mockClear());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('records each step of a successful upload, without file names', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ photo: photo('one') }, 201));
    render(<PhotoCapture projectId={PROJECT} />);
    const input = screen.getByLabelText(/take photo/i);
    fireEvent.click(input);
    fireEvent.change(input, { target: { files: [new File(['abc'], 'secret-name.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(thumbs()).toHaveLength(1));
    expect(monitoring.uploadStep.mock.calls.map((c) => c[0])).toEqual(['picker-open', 'files-picked', 'upload-start', 'upload-done']);
    expect(JSON.stringify(monitoring.uploadStep.mock.calls)).not.toContain('secret-name');
    expect(localStorage.getItem(PICKER_PENDING_KEY)).toBeNull();
  });

  it('reports a camera result lost to a reload and asks for the photo again', () => {
    localStorage.setItem(PICKER_PENDING_KEY, JSON.stringify({ source: 'camera', at: Date.now() - 30_000 }));
    render(<PhotoCapture projectId={PROJECT} />);
    expect(monitoring.reportPickerLost).toHaveBeenCalledTimes(1);
    expect(monitoring.reportPickerLost.mock.calls[0][0]).toMatchObject({ source: 'camera' });
    expect(screen.getByRole('alert').textContent).toMatch(/didn.t come through/i);
    expect(localStorage.getItem(PICKER_PENDING_KEY)).toBeNull();
  });

  it('ignores a marker older than ten minutes', () => {
    localStorage.setItem(PICKER_PENDING_KEY, JSON.stringify({ source: 'camera', at: Date.now() - 60 * 60 * 1000 }));
    render(<PhotoCapture projectId={PROJECT} />);
    expect(monitoring.reportPickerLost).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears the marker when the picker is cancelled', () => {
    const { unmount } = render(<PhotoCapture projectId={PROJECT} />);
    const input = screen.getByLabelText(/choose photos/i);
    fireEvent.click(input);
    expect(localStorage.getItem(PICKER_PENDING_KEY)).not.toBeNull();
    input.dispatchEvent(new Event('cancel'));
    expect(localStorage.getItem(PICKER_PENDING_KEY)).toBeNull();
    expect(monitoring.uploadStep).toHaveBeenLastCalledWith('picker-cancelled');
    fireEvent.click(input);
    unmount();
    expect(localStorage.getItem(PICKER_PENDING_KEY)).toBeNull();
  });

  it('reports an empty file and does not send it', async () => {
    render(<PhotoCapture projectId={PROJECT} />);
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files: [new File([], 'a.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByText(/came through empty/i)).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(monitoring.reportUploadFailure.mock.calls[0][0]).toMatchObject({ status: -1, sizeBytes: 0 });
  });

  it('gives up on an upload that never answers, and reports it as a timeout', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );
    render(<PhotoCapture projectId={PROJECT} />);
    fireEvent.change(screen.getByLabelText(/choose photos/i), { target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] } });
    await actOffline(async () => {
      await vi.advanceTimersByTimeAsync(UPLOAD_TIMEOUT_MS + 10);
    });
    expect(monitoring.reportUploadFailure).toHaveBeenCalledTimes(1);
    expect(monitoring.reportUploadFailure.mock.calls[0][0]).toMatchObject({ status: 0, timedOut: true });
    expect(screen.getByText(/timed out/i)).not.toBeNull();
  });
});

describe('PhotoCapture offline', () => {
  afterEach(() => actOffline(() => markOnline()));
  it('disables both upload inputs while offline', () => {
    const { container } = render(<PhotoCapture projectId={PROJECT} />);
    actOffline(() => markOffline());
    const inputs = container.querySelectorAll('input[type="file"]');
    expect(inputs.length).toBe(2);
    inputs.forEach((i) => expect((i as HTMLInputElement).disabled).toBe(true));
  });
});

describe('PhotoCapture offline reference marker', () => {
  afterEach(() => actOffline(() => markOnline()));
  it('makes the reference marker read-only and saves nothing', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<PhotoCapture projectId={PROJECT} initialPhotos={[photo('a')]} />);
    actOffline(() => markOffline());
    openMarker();
    expect((screen.getByLabelText('Reference object') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText('Edge in the box') as HTMLSelectElement).disabled).toBe(true);
    drawBox(0, { alreadyOpen: true });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
