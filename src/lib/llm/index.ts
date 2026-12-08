/**
 * Re-exports for the LLM provider layer. The app should only ever import
 * from this module — never from a vendor SDK or specific implementation.
 */
export type { LLMProvider, ProviderConfig, TextRequest, ImageAttachment, VisionRequest } from './provider';
export type { ReasoningTrace } from './reasoning';
export { OpenAICompatibleProvider, LLMResponseError, LLMRequestError, LLMRateLimitError, LLMNotConfiguredError, providerFromEnv } from './openai-compatible';
export { extractRoom, ExtractionError, type ExtractRoomResult, type MeasurementInput } from './extract';
export { refinePlan, RefinementError, type RefineResult } from './refine';
export { readPhotoWalls, resolveWall, PhotoReadError, type PhotoReading, type WallReading, type ReadElement } from './read-photo';
export { readRoom, ReadRoomError, MAX_RESOLVE_CALLS, type ReadRoomResult, type ReadReportWall } from './read-room';
export { refineCloset, type ClosetRefineResult } from './closet';
