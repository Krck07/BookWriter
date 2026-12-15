import { existsSync, readFileSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppError } from '@bookwriter/shared';
import { Db, openLibraryDb, runDailyBackupIfDue } from './db';
import { Logger } from './logging/logger';
import { loadConfig, saveConfig, type AppConfig } from './runtime/config';
import { ensureLibraryLayout, resolvePaths, type AppPaths, type LibraryLayout } from './runtime/paths';
import { DpapiEncryptor, SecretStore, type Encryptor } from './security/secrets';
import { SessionManager } from './security/session';
import { RunEventHub } from './jobs/hub';
import { JobService } from './jobs/runner';
import { createHandlers } from './jobs/handlers';
import type { JobHandler } from './jobs/types';
import { Gateway } from './providers/gateway';
import { MockEmbeddingProvider, MockImageProvider, MockTextProvider } from './providers/mock';
import { OllamaAdapter } from './providers/ollama';
import { OpenRouterAdapter, OpenRouterImageProvider } from './providers/openrouter';
import { ComfyUiAdapter } from './providers/comfyui';
import { DEFAULT_COMFY_WORKFLOWS, type ComfyWorkflowTemplate } from './providers/workflows';
import type { EmbeddingProvider, ProviderAdapterSet, TextProvider } from './providers/types';
import { SettingsService } from './services/settings';
import { ProviderService } from './services/providers';
import { BooksService } from './services/books';
import { ChangeSetService } from './services/changeSets';
import { WorldService } from './services/world';
import { PlanningService } from './services/planning';
import { ChapterService } from './services/chapters';
import { ContextBuilder } from './services/context';
import { EmbeddingService } from './services/embeddings';
import { RetrievalService } from './services/retrieval';
import { RecapService } from './services/recap';
import { MemoryService } from './services/memory';
import { BranchService } from './services/branching';
import { ImageService } from './services/images';
import { CoverService } from './services/covers';
import { ExportService } from './services/exports';
import { BackupService } from './services/backups';

export interface Services {
  settings: SettingsService;
  providers: ProviderService;
  books: BooksService;
  changeSets: ChangeSetService;
  world: WorldService;
  planning: PlanningService;
  chapters: ChapterService;
  contextBuilder: ContextBuilder;
  embeddings: EmbeddingService;
  retrieval: RetrievalService;
  recap: RecapService;
  memory: MemoryService;
  branching: BranchService;
  images: ImageService;
  covers: CoverService;
  exports: ExportService;
  backups: BackupService;
}

export interface AppContextOptions {
  paths?: AppPaths;
  config?: AppConfig;
  libraryPath?: string;
  db?: Db;
  allowMock?: boolean;
  mockDelayMs?: number;
  encryptor?: Encryptor;
  quiet?: boolean;
  startWorker?: boolean;
  launchToken?: string;
  librariesRoot?: string;
  logger?: Logger;
  runDailyBackup?: boolean;
}

function composeMockProvider(delayMs: number): TextProvider & EmbeddingProvider {
  const text = new MockTextProvider({ delayMs });
  const emb = new MockEmbeddingProvider();
  return {
    id: 'mock',
    listModels: (signal) => text.listModels(signal),
    generateText: (req, signal) => text.generateText(req, signal),
    listEmbeddingModels: (signal) => emb.listEmbeddingModels(signal),
    embed: (req, signal) => emb.embed(req, signal),
  };
}

export class AppContext {
  paths: AppPaths;
  config: AppConfig;
  library: LibraryLayout;
  db: Db;
  logger: Logger;
  secrets: SecretStore;
  session: SessionManager;
  hub: RunEventHub;
  jobs: JobService;
  gateway: Gateway;
  adapters: ProviderAdapterSet;
  allowMock: boolean;
  mockDelayMs: number;
  port: number | null = null;
  services!: Services;
  handlers: Record<string, JobHandler>;
  private encryptor: Encryptor;
  private options: AppContextOptions;

  constructor(opts: AppContextOptions = {}) {
    this.options = opts;
    this.paths = opts.paths ?? resolvePaths();
    const loaded = opts.config ?? loadConfig(this.paths).config;
    let config = loaded;
    if (opts.libraryPath) config = { ...config, libraryPath: resolve(opts.libraryPath) };
    this.config = config;
    this.library = ensureLibraryLayout(this.config.libraryPath);
    this.logger = opts.logger ?? new Logger({ dir: this.library.logsDir, console: opts.quiet !== true });
    if (opts.db) {
      this.db = opts.db;
    } else {
      const opened = openLibraryDb(this.library.root);
      this.db = opened.db;
    }
    this.encryptor = opts.encryptor ?? new DpapiEncryptor();
    this.secrets = new SecretStore(this.paths.secretsFile, this.encryptor, this.logger);
    this.allowMock = opts.allowMock ?? (process.env.NODE_ENV !== 'production' || process.env.BOOKWRITER_ALLOW_MOCK === '1');
    this.mockDelayMs = opts.mockDelayMs ?? (process.env.BOOKWRITER_MOCK_DELAY_MS !== undefined ? Number(process.env.BOOKWRITER_MOCK_DELAY_MS) : 6);
    this.session = new SessionManager(opts.launchToken);
    const getKey = async () => this.secrets.get('openrouterApiKey');
    const openrouter = new OpenRouterAdapter({ baseUrl: () => this.config.openrouterBaseUrl, getApiKey: getKey });
    const openrouterImage = new OpenRouterImageProvider({
      baseUrl: () => this.config.openrouterBaseUrl,
      getApiKey: getKey,
      useJobs: (process.env.BOOKWRITER_OPENROUTER_IMAGE_JOBS as any) ?? 'auto',
    });
    const ollama = new OllamaAdapter({ baseUrl: () => this.config.ollamaBaseUrl });
    const comfyui = new ComfyUiAdapter({
      baseUrl: () => this.config.comfyuiBaseUrl,
      loadWorkflow: (useCase) => this.loadComfyWorkflow(useCase),
    });
    const mockText = composeMockProvider(this.mockDelayMs);
    const mockImage = new MockImageProvider({ delayMs: Math.max(1, Math.min(20, this.mockDelayMs * 2)) });
    this.adapters = {
      ollama,
      openrouter,
      mock: mockText,
      images: { openrouter: openrouterImage, comfyui, mock: mockImage },
    };
    this.hub = new RunEventHub(this.db, this.logger);
    this.jobs = new JobService({
      db: this.db,
      hub: this.hub,
      logger: this.logger,
      handlers: () => this.handlers,
      getSetting: (key) => this.services.settings.getSetting(key),
    });
    this.jobs.app = this;
    this.gateway = new Gateway({ db: this.db, secrets: this.secrets, logger: this.logger, adapters: this.adapters, allowMock: this.allowMock });
    this.handlers = createHandlers(this);
    this.services = {
      settings: new SettingsService(this),
      providers: new ProviderService(this),
      books: new BooksService(this),
      changeSets: new ChangeSetService(this),
      world: new WorldService(this),
      planning: new PlanningService(this),
      chapters: new ChapterService(this),
      contextBuilder: new ContextBuilder(this),
      embeddings: new EmbeddingService(this),
      retrieval: new RetrievalService(this),
      recap: new RecapService(this),
      memory: new MemoryService(this),
      branching: new BranchService(this),
      images: new ImageService(this),
      covers: new CoverService(this),
      exports: new ExportService(this),
      backups: new BackupService(this),
    };
    if (opts.startWorker !== false) this.jobs.start();
  }

  static async create(opts: AppContextOptions = {}): Promise<AppContext> {
    const ctx = new AppContext(opts);
    await ctx.init();
    return ctx;
  }

  async init(): Promise<void> {
    try {
      await this.secrets.preload(['openrouterApiKey']);
    } catch {
      /* surfaced when the key is used */
    }
    if (this.options.runDailyBackup !== false && this.db.path !== ':memory:') {
      try {
        runDailyBackupIfDue(this.db, this.library.root);
      } catch (e) {
        this.logger.warn('Daily backup failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  loadComfyWorkflow(useCase: 'cover' | 'scene'): ComfyWorkflowTemplate {
    const dir = join(this.library.workflowsDir, useCase);
    const tplPath = join(dir, 'v1.json');
    const bindingsPath = join(dir, 'bindings.json');
    if (existsSync(tplPath) && existsSync(bindingsPath)) {
      try {
        const template = JSON.parse(readFileSync(tplPath, 'utf8'));
        const bindings = JSON.parse(readFileSync(bindingsPath, 'utf8'));
        return { template, bindings };
      } catch (e) {
        this.logger.warn('Failed to load custom ComfyUI workflow; using bundled default', { useCase, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return DEFAULT_COMFY_WORKFLOWS[useCase];
  }

  swapDb(newDb: Db): void {
    this.db = newDb;
    this.hub.setDb(newDb);
    this.jobs.setDb(newDb);
    this.gateway.setDb(newDb);
  }

  switchLibrary(newPath: string): { libraryPath: string } {
    const resolved = resolve(newPath);
    if (!newPath || !newPath.trim()) throw new AppError('validation_failed', 'Library folder path is required');
    if (resolved === this.library.root) return { libraryPath: resolved };
    const active = this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued','running')");
    if ((active?.c ?? 0) > 0) throw new AppError('conflict_stale', 'Wait for active jobs to finish before switching the library folder.');
    const layout = ensureLibraryLayout(resolved);
    const opened = openLibraryDb(layout.root);
    const oldDb = this.db;
    this.library = layout;
    this.swapDb(opened.db);
    this.logger.setLibraryDir(layout.logsDir);
    try {
      oldDb.close();
    } catch {
      /* ignore */
    }
    this.config = saveConfig(this.paths, { ...this.config, libraryPath: layout.root });
    this.logger.info('Library switched', { libraryPath: layout.root });
    return { libraryPath: layout.root };
  }

  async dispose(): Promise<void> {
    try {
      this.hub.flushDeltas();
      await this.jobs.stop({ interrupt: true, timeoutMs: 2500 });
    } catch {
      /* ignore */
    }
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}
