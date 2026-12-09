import { withCloset } from '../closet/commands';
import { parseTraces, type ReasoningTrace } from '../llm/reasoning';
import { planToJsonPatch } from './diff';
import { parsePhotoReview, type ReviewWall } from './photo-review';
import type { Closet, Finishes, JsonPatchOp, PlacedItem, Pricing, Project, Room } from './schemas';

/** A proposed edit awaiting the user's confirmation in the diff preview. */
export interface Proposal {
  patch: JsonPatchOp[];
  /** Revision the patch was computed against; the server rejects it if the plan has moved on. */
  baseRevision: number;
  summary: string;
  source: 'user' | 'llm';
  /** LLM proposals only. */
  confidence?: number;
  notes?: string;
  warnings?: string[];
  /** The models' reasoning behind the proposal, oldest first. */
  reasoning?: ReasoningTrace[];
  /** Photo reading only: what each wall's photos showed and what it became. */
  review?: ReviewWall[];
}

/** Propose a user edit to the room and/or the placed items. */
export function proposalForPlan(
  project: Project,
  change: { room?: Room; items?: PlacedItem[] },
  summary: string
): Proposal {
  const next = { ...project, room: change.room ?? project.room, items: change.items ?? project.items };
  return { patch: planToJsonPatch(project, next), baseRevision: project.revision, summary, source: 'user' };
}

/** Propose a user edit to a closet project's closet (its footprint follows). */
export function proposalForCloset(project: Project, closet: Closet, summary: string): Proposal {
  return { patch: planToJsonPatch(project, withCloset(project, closet)), baseRevision: project.revision, summary, source: 'user' };
}

/** Propose a user edit to the estimate's prices; `undefined` goes back to the defaults. */
export function proposalForPricing(project: Project, pricing: Pricing | undefined, summary: string): Proposal {
  const { pricing: _old, ...rest } = project;
  const next: Project = pricing ? { ...rest, pricing } : rest;
  return { patch: planToJsonPatch(project, next), baseRevision: project.revision, summary, source: 'user' };
}

/** Propose a user edit to the kitchen's finishes; `undefined` goes back to the standard look. */
export function proposalForFinishes(project: Project, finishes: Finishes | undefined, summary: string): Proposal {
  const { finishes: _old, ...rest } = project;
  const next: Project = finishes ? { ...rest, finishes } : rest;
  return { patch: planToJsonPatch(project, next), baseRevision: project.revision, summary, source: 'user' };
}

/** Propose showing lengths in other units. The geometry stays in mm; only how it is shown and typed changes. */
export function proposalForUnits(project: Project, units: Project['units'], summary: string): Proposal {
  return { patch: planToJsonPatch(project, { ...project, units }), baseRevision: project.revision, summary, source: 'user' };
}

/** Propose replacing the project's room (e.g. from the manual sketch). */
export function proposalForRoom(project: Project, room: Room, summary: string): Proposal {
  return proposalForPlan(project, { room }, summary);
}

/** The fields of POST /api/projects/[id]/extract's response a proposal needs. */
export interface ExtractionResponse {
  patch: JsonPatchOp[];
  baseRevision: number;
  confidence: number;
  notes: string;
  warnings: string[];
  /** The models' reasoning, when they gave any. */
  reasoning?: unknown;
}

export function proposalFromExtraction(r: ExtractionResponse): Proposal {
  return {
    patch: r.patch,
    baseRevision: r.baseRevision,
    summary: 'Room from photos',
    source: 'llm',
    confidence: r.confidence,
    notes: r.notes,
    warnings: r.warnings,
    ...withTraces(r.reasoning),
  };
}

/** The fields of the read job's result a proposal needs. */
export interface ReadingResponse {
  patch: JsonPatchOp[];
  baseRevision: number;
  summary: string;
  confidence: number;
  notes: string;
  warnings: string[];
  /** The models' reasoning, when they gave any. */
  reasoning?: unknown;
  /** Per wall, what each element became (`ReviewWall[]`); checked before use. */
  report?: unknown;
}

export function proposalFromReading(r: ReadingResponse): Proposal {
  const review = parsePhotoReview(r.report);
  return {
    patch: r.patch,
    baseRevision: r.baseRevision,
    summary: r.summary,
    source: 'llm',
    confidence: r.confidence,
    notes: r.notes,
    warnings: r.warnings,
    ...withTraces(r.reasoning),
    ...(review ? { review } : {}),
  };
}

const withTraces = (value: unknown) => {
  const reasoning = parseTraces(value);
  return reasoning ? { reasoning } : {};
};

/** The fields of POST /api/projects/[id]/refine's response a proposal needs. */
export interface RefinementResponse {
  patch: JsonPatchOp[];
  baseRevision: number;
  summary: string;
  reply: string;
  warnings: string[];
  /** The models' reasoning, when they gave any (shown in the chat, not on the proposal). */
  reasoning?: unknown;
}

export function proposalFromRefinement(r: RefinementResponse): Proposal {
  return {
    patch: r.patch,
    baseRevision: r.baseRevision,
    summary: r.summary || 'Chat edit',
    source: 'llm',
    ...(r.reply ? { notes: r.reply } : {}),
    warnings: r.warnings,
  };
}
