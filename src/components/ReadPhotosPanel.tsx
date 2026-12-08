'use client';

import React, { useEffect, useRef, useState } from 'react';
import { proposalFromReading, type Proposal, type ReadingResponse } from '@/lib/plan/proposal';
import type { Photo, Room } from '@/lib/plan/schemas';
import { useOnline } from '@/lib/client/online';
import { forgetJob, isAbortError, JobFailedError, keepsJob, recallJob, rememberJob, SLOW_HINT_MS, startAndWait, waitForJob } from '@/lib/client/jobs';
import type { ReasoningTrace } from '@/lib/llm/reasoning';
import ErrorDetail from './ErrorDetail';
import ReasoningDetail from './ReasoningDetail';
import RetryCountdown from './RetryCountdown';

interface ReadPhotosPanelProps {
  projectId: string;
  photos: Photo[];
  /** The project's room: a photo's tapped walls only count if the room still has them. */
  room: Room;
  onProposal: (proposal: Proposal) => void;
}

/** One request per photo and a few follow-ups, minutes each on the free models. */
const MAX_WAIT_MS = 60 * 60 * 1000;
const fallbackError = (status: number) => `reading the photos failed (${status})`;

/**
 * Read the doors, windows and units along the room's walls from its photos:
 * each photo on its own, then cross-checked, as one proposal to review.
 */
export default function ReadPhotosPanel({ projectId, photos, room, onProposal }: ReadPhotosPanelProps) {
  const online = useOnline();
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<{ message: string; retryAfterMs?: number; detail?: string; reasoning?: ReasoningTrace[] } | null>(null);
  const inFlight = useRef(false);
  const current = useRef<AbortController | null>(null);
  const jobKey = `kd-job:read:${projectId}`;

  const wallIds = new Set(room.walls.map((w) => w.id));
  const untagged = photos.some((p) => !(p.walls ?? []).some((id) => wallIds.has(id)));
  const canRun = online && photos.length > 0 && !busy;

  async function execute(work: (signal: AbortSignal) => Promise<ReadingResponse>) {
    if (inFlight.current) return;
    inFlight.current = true;
    const ctrl = new AbortController();
    current.current = ctrl;
    setBusy(true);
    setError(null);
    try {
      const data = await work(ctrl.signal);
      forgetJob(jobKey);
      onProposal(proposalFromReading(data));
    } catch (err) {
      // Unmounted mid-poll: keep the remembered job so the next mount resumes it.
      if (isAbortError(err)) return;
      if (!keepsJob(err)) forgetJob(jobKey);
      const failed = err instanceof JobFailedError ? err : undefined;
      setError({ message: (err as Error).message, retryAfterMs: failed?.retryAfterMs, detail: failed?.detail, reasoning: failed?.reasoning });
    } finally {
      if (current.current === ctrl) {
        current.current = null;
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  // Resume a job started before this panel last unmounted (navigated away and back).
  useEffect(() => {
    const saved = recallJob(jobKey);
    // Reconnecting to a job still running elsewhere (kept in sessionStorage): syncing with an external system.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (saved) void execute((signal) => waitForJob<ReadingResponse>(saved.jobId, { signal, fallbackError, maxWaitMs: MAX_WAIT_MS }));
    return () => {
      current.current?.abort();
      current.current = null;
      inFlight.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per project; execute reads refs only
  }, [jobKey]);

  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setSlow(true), SLOW_HINT_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [busy]);

  function run() {
    void execute((signal) =>
      startAndWait<ReadingResponse>(
        () => fetch(`/api/projects/${projectId}/read`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
        { signal, fallbackError, maxWaitMs: MAX_WAIT_MS, onJobId: (jobId) => rememberJob(jobKey, { jobId }) }
      )
    );
  }

  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-gray-600">
        Each photo is read on its own, then the photos are checked against each other. Allow about two minutes a photo.
      </p>
      {untagged && <p className="text-amber-700">Photos without walls tapped are read less reliably — tap the walls each one shows.</p>}
      {photos.length === 0 && <p className="text-gray-600">Upload at least one photo first.</p>}
      <button
        type="button"
        className="self-start rounded bg-black px-4 py-2 text-white disabled:opacity-40"
        disabled={!canRun}
        title={online ? undefined : 'Offline'}
        onClick={run}
      >
        Read the photos
      </button>
      {busy && <ReadProgress count={photos.length} slow={slow} />}
      {error && (
        <p role="alert" className="break-words text-red-700">
          {error.message}
        </p>
      )}
      <ErrorDetail detail={error?.detail} />
      <ReasoningDetail traces={error?.reasoning} />
      {error?.retryAfterMs !== undefined && <RetryCountdown retryAfterMs={error.retryAfterMs} onRetry={run} disabled={!canRun} />}
    </div>
  );
}

function ReadProgress({ count, slow }: { count: number; slow: boolean }) {
  const [elapsedMs, setElapsedMs] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setElapsedMs(Date.now() - start), 1000);
    return () => clearInterval(timer);
  }, []);
  const secs = Math.floor(elapsedMs / 1000);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  return (
    <div className="flex flex-col gap-1 text-gray-600" role="status">
      <p>
        Reading {count} {count === 1 ? 'photo' : 'photos'}… <span className="tabular-nums">{clock}</span>
      </p>
      {slow && <p>Still working — you can leave this page and come back; it keeps going.</p>}
    </div>
  );
}
