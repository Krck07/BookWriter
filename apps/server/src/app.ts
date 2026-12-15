import { Hono, type Context } from 'hono';
import { AppError, normalizeError, toAppError, uuidv7 } from '@bookwriter/shared';
import { ZodError } from 'zod';
import type { AppContext } from './context';
import { registerRoutes } from './api/routes';
import { WEB_ASSETS, type EmbeddedAsset } from './generated/webAssets';

export interface BuildAppOptions {
  onShutdown?: () => void;
  webAssets?: Record<string, EmbeddedAsset>;
}

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function hostAllowed(hostHeader: string | undefined, port: number | null): boolean {
  // Direct app.request() calls in unit tests have no Host header; real Bun.serve HTTP/1.1 requests always do.
  if (!hostHeader) return true;
  let hostname = hostHeader;
  let hostPort = '';
  if (hostHeader.startsWith('[')) {
    const end = hostHeader.indexOf(']');
    hostname = hostHeader.slice(0, end + 1);
    const rest = hostHeader.slice(end + 1);
    if (rest.startsWith(':')) hostPort = rest.slice(1);
  } else if (hostHeader.includes(':')) {
    const idx = hostHeader.lastIndexOf(':');
    hostname = hostHeader.slice(0, idx);
    hostPort = hostHeader.slice(idx + 1);
  }
  const lower = hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(lower) && !LOCAL_HOSTS.has(`[${lower}]`)) return false;
  if (port !== null && hostPort && Number(hostPort) !== port) return false;
  return true;
}

function originAllowed(origin: string, ctx: AppContext): boolean {
  try {
    const u = new URL(origin);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return false;
    if (ctx.port !== null) {
      const originPort = u.port || (u.protocol === 'https:' ? '443' : '80');
      if (Number(originPort) === ctx.port) return true;
    }
    if (ctx.allowMock) {
      const devPorts = new Set(['5173', '5174', '4173', '4317', '3000']);
      const originPort = u.port || (u.protocol === 'https:' ? '443' : '80');
      if (devPorts.has(originPort)) return true;
    }
    if (ctx.port === null) return true;
    return false;
  } catch {
    return false;
  }
}

function contentTypeFor(path: string): string {
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
  if (path.endsWith('.json')) return 'application/json; charset=utf-8';
  if (path.endsWith('.woff2')) return 'font/woff2';
  if (path.endsWith('.woff')) return 'font/woff';
  if (path.endsWith('.ico')) return 'image/x-icon';
  if (path.endsWith('.map')) return 'application/json; charset=utf-8';
  if (path.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

function assetBytes(asset: EmbeddedAsset): Uint8Array {
  if (asset.encoding === 'base64') return new Uint8Array(Buffer.from(asset.data, 'base64'));
  return new TextEncoder().encode(asset.data);
}

export function createApp(ctx: AppContext, opts: BuildAppOptions = {}): Hono {
  const app = new Hono();
  const assets = opts.webAssets ?? WEB_ASSETS;

  app.use('*', async (c, next) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
    if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
    const requestId = uuidv7();
    c.set('requestId' as never, requestId as never);
    c.header('X-Request-Id', requestId);
    const start = performance.now();
    try {
      await next();
    } finally {
      const ms = Math.round((performance.now() - start) * 10) / 10;
      const status = c.res?.status ?? 0;
      if (c.req.path.startsWith('/api/') && c.req.path !== '/api/health') {
        ctx.logger.debug('http', { requestId, method: c.req.method, path: c.req.path, status, ms });
      }
    }
  });

  // Host/Origin checks + auth on /api/*
  app.use('/api/*', async (c, next) => {
    const host = c.req.header('host');
    if (!hostAllowed(host, ctx.port)) {
      throw new AppError('auth_failed', 'Invalid Host header', { httpStatus: 403 });
    }
    const method = c.req.method.toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const origin = c.req.header('origin');
      if (origin && !originAllowed(origin, ctx)) {
        throw new AppError('auth_failed', 'Cross-origin request rejected', { httpStatus: 403 });
      }
      const site = c.req.header('sec-fetch-site');
      if (site && site !== 'same-origin' && site !== 'none') {
        throw new AppError('auth_failed', 'Cross-site request rejected', { httpStatus: 403 });
      }
    }
    await next();
  });

  app.use('/api/*', async (c, next) => {
    const path = c.req.path;
    if (path === '/api/health') return next();
    if (path === '/api/session' && c.req.method === 'POST') return next();
    const bearer = c.req.header('authorization');
    if (ctx.session.validateBearer(bearer)) return next();
    const cookie = c.req.header('cookie');
    if (ctx.session.validateCookieHeader(cookie)) return next();
    throw new AppError('auth_failed', 'Authentication required. Reopen BookWriter from the launcher link.', { httpStatus: 401 });
  });

  // JSON body size guard for API routes.
  app.use('/api/*', async (c, next) => {
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > 25 * 1024 * 1024) throw new AppError('validation_failed', 'Request body is too large', { httpStatus: 413 });
    await next();
  });

  registerRoutes(app, ctx, { onShutdown: opts.onShutdown });

  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      const res = c.json({ error: new AppError('not_found', 'Endpoint not found').toJSON() }, 404);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
      return res;
    }
    if (!['GET', 'HEAD'].includes(c.req.method.toUpperCase())) {
      return c.text('Method Not Allowed', 405);
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      pathname = '/';
    }
    if (pathname === '/' || pathname === '') pathname = '/index.html';
    let asset = assets[pathname];
    if (!asset && !/\.[a-zA-Z0-9]+$/.test(pathname)) asset = assets['/index.html'];
    if (!asset) {
      if (pathname === '/index.html' || !/\.[a-zA-Z0-9]+$/.test(pathname)) {
        const html = `<!doctype html><html><head><meta charset="utf-8"><title>BookWriter</title></head><body style="font-family:system-ui;padding:2rem"><h1>BookWriter API is running</h1><p>The web UI has not been built yet. Run <code>bun run dev</code> for development or <code>bun run build</code> to build the UI assets.</p></body></html>`;
        const res = c.html(html);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
        return res;
      }
      return c.text('Not found', 404);
    }
    const bytes = assetBytes(asset);
    const type = asset.contentType || contentTypeFor(pathname);
    return new Response(c.req.method === 'HEAD' ? null : (bytes as any), {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Length': String(bytes.length),
        ...(pathname.startsWith('/assets/') ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : { 'Cache-Control': 'no-cache' }),
        ...SECURITY_HEADERS,
      },
    });
  });

  app.onError((err, c) => {
    let appErr: AppError;
    if (err instanceof AppError) appErr = err;
    else if (err instanceof ZodError) {
      appErr = new AppError('validation_failed', 'Request validation failed', {
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    } else if (err instanceof SyntaxError) {
      appErr = new AppError('validation_failed', 'Invalid JSON in request body');
    } else {
      appErr = toAppError(err);
      ctx.logger.error('Unhandled API error', { path: c.req.path, method: c.req.method, error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
    }
    const body = { error: normalizeError(appErr) };
    const status = appErr.httpStatus as any;
    let res: Response;
    if (c.req.path.startsWith('/api/')) res = c.json(body, status);
    else res = c.text(appErr.message, status);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    if (c.req.path.startsWith('/api/')) res.headers.set('Cache-Control', 'no-store');
    return res;
  });

  return app;
}
