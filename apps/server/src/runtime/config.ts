import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { DEFAULT_COMFYUI_URL, DEFAULT_OLLAMA_URL, DEFAULT_OPENROUTER_URL } from '@bookwriter/shared';
import type { AppPaths } from './paths';

const UrlSchema = z.string().url().refine((u) => /^https?:\/\//i.test(u), 'Must be http(s) URL');

export const AppConfigSchema = z.object({
  libraryPath: z.string().min(1),
  ollamaBaseUrl: UrlSchema.default(DEFAULT_OLLAMA_URL),
  comfyuiBaseUrl: UrlSchema.default(DEFAULT_COMFYUI_URL),
  openrouterBaseUrl: UrlSchema.default(DEFAULT_OPENROUTER_URL),
  uiPreferences: z
    .object({
      lastBookId: z.string().nullable().optional(),
      lastBranchByBook: z.record(z.string()).optional(),
      theme: z.string().optional(),
    })
    .default({}),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

export interface ConfigLoadResult {
  config: AppConfig;
  recoveredFromCorrupt: boolean;
  created: boolean;
}

export function defaultConfig(paths: AppPaths): AppConfig {
  return {
    libraryPath: paths.defaultLibraryPath,
    ollamaBaseUrl: DEFAULT_OLLAMA_URL,
    comfyuiBaseUrl: DEFAULT_COMFYUI_URL,
    openrouterBaseUrl: DEFAULT_OPENROUTER_URL,
    uiPreferences: {},
  };
}

export function saveConfig(paths: AppPaths, config: AppConfig): AppConfig {
  const parsed = AppConfigSchema.parse(config);
  mkdirSync(dirname(paths.configFile), { recursive: true });
  const tmp = `${paths.configFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(parsed, null, 2), 'utf8');
  renameSync(tmp, paths.configFile);
  return parsed;
}

export function loadConfig(paths: AppPaths): ConfigLoadResult {
  const fallback = defaultConfig(paths);
  if (!existsSync(paths.configFile)) {
    saveConfig(paths, fallback);
    return { config: fallback, recoveredFromCorrupt: false, created: true };
  }
  try {
    const raw = JSON.parse(readFileSync(paths.configFile, 'utf8'));
    const merged = { ...fallback, ...raw, uiPreferences: { ...(raw?.uiPreferences ?? {}) } };
    const parsed = AppConfigSchema.parse(merged);
    return { config: parsed, recoveredFromCorrupt: false, created: false };
  } catch {
    // Corrupt/unparseable config: preserve the bad file for inspection and recover with defaults.
    try {
      const backup = `${paths.configFile}.corrupt-${Date.now()}`;
      renameSync(paths.configFile, backup);
    } catch {
      /* ignore */
    }
    saveConfig(paths, fallback);
    return { config: fallback, recoveredFromCorrupt: true, created: true };
  }
}
