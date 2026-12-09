'use client';

import React, { useMemo, useRef, useState } from 'react';
import ClosetElevation from './ClosetElevation';
import ReasoningDetail from './ReasoningDetail';
import PlanThumbnail from './PlanThumbnail';
import PhotoReviewList from './PhotoReviewList';
import { uncertainIds } from '@/lib/plan/photo-review';
import { describePlanChanges } from '@/lib/plan/changes';
import { validatePatchOnProject } from '@/lib/plan/diff';
import { validatePlan } from '@/lib/plan/validate';
import { polygonBounds, type Bounds, type Point } from '@/lib/plan/geometry';
import type { Project } from '@/lib/plan/schemas';
import type { Proposal } from '@/lib/plan/proposal';
import { useOnline } from '@/lib/client/online';
import { photoUrl } from '@/lib/plan/photo-url';
import { STALE_MESSAGE, submitRevision } from '@/lib/client/revisions';

export type { Proposal };

interface DiffPreviewProps {
  projectId: string;
  current: Project;
  proposal: Proposal;
  /** Called with the saved project after the server commits the patch. */
  onApplied: (project: Project) => void;
  onDiscard: () => void;
}

const LOW_CONFIDENCE = 0.5;

type Status = { state: 'idle' } | { state: 'applying' } | { state: 'stale' } | { state: 'error'; message: string };

/**
 * Current vs proposed plan, a plain-language change list, and an explicit
 * Apply / Discard. Nothing changes until Apply, which commits the patch
 * through POST /api/projects/[id]/revisions.
 */
export default function DiffPreview({ projectId, current, proposal, onApplied, onDiscard }: DiffPreviewProps) {
  const online = useOnline();
  const [status, setStatus] = useState<Status>({ state: 'idle' });
  const inFlight = useRef(false);

  const preview = useMemo(() => validatePatchOnProject(current, proposal.patch), [current, proposal.patch]);
  // The same check the server runs on commit, so Apply isn't offered for a change it would refuse.
  const planErrors = useMemo(() => (preview.ok ? validatePlan(preview.value).errors : []), [preview]);
  const changes = useMemo(() => (preview.ok ? describePlanChanges(current, preview.value) : []), [current, preview]);
  const bounds = useMemo(
    () => (preview.ok ? unionBounds(current.room.polygon, preview.value.room.polygon) : undefined),
    [current, preview]
  );
  // Both closet drawings at one scale, so a resize shows.
  const closetFrame = useMemo(() => {
    const [a, b] = [current.closet, preview.ok ? preview.value.closet : undefined];
    if (!a || !b) return undefined;
    return { widthMm: Math.max(a.widthMm, b.widthMm), heightMm: Math.max(a.heightMm, b.heightMm) };
  }, [current, preview]);

  const uncertain = useMemo(() => (proposal.review ? uncertainIds(proposal.review) : undefined), [proposal.review]);

  async function apply() {
    if (inFlight.current || !online) return;
    inFlight.current = true;
    setStatus({ state: 'applying' });
    const result = await submitRevision(projectId, proposal);
    inFlight.current = false;
    if (result.ok) {
      setStatus({ state: 'idle' });
      onApplied(result.project);
    } else {
      setStatus(result.stale ? { state: 'stale' } : { state: 'error', message: result.error });
    }
  }

  const canApply =
    online &&
    preview.ok &&
    planErrors.length === 0 &&
    proposal.patch.length > 0 &&
    status.state !== 'applying' &&
    status.state !== 'stale';

  return (
    <section className="flex flex-col gap-4 rounded border p-4" aria-label="Review proposed change">
      <h2 className="text-lg font-semibold">{proposal.summary}</h2>

      {proposal.source === 'llm' && proposal.confidence !== undefined && (
        <p className={proposal.confidence < LOW_CONFIDENCE ? 'font-medium text-amber-700' : 'text-gray-700'}>
          Model confidence: {Math.round(proposal.confidence * 100)}%
          {proposal.confidence < LOW_CONFIDENCE && ' — low confidence, check it carefully'}
        </p>
      )}
      {proposal.notes && <p className="rounded bg-gray-50 p-2 text-sm text-gray-700">{proposal.notes}</p>}
      <ReasoningDetail traces={proposal.reasoning} succeeded />
      {proposal.warnings && proposal.warnings.length > 0 && (
        <ul className="list-disc pl-5 text-sm text-amber-700">
          {proposal.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {proposal.review && <PhotoReviewList review={proposal.review} photos={current.photos} room={current.room} />}

      {!preview.ok ? (
        <p role="alert" className="text-sm text-red-700">
          This change can’t be applied to the current plan: {preview.issues.join('; ')}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <figure className="flex flex-col gap-1">
              <figcaption className="text-sm text-gray-600">Current</figcaption>
              {current.closet && preview.value.closet ? (
                <ClosetElevation closet={current.closet} frame={closetFrame} label="Current closet" />
              ) : (
                <PlanThumbnail room={current.room} items={current.items} bounds={bounds} label="Current plan" />
              )}
            </figure>
            <figure className="flex flex-col gap-1">
              <figcaption className="text-sm text-gray-600">Proposed</figcaption>
              {current.closet && preview.value.closet ? (
                <ClosetElevation closet={preview.value.closet} frame={closetFrame} label="Proposed closet" />
              ) : (
                <PlanThumbnail
                  room={preview.value.room}
                  items={preview.value.items}
                  bounds={bounds}
                  label="Proposed plan"
                  uncertainIds={uncertain}
                />
              )}
              {uncertain && uncertain.size > 0 && <p className="text-xs text-red-700">Dashed red: the photos disagree on it.</p>}
            </figure>
          </div>
          {proposal.source === 'llm' && current.photos.length > 0 && (proposal.review || proposal.patch.some((op) => op.path.startsWith('/room'))) && (
            <SourcePhotos projectId={projectId} photos={current.photos} />
          )}
          {changes.length === 0 ? (
            <p className="text-sm text-gray-600">No changes.</p>
          ) : (
            <ul className="flex flex-col gap-1 text-sm">
              {changes.map((c, i) => (
                <li key={i} className="flex gap-2">
                  <span className={`w-16 shrink-0 font-medium ${KIND_COLOR[c.kind]}`}>{c.kind}</span>
                  <span>{c.text}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {planErrors.length > 0 && (
        <div role="alert" className="text-sm text-red-700">
          <p>This change would leave the plan invalid, so it can’t be applied as-is:</p>
          <ul className="list-disc pl-5">
            {planErrors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
      {status.state === 'stale' && (
        <p role="alert" className="text-sm text-amber-700">
          {STALE_MESSAGE}. Discard this proposal and run it again.
        </p>
      )}
      {status.state === 'error' && (
        <p role="alert" className="text-sm text-red-700">
          Could not apply: {status.message}
        </p>
      )}

      <div className="flex gap-2">
        <button
          type="button"
          className="rounded bg-black px-4 py-2 text-white disabled:opacity-40"
          disabled={!canApply}
          title={online ? undefined : 'Offline'}
          onClick={apply}
        >
          {status.state === 'applying' ? 'Applying…' : 'Apply'}
        </button>
        <button type="button" className="rounded border px-4 py-2" onClick={onDiscard}>
          Discard
        </button>
      </div>
    </section>
  );
}

/** The photos a room from photos was read from, so the outline can be checked against them. */
function SourcePhotos({ projectId, photos }: { projectId: string; photos: Project['photos'] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const openIndex = photos.findIndex((p) => p.id === openId);
  return (
    <div role="group" aria-label="Your photos" className="flex flex-col gap-2">
      <p className="text-sm text-gray-600">Check the outline against your photos:</p>
      <ul className="flex gap-2 overflow-x-auto">
        {photos.map((p, i) => (
          <li key={p.id} className="shrink-0">
            <button
              type="button"
              aria-label={`Photo ${i + 1}${p.label ? `: ${p.label}` : ''}`}
              aria-expanded={p.id === openId}
              className={`block h-16 w-20 overflow-hidden rounded border-2 ${p.id === openId ? 'border-black' : 'border-transparent'}`}
              onClick={() => setOpenId((id) => (id === p.id ? null : p.id))}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- served by our API route, not a static asset */}
              <img src={photoUrl(projectId, p.id, 'thumb')} alt="" loading="lazy" className="h-full w-full object-cover" />
            </button>
          </li>
        ))}
      </ul>
      {openIndex >= 0 && (
        // eslint-disable-next-line @next/next/no-img-element -- served by our API route, not a static asset
        <img src={photoUrl(projectId, photos[openIndex].id)} alt={`Photo ${openIndex + 1}, full size`} className="block max-h-80 max-w-full self-start rounded" />
      )}
    </div>
  );
}

const KIND_COLOR = { added: 'text-green-700', removed: 'text-red-700', changed: 'text-blue-700' } as const;

function unionBounds(a: Project['room']['polygon'], b: Project['room']['polygon']): Bounds {
  return polygonBounds([...a, ...b] as Point[]);
}
