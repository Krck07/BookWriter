import { APP_NAME, APP_VERSION } from '@bookwriter/shared';
import { AppContext } from './context';
import { createApp } from './app';
import { loadConfig } from './runtime/config';
import { ensureLibraryLayout, resolvePaths } from './runtime/paths';
import { acquireLibraryLock, readLibraryLock, releaseLibraryLock, writeLibraryLock } from './runtime/lock';
import { openBrowser } from './runtime/browser';
import { Logger } from './logging/logger';

async function main() {
  const headless = process.env.BOOKWRITER_HEADLESS === '1' || process.argv.includes('--headless');
  const paths = resolvePaths();
  const { config, recoveredFromCorrupt } = loadConfig(paths);
  const layout = ensureLibraryLayout(config.libraryPath);
  const logger = new Logger({ dir: layout.logsDir, console: true, level: process.env.BOOKWRITER_LOG_LEVEL === 'debug' ? 'debug' : 'info' });
  if (recoveredFromCorrupt) logger.warn('Config file was corrupt; recovered with defaults.');
  const existing = readLibraryLock(layout.lockFile);
  const lock = acquireLibraryLock(layout.lockFile, { pid: process.pid, port: 0 });
  if (!lock.acquired) {
    const info = lock.existing!;
    const url = info.port > 0 ? `http://127.0.0.1:${info.port}/` : 'BookWriter is starting up';
    console.log(`${APP_NAME} is already running for this library (pid ${info.pid}). ${info.port > 0 ? `Open ${url}` : ''}`);
    if (info.port > 0 && !headless) openBrowser(url);
    process.exit(0);
  }
  if (lock.staleRecovered) logger.warn('Recovered stale library lock', { stalePid: lock.staleRecovered.pid });

  let shuttingDown = false;
  let server: ReturnType<typeof Bun.serve> | null = null;
  let ctx: AppContext | null = null;

  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down', { reason });
    try {
      if (server) server.stop(true);
    } catch {
      /* ignore */
    }
    try {
      if (ctx) await ctx.dispose();
    } catch {
      /* ignore */
    }
    releaseLibraryLock(layout.lockFile);
    process.exit(0);
  };

  const devUiUrl = process.env.BOOKWRITER_DEV_UI_URL;
  const allowMock = process.env.NODE_ENV !== 'production' || process.env.BOOKWRITER_ALLOW_MOCK === '1';
  ctx = await AppContext.create({
    paths,
    config,
    allowMock,
    quiet: process.env.BOOKWRITER_QUIET === '1',
    runDailyBackup: true,
  });
  // Use the resolved layout (config.libraryPath may equal layout.root)
  const app = createApp(ctx, { onShutdown: () => void shutdown('api') });
  const desiredPort = Number(process.env.BOOKWRITER_PORT ?? 0) || 0;
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: desiredPort,
      fetch: app.fetch,
      // SSE connections can stay open; Bun default idleTimeout is 10s for HTTP keep-alive, streams are unaffected.
      development: false,
    });
  } catch (e) {
    logger.error('Failed to start server', { error: e instanceof Error ? e.message : String(e) });
    releaseLibraryLock(layout.lockFile);
    process.exit(1);
  }
  const port = server.port ?? desiredPort;
  ctx.port = port;
  writeLibraryLock(layout.lockFile, { pid: process.pid, port, startedAt: Date.now() });
  logger.info(`${APP_NAME} ${APP_VERSION} listening on http://127.0.0.1:${port}`, { library: layout.root, mode: process.env.NODE_ENV ?? 'development' });

  const launchBase = devUiUrl ? devUiUrl.replace(/\/$/, '') : `http://127.0.0.1:${port}`;
  const launchUrl = `${launchBase}/?launch=${ctx.session.launchToken}`;
  console.log(`${APP_NAME} ${APP_VERSION} is running at ${launchBase}/ (library: ${layout.root})`);
  if (!headless) openBrowser(launchUrl);

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', { error: reason instanceof Error ? reason.message : String(reason) });
  });
}

main().catch((e) => {
  console.error('Fatal startup error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
