import { mkdirSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { join, resolve } from 'node:path';
import { APP_VERSION } from '@bookwriter/shared';

export interface AppPaths {
  configDir: string;
  configFile: string;
  localDir: string;
  secretsFile: string;
  runtimeDir: string;
  defaultLibraryPath: string;
}

export function resolvePaths(env: Record<string, string | undefined> = process.env): AppPaths {
  const home = env.USERPROFILE || env.HOME || osHomedir();
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const configDir = env.BOOKWRITER_CONFIG_DIR ? resolve(env.BOOKWRITER_CONFIG_DIR) : join(appData, 'BookWriter');
  const localDir = env.BOOKWRITER_LOCAL_DIR ? resolve(env.BOOKWRITER_LOCAL_DIR) : join(localAppData, 'BookWriter');
  const defaultLibraryPath = env.BOOKWRITER_LIBRARY_DIR
    ? resolve(env.BOOKWRITER_LIBRARY_DIR)
    : join(home, 'Documents', 'BookWriter');
  return {
    configDir,
    configFile: join(configDir, 'config.json'),
    localDir,
    secretsFile: join(localDir, 'secrets.bin'),
    runtimeDir: join(localDir, 'runtime', APP_VERSION),
    defaultLibraryPath,
  };
}

export interface LibraryLayout {
  root: string;
  dbPath: string;
  assetsDir: string;
  imagesDir: string;
  coversDir: string;
  tmpDir: string;
  workflowsDir: string;
  exportsDir: string;
  backupsDir: string;
  logsDir: string;
  lockFile: string;
}

export function libraryLayout(root: string): LibraryLayout {
  const resolved = resolve(root);
  const assetsDir = join(resolved, 'assets');
  return {
    root: resolved,
    dbPath: join(resolved, 'library.db'),
    assetsDir,
    imagesDir: join(assetsDir, 'images'),
    coversDir: join(assetsDir, 'covers'),
    tmpDir: join(assetsDir, 'tmp'),
    workflowsDir: join(assetsDir, 'workflows'),
    exportsDir: join(resolved, 'exports'),
    backupsDir: join(resolved, 'backups'),
    logsDir: join(resolved, 'logs'),
    lockFile: join(resolved, '.lock'),
  };
}

export function ensureLibraryLayout(root: string): LibraryLayout {
  const layout = libraryLayout(root);
  for (const dir of [
    layout.root,
    layout.assetsDir,
    layout.imagesDir,
    layout.coversDir,
    layout.tmpDir,
    layout.workflowsDir,
    layout.exportsDir,
    layout.backupsDir,
    layout.logsDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  return layout;
}
