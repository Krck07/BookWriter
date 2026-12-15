import { z } from 'zod';
import {
  CHAPTER_STATUSES,
  CHANGE_OPS,
  CHANGE_TARGET_KINDS,
  COVER_PRESETS,
  EDIT_PROPOSAL_KINDS,
  ENTITY_TYPES,
  IDEA_KINDS,
  OUTLINE_KINDS,
  PLANNING_MODES,
  POV_VALUES,
  TENSE_VALUES,
  THREAD_STATES,
  JOB_LANES,
  PROVIDER_IDS,
} from './enums';

// ---------- Document / BlockNote-compatible doc JSON ----------

export const BLOCK_TYPES = [
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'quote',
  'codeBlock',
  'divider',
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export const InlineTextSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
  styles: z.record(z.union([z.string(), z.boolean()])).optional(),
});
export type InlineText = z.infer<typeof InlineTextSchema>;

export const InlineLinkSchema = z.object({
  type: z.literal('link'),
  href: z.string(),
  content: z.array(InlineTextSchema),
});
export type InlineLink = z.infer<typeof InlineLinkSchema>;

export const InlineContentSchema = z.union([InlineTextSchema, InlineLinkSchema]);
export type InlineContent = z.infer<typeof InlineContentSchema>;

export interface DocBlock {
  id: string;
  type: BlockType;
  props?: Record<string, unknown>;
  content?: InlineContent[];
  children?: DocBlock[];
}

export const DocBlockSchema: z.ZodType<DocBlock> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    type: z.enum(BLOCK_TYPES),
    props: z.record(z.unknown()).optional(),
    content: z.array(InlineContentSchema).optional(),
    children: z.array(DocBlockSchema).optional(),
  }),
);

export const DocSchema = z
  .array(DocBlockSchema)
  .superRefine((blocks, ctx) => {
    const seen = new Set<string>();
    const walk = (list: DocBlock[]) => {
      for (const b of list) {
        if (seen.has(b.id)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate block id: ${b.id}` });
        }
        seen.add(b.id);
        if (b.children?.length) walk(b.children);
      }
    };
    walk(blocks);
  });
export type Doc = DocBlock[];

export const EditProposalTargetSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('blocks'), blockIds: z.array(z.string().min(1)).min(1) }),
  z.object({ scope: z.literal('whole_chapter') }),
  z.object({
    scope: z.literal('insert'),
    afterBlockId: z.string().min(1).optional(),
    beforeBlockId: z.string().min(1).optional(),
    position: z.enum(['start', 'end']).optional(),
  }),
]);
export type EditProposalTarget = z.infer<typeof EditProposalTargetSchema>;

export const EditProposalSchema = z.object({
  id: z.string(),
  chapterId: z.string(),
  threadId: z.string().nullable(),
  baseRevisionId: z.string().nullable(),
  kind: z.enum(EDIT_PROPOSAL_KINDS),
  instruction: z.string().nullable(),
  target: EditProposalTargetSchema.nullable(),
  proposal: z.array(DocBlockSchema),
  diffSummary: z.string().nullable(),
  status: z.enum(['pending', 'accepted', 'rejected', 'superseded', 'failed']),
  originRunId: z.string().nullable(),
  acceptedRevisionId: z.string().nullable(),
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
});
export type EditProposal = z.infer<typeof EditProposalSchema>;

// ---------- Style guide ----------

export const StyleGuideSchema = z.object({
  pov: z.enum(POV_VALUES).default('third_limited'),
  pov_notes: z.string().default(''),
  tense: z.enum(TENSE_VALUES).default('past'),
  tense_notes: z.string().default(''),
  genre: z.string().default(''),
  tone: z.string().default(''),
  prose_rules: z.array(z.string()).default([]),
  content_limits: z.string().default(''),
  audience: z.string().default(''),
  custom_notes: z.string().default(''),
});
export type StyleGuide = z.infer<typeof StyleGuideSchema>;

export const ArtStyleSchema = z.string().max(2000);

// ---------- Entity details / world draft ----------

export const EntityDetailsSchema = z.record(z.string());
export type EntityDetails = z.infer<typeof EntityDetailsSchema>;

export const ENTITY_DETAIL_KEYS: Record<string, string[]> = {
  character: ['appearance', 'personality', 'background', 'goals', 'motivation', 'conflicts', 'voice', 'secrets', 'arc_notes'],
  location: ['atmosphere', 'features', 'history', 'inhabitants', 'dangers'],
  faction: ['goals', 'beliefs', 'resources', 'methods', 'relations_notes'],
  item: ['appearance', 'significance', 'powers', 'history'],
  rule: ['statement', 'scope', 'exceptions', 'consequences'],
  lore: ['facts', 'sources', 'open_questions'],
  other: [],
};

export const WorldDraftEntitySchema = z.object({
  tempId: z.string().min(1),
  type: z.enum(ENTITY_TYPES),
  name: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  summary: z.string().default(''),
  details: z.record(z.string()).default({}),
});
export type WorldDraftEntity = z.infer<typeof WorldDraftEntitySchema>;

export const WorldDraftSchema = z
  .object({
    worldSummary: z.string().default(''),
    genre: z.string().default(''),
    tone: z.string().default(''),
    entities: z.array(WorldDraftEntitySchema).default([]),
    relations: z
      .array(
        z.object({
          from: z.string().min(1),
          to: z.string().min(1),
          kind: z.string().min(1).max(64),
          description: z.string().default(''),
        }),
      )
      .default([]),
    hooks: z.array(z.object({ title: z.string().min(1), description: z.string().default('') })).default([]),
  })
  .superRefine((v, ctx) => {
    const ids = new Set<string>();
    for (const e of v.entities) {
      if (ids.has(e.tempId)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate tempId ${e.tempId}` });
      ids.add(e.tempId);
    }
    for (const r of v.relations) {
      if (!ids.has(r.from)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown relation source ${r.from}` });
      if (!ids.has(r.to)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown relation target ${r.to}` });
    }
  });
export type WorldDraft = z.infer<typeof WorldDraftSchema>;

export const WorldAssistChangeSchema = z.object({
  targetKind: z.enum(CHANGE_TARGET_KINDS),
  op: z.enum(CHANGE_OPS),
  targetId: z.string().nullable().optional(),
  tempId: z.string().nullable().optional(),
  after: z.record(z.unknown()).nullable().optional(),
  rationale: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type WorldAssistChange = z.infer<typeof WorldAssistChangeSchema>;

export const WorldAssistResultSchema = z.object({
  reply: z.string().default(''),
  changes: z.array(WorldAssistChangeSchema).default([]),
});
export type WorldAssistResult = z.infer<typeof WorldAssistResultSchema>;

export const IdeasOutputSchema = z.object({
  ideas: z.array(z.object({ text: z.string().min(1) })).min(1).max(8),
});
export type IdeasOutput = z.infer<typeof IdeasOutputSchema>;

export const BeatsOutputSchema = z.object({
  beats: z.array(z.object({ text: z.string().min(1) })).min(1).max(12),
});
export type BeatsOutput = z.infer<typeof BeatsOutputSchema>;

export const ArcMilestoneInputSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1),
  summary: z.string().min(1),
});
export const ArcOutlineInputSchema = z.object({
  ending: z.string().min(1),
  milestones: z.array(ArcMilestoneInputSchema).min(1).max(20),
  notes: z.string().optional().default(''),
});
export type ArcOutlineInput = z.infer<typeof ArcOutlineInputSchema>;

export const ArcMilestoneSchema = z.object({ id: z.string(), title: z.string(), summary: z.string() });
export const ArcOutlineSchema = z.object({
  ending: z.string().min(1),
  milestones: z.array(ArcMilestoneSchema).max(20),
  notes: z.string().default(''),
});
export type ArcOutline = z.infer<typeof ArcOutlineSchema>;

export const BeatSchema = z.object({ id: z.string().min(1), text: z.string().min(1) });
export const BeatsSchema = z.array(BeatSchema).max(12);
export type Beat = z.infer<typeof BeatSchema>;

// ---------- Canon extraction ----------

export const CanonExtractionSchema = z.object({
  mentions: z
    .array(
      z.object({
        text: z.string().min(1),
        blockId: z.string().optional().default(''),
        entityId: z.string().nullable().optional(),
        confidence: z.number().min(0).max(1).optional(),
      }),
    )
    .default([]),
  timelineEvents: z
    .array(
      z.object({
        title: z.string().min(1),
        summary: z.string().default(''),
        participants: z.array(z.string()).default([]),
        details: z.record(z.string()).default({}),
      }),
    )
    .default([]),
  threadUpdates: z
    .array(
      z.object({
        action: z.enum(['open', 'resolve', 'update', 'abandon']),
        threadId: z.string().optional(),
        title: z.string().optional(),
        description: z.string().optional(),
      }),
    )
    .default([]),
  canonChanges: z
    .array(
      z.object({
        targetKind: z.enum(CHANGE_TARGET_KINDS),
        op: z.enum(CHANGE_OPS),
        targetId: z.string().nullable().optional(),
        tempId: z.string().nullable().optional(),
        after: z.record(z.unknown()).nullable().optional(),
        rationale: z.string().optional().default(''),
        confidence: z.number().min(0).max(1).optional(),
        excerpt: z.string().optional().default(''),
      }),
    )
    .default([]),
});
export type CanonExtraction = z.infer<typeof CanonExtractionSchema>;

export const EntityLinkingOutputSchema = z.object({
  resolutions: z
    .array(
      z.object({
        mentionId: z.string(),
        entityId: z.string().nullable(),
        confidence: z.number().min(0).max(1),
      }),
    )
    .default([]),
});

export const ChapterSummaryOutputSchema = z.object({
  summary: z.string().min(1),
  scenes: z.array(z.object({ chunkId: z.string(), summary: z.string() })).default([]),
});
export type ChapterSummaryOutput = z.infer<typeof ChapterSummaryOutputSchema>;

export const ImageBriefSchema = z.object({
  prompt: z.string().min(1),
  negativePrompt: z.string().default(''),
});
export type ImageBrief = z.infer<typeof ImageBriefSchema>;

// ---------- Context manifest ----------

export const ManifestItemSchema = z
  .object({
    kind: z.string(),
    id: z.string().optional(),
    tokens: z.number().optional(),
    reason: z.string().optional(),
    score: z.number().optional(),
    rawScore: z.number().optional(),
    band: z.enum(['high', 'mid', 'low']).optional(),
    snippet: z.string().optional(),
    chapterOrder: z.number().optional(),
    revisionId: z.string().optional(),
    signals: z.record(z.unknown()).optional(),
  })
  .passthrough();

export const ManifestSlotSchema = z.object({
  slot: z.string(),
  priority: z.number(),
  included: z.boolean(),
  tokens: z.number(),
  items: z.array(ManifestItemSchema),
  dropped: z.array(ManifestItemSchema).optional(),
  truncated: z.boolean().optional(),
  notes: z.array(z.string()).optional(),
});

export const ContextManifestSchema = z.object({
  version: z.literal(1),
  task: z.string(),
  branchId: z.string().nullable().optional(),
  chapterId: z.string().nullable().optional(),
  cutoff: z.number().nullable().optional(),
  model: z.object({
    provider: z.string(),
    model: z.string(),
    contextWindow: z.number(),
    outputReserve: z.number(),
    source: z.string().optional(),
  }),
  budget: z.object({
    contextWindow: z.number(),
    outputReserve: z.number(),
    usable: z.number(),
    estimatedUsed: z.number(),
    safetyMargin: z.number().optional(),
    estimator: z.string().optional(),
  }),
  slots: z.array(ManifestSlotSchema),
  pinsApplied: z.array(z.object({ targetKind: z.string(), targetId: z.string().nullable(), mode: z.string() })).default([]),
  fallbacks: z.array(z.record(z.unknown())).default([]),
  notes: z.array(z.string()).optional(),
});
export type ContextManifest = z.infer<typeof ContextManifestSchema>;

// ---------- Cover layout ----------

const TextLayerInput = z.object({
  text: z.string().default(''),
  size: z.number().min(0.01).max(0.5),
  color: z.string(),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  maxWidth: z.number().min(0.1).max(1).default(0.8),
  align: z.enum(['left', 'center', 'right']).default('center'),
  lineHeight: z.number().min(0.8).max(2.5).default(1.1),
  shadow: z.boolean().optional(),
  font: z.string().optional(),
});

export const CoverLayoutSchema = z.object({
  fonts: z.object({
    title: z.string().default('cinzel_bold'),
    subtitle: z.string().default('inter_medium'),
    author: z.string().default('lora_regular'),
  }),
  title: TextLayerInput,
  subtitle: TextLayerInput,
  author: TextLayerInput,
  scrim: z
    .object({
      enabled: z.boolean().default(false),
      position: z.enum(['top', 'bottom', 'full']).default('top'),
      opacity: z.number().min(0).max(1).default(0.35),
      color: z.string().default('#000000'),
    })
    .default({ enabled: false, position: 'top', opacity: 0.35, color: '#000000' }),
});
export type CoverLayout = z.infer<typeof CoverLayoutSchema>;

export const CoverCompositionInputSchema = z.object({
  compositionId: z.string().optional(),
  title: z.string().max(300).optional(),
  subtitle: z.string().max(300).nullable().optional(),
  author: z.string().max(300).nullable().optional(),
  preset: z.enum(COVER_PRESETS).optional(),
  layout: CoverLayoutSchema.optional(),
});

// ---------- DTO schemas ----------

export const CreateBookSchema = z.object({
  title: z.string().max(300).optional().default('Untitled Book'),
  authorName: z.string().max(300).optional(),
});

export const UpdateBookSchema = z.object({
  title: z.string().min(1).max(300).optional(),
  authorName: z.string().max(300).nullable().optional(),
  premise: z.string().max(4000).nullable().optional(),
  planningMode: z.enum(PLANNING_MODES).optional(),
  styleGuide: StyleGuideSchema.partial().optional(),
  artStyleText: z.string().max(2000).optional(),
  targetWordCount: z.number().int().positive().nullable().optional(),
  targetChapterCount: z.number().int().positive().nullable().optional(),
});

export const ForkBranchSchema = z.object({
  fromBranchId: z.string().min(1),
  chapterId: z.string().optional(),
  orderIndex: z.number().int().min(0).optional(),
  name: z.string().min(1).max(100),
  note: z.string().max(1000).optional(),
});

export const CreateEntitySchema = z.object({
  type: z.enum(ENTITY_TYPES),
  name: z.string().min(1).max(300),
  aliases: z.array(z.string().max(200)).optional().default([]),
  summary: z.string().max(4000).optional().default(''),
  details: z.record(z.string()).optional().default({}),
  lockedFields: z.array(z.string()).optional(),
});

export const UpdateEntitySchema = z.object({
  type: z.enum(ENTITY_TYPES).optional(),
  name: z.string().min(1).max(300).optional(),
  aliases: z.array(z.string().max(200)).optional(),
  summary: z.string().max(4000).optional(),
  details: z.record(z.string()).optional(),
  lockedFields: z.array(z.string()).optional(),
});

export const RelationInputSchema = z.object({
  fromEntityId: z.string().min(1),
  toEntityId: z.string().min(1),
  kind: z.string().min(1).max(64),
  description: z.string().max(2000).optional().default(''),
});

export const ThreadInputSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(4000).optional().default(''),
  state: z.enum(THREAD_STATES).optional().default('open'),
});

export const WorldProfileInputSchema = z.object({
  summary: z.string().max(8000).optional(),
  genre: z.string().max(200).optional(),
  tone: z.string().max(200).optional(),
});

export const WorldSeedRequestSchema = z.object({
  seedText: z.string().max(12000).optional().default(''),
  guidance: z
    .object({
      tone: z.string().optional(),
      genre: z.string().optional(),
      characterCount: z.number().int().min(0).max(20).optional(),
      locationCount: z.number().int().min(0).max(20).optional(),
      factionCount: z.number().int().min(0).max(20).optional(),
      extras: z.string().optional(),
    })
    .optional(),
});

export const WorldAssistRequestSchema = z.object({
  message: z.string().min(1).max(4000),
  threadId: z.string().optional(),
  selectedEntityId: z.string().optional(),
  selectedField: z.string().optional(),
});

export const RegenerateEntitySchema = z.object({
  action: z.literal('regenerate').default('regenerate'),
  field: z.string().optional(),
  instruction: z.string().max(2000).optional().default(''),
});

export const MergeEntitiesSchema = z.object({
  survivorId: z.string().min(1),
  mergedId: z.string().min(1),
  preview: z
    .object({
      name: z.string().optional(),
      aliases: z.array(z.string()).optional(),
      summary: z.string().optional(),
      details: z.record(z.string()).optional(),
    })
    .optional(),
});

export const ChangeDecisionSchema = z.object({}).optional();

export const IdeaInputSchema = z.object({
  kind: z.enum(IDEA_KINDS),
  text: z.string().min(1).max(4000),
  parentChapterId: z.string().nullable().optional(),
});

export const CreateChapterSchema = z.object({
  ideaId: z.string().optional(),
  text: z.string().min(1).max(4000).optional(),
  title: z.string().max(300).optional(),
});

export const UpdateChapterSchema = z.object({
  title: z.string().max(300).optional(),
  premise: z.string().max(4000).optional(),
  beats: z.array(BeatSchema).max(12).optional(),
  status: z.enum(CHAPTER_STATUSES).optional(),
});

export const GenerateBeatsSchema = z.object({ steerNote: z.string().max(2000).optional() });
export const GenerateIdeasSchema = z.object({
  steerNote: z.string().max(2000).optional(),
  parentChapterId: z.string().optional(),
});
export const GenerateOutlinesSchema = z.object({
  kind: z.enum(OUTLINE_KINDS),
  steerNote: z.string().max(2000).optional(),
  endingId: z.string().optional(),
});

export const OutlineInputSchema = z.object({
  contentMd: z.string().max(8000).optional(),
  content: z
    .object({
      ending: z.string().min(1),
      milestones: z.array(ArcMilestoneInputSchema).max(20),
      notes: z.string().optional(),
    })
    .optional(),
});

export const SaveRevisionSchema = z.object({
  docJson: DocSchema,
  label: z.string().max(300).nullable().optional(),
});
export const RestoreRevisionSchema = z.object({ revisionId: z.string().min(1) });
export const GenerateDraftSchema = z.object({ steerNote: z.string().max(4000).optional() });

export const ChatMessageScopeSchema = EditProposalTargetSchema;
export const PostChatMessageSchema = z.object({
  content: z.string().min(1).max(4000),
  scope: ChatMessageScopeSchema,
  baseRevisionId: z.string().nullable().optional(),
});

export const ManualMentionSchema = z.object({
  blockId: z.string().min(1),
  startOffset: z.number().int().min(0),
  endOffset: z.number().int().min(1),
  mentionText: z.string().min(1),
  entityId: z.string().min(1),
});

export const ConfirmMentionSchema = z.object({ entityId: z.string().min(1) });

export const ContextPinSchema = z.object({
  branchId: z.string().min(1),
  targetKind: z.enum(['entity', 'thread', 'timeline_event', 'note']),
  targetId: z.string().nullable().optional(),
  mode: z.enum(['always_include', 'never_include']),
  note: z.string().max(500).optional(),
});

export const ModelProfileSchema = z.object({
  task: z.string(),
  provider: z.enum(PROVIDER_IDS),
  model: z.string().min(1),
  fallbackProvider: z.enum(PROVIDER_IDS).nullable().optional(),
  fallbackModel: z.string().nullable().optional(),
  params: z.record(z.unknown()).optional().default({}),
  contextWindowOverride: z.number().int().positive().nullable().optional(),
});

export const PutModelProfilesSchema = z.object({
  profiles: z.array(ModelProfileSchema),
});

export const OpenRouterKeySchema = z.object({ key: z.string().min(8).max(500) });

export const EmbeddingSettingsSchema = z.object({
  provider: z.enum(PROVIDER_IDS),
  model: z.string().min(1),
  dim: z.number().int().positive().optional(),
});

export const ImageProviderConfigSchema = z.object({
  provider: z.enum(['openrouter', 'comfyui', 'mock']).nullable().optional(),
  model: z.string().nullable().optional(),
  workflow: z.string().nullable().optional(),
  checkpoint: z.string().nullable().optional(),
  fallback: z
    .object({
      provider: z.enum(['openrouter', 'comfyui', 'mock']),
      model: z.string().nullable().optional(),
      workflow: z.string().nullable().optional(),
      checkpoint: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

export const ImageDefaultsSchema = z.object({
  cover: ImageProviderConfigSchema.optional(),
  scene: ImageProviderConfigSchema.optional(),
  aspectScene: z.enum(['3:2', '16:9', '1:1']).optional().default('3:2'),
  resolution: z.string().optional(),
});
export type ImageDefaults = z.infer<typeof ImageDefaultsSchema>;

export const SceneBriefRequestSchema = z.object({
  blockIds: z.array(z.string()).optional(),
  instruction: z.string().max(2000).optional(),
  aspectRatio: z.enum(['3:2', '16:9', '1:1']).optional(),
});

export const SceneGenerateSchema = z.object({
  prompt: z.string().min(1).max(8000),
  negativePrompt: z.string().max(2000).optional().default(''),
  provider: z.enum(['openrouter', 'comfyui', 'mock']).optional(),
  model: z.string().nullable().optional(),
  aspectRatio: z.enum(['3:2', '16:9', '1:1']).optional(),
  resolution: z.string().optional(),
  referenceImageIds: z.array(z.string()).optional().default([]),
  anchor: z.object({ blockId: z.string().min(1), after: z.boolean().optional() }).optional(),
});

export const ExportRequestSchema = z.object({
  format: z.enum(['epub', 'pdf']),
  branchId: z.string().min(1),
  chapterIds: z.array(z.string()).optional(),
  includeImages: z.boolean().optional().default(true),
  includeCover: z.boolean().optional().default(true),
  pageSize: z.enum(['6x9', '5.5x8.5', 'a5']).optional().default('6x9'),
});

export const DemoJobSchema = z.object({
  scenario: z.enum(['ok', 'invalid', 'fail', 'slow']).optional().default('ok'),
  delayMs: z.number().int().min(0).max(1000).optional().default(12),
});

export const CreateBranchSchema = z.object({ name: z.string().min(1).max(100), note: z.string().max(1000).optional() });
