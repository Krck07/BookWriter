import type { ProviderId, RunProvider, ImageProviderId, Usage } from '@bookwriter/shared';
export type { Usage };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface TextRequest {
  task: string;
  model: string;
  messages: ChatMessage[];
  params: {
    temperature?: number;
    maxOutputTokens?: number;
    topP?: number;
    stop?: string[];
    numCtx?: number;
    jsonMode?: boolean;
    jsonSchema?: unknown;
  };
  /** Server-side structured helpers for the mock provider; never sent to real providers. */
  taskInput?: Record<string, unknown>;
  /** True when this call is the single validation-repair retry. */
  repair?: boolean;
}

export interface TextModelInfo {
  id: string;
  label?: string;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  capabilities?: string[];
  pricing?: unknown;
}

export type TextStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done' };

export interface TextProvider {
  id: ProviderId;
  listModels(signal?: AbortSignal): Promise<TextModelInfo[]>;
  generateText(req: TextRequest, signal: AbortSignal): AsyncIterable<TextStreamEvent>;
}

export interface EmbeddingModelInfo {
  id: string;
  dim?: number | null;
  contextWindow?: number | null;
}

export interface EmbeddingRequest {
  model: string;
  inputs: string[];
}

export interface EmbeddingResult {
  vectors: Float32Array[];
  dim: number;
  model: string;
  usage?: Usage;
}

export interface EmbeddingProvider {
  id: ProviderId;
  listEmbeddingModels(signal?: AbortSignal): Promise<EmbeddingModelInfo[]>;
  embed(req: EmbeddingRequest, signal?: AbortSignal): Promise<EmbeddingResult>;
}

export interface ImageModelCapability {
  id: string;
  label?: string;
  aspectRatios?: string[];
  resolutions?: string[];
  sizes?: string[];
  supportsReferences?: boolean;
  maxReferences?: number;
  priceHint?: string;
  providerOptions?: Record<string, unknown>;
}

export interface ImageDiscovery {
  models: ImageModelCapability[];
  workflows?: string[];
  checkpoints?: string[];
  device?: string;
  raw?: unknown;
}

export interface ImageRequest {
  kind: 'cover' | 'scene';
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  model?: string;
  workflow?: string;
  checkpoint?: string;
  seed?: number;
  referenceImageIds?: string[];
  references?: Array<{ bytes: Uint8Array; mime: string; fileName: string }>;
  taskInput?: Record<string, unknown>;
}

export interface ImageProgressEvent {
  stage: string;
  label?: string;
  current?: number;
  total?: number;
  fraction?: number;
  indeterminate?: boolean;
}

export interface ImageResult {
  bytes: Uint8Array;
  mime: string;
  width?: number;
  height?: number;
  usage?: Record<string, unknown>;
}

export interface ImageProvider {
  id: ImageProviderId;
  discover(signal?: AbortSignal): Promise<ImageDiscovery>;
  generateImage(
    req: ImageRequest,
    opts: { signal?: AbortSignal; onProgress?: (p: ImageProgressEvent) => void },
  ): Promise<ImageResult>;
}

export interface ProviderAdapterSet {
  ollama: TextProvider & EmbeddingProvider;
  openrouter: TextProvider & EmbeddingProvider;
  mock: TextProvider & EmbeddingProvider;
  images: Record<ImageProviderId, ImageProvider>;
}

export function runProviderFor(provider: ProviderId): RunProvider {
  return provider;
}
