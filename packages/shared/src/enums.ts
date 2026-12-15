export const ENTITY_TYPES = ['character', 'location', 'faction', 'item', 'rule', 'lore', 'other'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const ENTITY_VERSION_STATUSES = ['proposed', 'canon', 'archived', 'deleted'] as const;
export type EntityVersionStatus = (typeof ENTITY_VERSION_STATUSES)[number];

export const ENTITY_SOURCE_KINDS = [
  'ai_world_seed',
  'ai_world_assist',
  'manual_staging_edit',
  'world_commit',
  'manual_world_edit',
  'ai_chapter_change',
  'merge',
  'restore',
  'import',
  'fork_baseline',
] as const;
export type EntitySourceKind = (typeof ENTITY_SOURCE_KINDS)[number];

export const RELATION_SOURCE_KINDS = [
  'ai_world_seed',
  'ai_world_assist',
  'manual_staging_edit',
  'world_commit',
  'manual_world_edit',
  'ai_chapter_change',
  'fork_baseline',
] as const;
export type RelationSourceKind = (typeof RELATION_SOURCE_KINDS)[number];

export const THREAD_SOURCE_KINDS = [
  'ai_world_seed',
  'ai_world_assist',
  'manual_staging_edit',
  'world_commit',
  'manual_world_edit',
  'ai_chapter_change',
  'fork_baseline',
] as const;
export type ThreadSourceKind = (typeof THREAD_SOURCE_KINDS)[number];

export const TIMELINE_SOURCE_KINDS = ['ai_chapter_change', 'manual', 'fork_baseline', 'world_commit'] as const;
export type TimelineSourceKind = (typeof TIMELINE_SOURCE_KINDS)[number];

export const THREAD_STATES = ['open', 'resolved', 'abandoned'] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

export const CANON_STATUSES = ['proposed', 'canon'] as const;
export type CanonStatus = (typeof CANON_STATUSES)[number];

export const CHANGE_OPS = ['add', 'update', 'delete'] as const;
export type ChangeOp = (typeof CHANGE_OPS)[number];

export const CHANGE_TARGET_KINDS = ['entity', 'relation', 'thread', 'timeline_event', 'world_profile'] as const;
export type ChangeTargetKind = (typeof CHANGE_TARGET_KINDS)[number];

export const CHANGE_SET_SCOPES = ['world_draft', 'world_canon', 'chapter_canon'] as const;
export type ChangeSetScope = (typeof CHANGE_SET_SCOPES)[number];

export const CHANGE_SET_STATUSES = ['pending', 'partially_accepted', 'accepted', 'rejected', 'superseded', 'conflict'] as const;
export type ChangeSetStatus = (typeof CHANGE_SET_STATUSES)[number];

export const CHANGE_STATUSES = ['pending', 'accepted', 'rejected', 'conflict', 'superseded'] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

export const PLANNING_MODES = ['discovery', 'outlined'] as const;
export type PlanningMode = (typeof PLANNING_MODES)[number];

export const OUTLINE_KINDS = ['ending', 'arc'] as const;
export type OutlineKind = (typeof OUTLINE_KINDS)[number];

export const OUTLINE_STATUSES = ['candidate', 'active', 'superseded', 'rejected'] as const;
export type OutlineStatus = (typeof OUTLINE_STATUSES)[number];

export const ORIGINS = ['ai', 'user'] as const;
export type Origin = (typeof ORIGINS)[number];

export const IDEA_KINDS = ['book_premise', 'chapter_premise'] as const;
export type IdeaKind = (typeof IDEA_KINDS)[number];

export const IDEA_STATUSES = ['candidate', 'selected', 'rejected', 'superseded'] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];

export const CHAPTER_STATUSES = ['planned', 'drafted', 'final'] as const;
export type ChapterStatus = (typeof CHAPTER_STATUSES)[number];

export const BEAT_CANDIDATE_STATUSES = ['candidate', 'selected', 'superseded', 'discarded'] as const;
export type BeatCandidateStatus = (typeof BEAT_CANDIDATE_STATUSES)[number];

export const REVISION_CREATED_BY = ['user', 'ai', 'ai_edit', 'restore', 'import'] as const;
export type RevisionCreatedBy = (typeof REVISION_CREATED_BY)[number];

export const CHAPTER_REVISION_KINDS = ['manual', 'ai_draft_accepted', 'ai_edit_accepted', 'restore', 'import'] as const;
export type ChapterRevisionKind = (typeof CHAPTER_REVISION_KINDS)[number];

export const EDIT_PROPOSAL_KINDS = ['full_draft', 'replace_selection', 'insert_blocks', 'rewrite_chapter'] as const;
export type EditProposalKind = (typeof EDIT_PROPOSAL_KINDS)[number];

export const EDIT_PROPOSAL_STATUSES = ['pending', 'accepted', 'rejected', 'superseded', 'failed'] as const;
export type EditProposalStatus = (typeof EDIT_PROPOSAL_STATUSES)[number];

export const CHAT_SCOPES = ['chapter_edit', 'world_assist'] as const;
export type ChatScope = (typeof CHAT_SCOPES)[number];

export const CHAT_ROLES = ['user', 'assistant', 'system'] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];

export const EMBEDDING_OWNER_KINDS = [
  'entity_version',
  'relation',
  'thread_version',
  'timeline_event',
  'revision_chunk',
  'revision_memory',
  'world_profile',
] as const;
export type EmbeddingOwnerKind = (typeof EMBEDDING_OWNER_KINDS)[number];

export const MENTION_METHODS = ['alias_rule', 'embedding_similarity', 'llm_extraction', 'user'] as const;
export type MentionMethod = (typeof MENTION_METHODS)[number];

export const MENTION_STATUSES = ['auto', 'pending', 'confirmed', 'rejected'] as const;
export type MentionStatus = (typeof MENTION_STATUSES)[number];

export const PROVIDER_IDS = ['ollama', 'openrouter', 'mock'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const RUN_PROVIDERS = ['ollama', 'openrouter', 'mock', 'comfyui', 'typst', 'local'] as const;
export type RunProvider = (typeof RUN_PROVIDERS)[number];

export const IMAGE_PROVIDER_IDS = ['openrouter', 'comfyui', 'mock'] as const;
export type ImageProviderId = (typeof IMAGE_PROVIDER_IDS)[number];

export const IMAGE_RECORD_PROVIDERS = ['openrouter', 'comfyui', 'typst', 'upload', 'mock'] as const;
export type ImageRecordProvider = (typeof IMAGE_RECORD_PROVIDERS)[number];

export const IMAGE_KINDS = ['cover_art', 'cover_final', 'scene_insert', 'entity_reference', 'upload'] as const;
export type ImageKind = (typeof IMAGE_KINDS)[number];

export const IMAGE_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type ImageStatus = (typeof IMAGE_STATUSES)[number];

export const JOB_LANES = [
  'text_local',
  'text_remote',
  'embedding_local',
  'embedding_remote',
  'image_comfyui',
  'image_remote',
  'maintenance',
] as const;
export type JobLane = (typeof JOB_LANES)[number];

export const JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const RUN_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['completed', 'failed', 'cancelled', 'interrupted'];

export const TEXT_TASKS = [
  'world_seed',
  'world_assist',
  'book_premise',
  'ending_ideas',
  'arc_outline',
  'chapter_premise',
  'chapter_beats',
  'chapter_draft',
  'chapter_chat_edit',
  'chapter_summary',
  'canon_extraction',
  'entity_linking',
  'arc_recap',
  'image_brief',
] as const;
export type TextTask = (typeof TEXT_TASKS)[number];

export const JOB_KINDS = [
  ...TEXT_TASKS,
  'embed_book',
  'embed_owner',
  'image_cover',
  'image_scene',
  'image_compose',
  'export_epub',
  'export_pdf',
  'fork_branch_copy',
  'prune_maintenance',
  'rebuild_derived',
  'demo_stream',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const TASK_GROUPS: Record<TextTask, 'planning' | 'prose' | 'memory' | 'world' | 'images'> = {
  world_seed: 'world',
  world_assist: 'world',
  book_premise: 'planning',
  ending_ideas: 'planning',
  arc_outline: 'planning',
  chapter_premise: 'planning',
  chapter_beats: 'planning',
  chapter_draft: 'prose',
  chapter_chat_edit: 'prose',
  chapter_summary: 'memory',
  canon_extraction: 'memory',
  entity_linking: 'memory',
  arc_recap: 'memory',
  image_brief: 'images',
};

export const TASK_DEFAULTS: Record<TextTask, { temperature: number; maxOutputTokens: number; json: boolean }> = {
  world_seed: { temperature: 0.9, maxOutputTokens: 4500, json: true },
  world_assist: { temperature: 0.7, maxOutputTokens: 2500, json: true },
  book_premise: { temperature: 0.95, maxOutputTokens: 900, json: true },
  ending_ideas: { temperature: 0.9, maxOutputTokens: 900, json: true },
  arc_outline: { temperature: 0.8, maxOutputTokens: 1800, json: true },
  chapter_premise: { temperature: 0.95, maxOutputTokens: 900, json: true },
  chapter_beats: { temperature: 0.8, maxOutputTokens: 1200, json: true },
  chapter_draft: { temperature: 0.85, maxOutputTokens: 4096, json: false },
  chapter_chat_edit: { temperature: 0.75, maxOutputTokens: 3000, json: false },
  chapter_summary: { temperature: 0.3, maxOutputTokens: 1000, json: true },
  canon_extraction: { temperature: 0.2, maxOutputTokens: 3500, json: true },
  entity_linking: { temperature: 0.1, maxOutputTokens: 800, json: true },
  arc_recap: { temperature: 0.3, maxOutputTokens: 700, json: false },
  image_brief: { temperature: 0.8, maxOutputTokens: 700, json: true },
};

export const SSE_EVENT_TYPES = [
  'run.started',
  'run.phase',
  'run.delta',
  'run.item',
  'run.progress',
  'run.usage',
  'run.result',
  'run.completed',
  'run.failed',
  'run.cancelled',
] as const;
export type SseEventType = (typeof SSE_EVENT_TYPES)[number];

export const ERROR_CODES = [
  'not_configured',
  'provider_unreachable',
  'auth_failed',
  'payment_required',
  'rate_limited',
  'model_not_found',
  'context_overflow',
  'invalid_output',
  'timeout',
  'invalid_workflow',
  'provider_error',
  'cancelled',
  'interrupted',
  'conflict_stale',
  'locked_field',
  'validation_failed',
  'not_found',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const COVER_PRESETS = ['classic_serif', 'modern_minimal', 'epic_fantasy'] as const;
export type CoverPreset = (typeof COVER_PRESETS)[number];

export const POV_VALUES = ['first', 'third_limited', 'third_omniscient', 'second', 'custom'] as const;
export const TENSE_VALUES = ['past', 'present', 'custom'] as const;

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  [key: string]: unknown;
}
