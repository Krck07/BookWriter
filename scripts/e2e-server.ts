import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative } from 'node:path';
import { AppContext } from '../apps/server/src/context';
import { createApp } from '../apps/server/src/app';
import { defaultConfig } from '../apps/server/src/runtime/config';
import { resolvePaths } from '../apps/server/src/runtime/paths';
import { TestEncryptor } from '../apps/server/src/security/secrets';

const root = join(import.meta.dir, '..');
const webDist = join(root, 'apps', 'web', 'dist');
const port = Number(process.env.E2E_PORT ?? 4399);
const launchToken = process.env.E2E_TOKEN ?? 'e2e-launch-token-1234567890';
const dataRoot = process.env.E2E_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'bw-e2e-'));
const ownsData = !process.env.E2E_DATA_DIR;
// Sweep temp dirs left by previous runs: Playwright hard-kills the server on Windows teardown,
// so the SIGTERM cleanup below never gets a chance to run there.
if (ownsData) {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith('bw-e2e-')) continue;
      const dir = join(tmpdir(), name);
      if (dir === dataRoot) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function loadWebAssets() {
  const assets: Record<string, { contentType: string; encoding: 'utf8' | 'base64'; data: string }> = {};
  if (!existsSync(webDist)) return assets;
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const full = join(dir, f);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
  for (const file of walk(webDist)) {
    const rel = '/' + relative(webDist, file).split('\\').join('/');
    const ext = extname(file).toLowerCase();
    const contentType = MIME[ext] ?? 'application/octet-stream';
    const raw = readFileSync(file);
    const text = ['.html', '.js', '.css', '.svg', '.json'].includes(ext);
    assets[rel] = { contentType, encoding: text ? 'utf8' : 'base64', data: text ? raw.toString('utf8') : raw.toString('base64') };
  }
  return assets;
}

const paths = resolvePaths({
  ...process.env,
  BOOKWRITER_CONFIG_DIR: join(dataRoot, 'config'),
  BOOKWRITER_LOCAL_DIR: join(dataRoot, 'local'),
  BOOKWRITER_LIBRARY_DIR: join(dataRoot, 'library'),
  APPDATA: join(dataRoot, 'appdata'),
  LOCALAPPDATA: join(dataRoot, 'localappdata'),
  USERPROFILE: dataRoot,
});
const config = defaultConfig(paths);
const ctx = await AppContext.create({
  paths,
  config,
  allowMock: true,
  mockDelayMs: 0,
  encryptor: new TestEncryptor(),
  quiet: true,
  startWorker: true,
  launchToken,
  runDailyBackup: false,
});
ctx.port = port;
const app = createApp(ctx, {
  webAssets: loadWebAssets(),
  onShutdown: () => {
    void shutdown('api');
  },
});
const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: app.fetch, development: false });

let stopping = false;
async function shutdown(reason: string) {
  if (stopping) return;
  stopping = true;
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
  try {
    await ctx.dispose();
  } catch {
    /* ignore */
  }
  if (ownsData) {
    try {
      rmSync(dataRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
console.log(`E2E server ready at http://127.0.0.1:${port} (data: ${dataRoot})`);
