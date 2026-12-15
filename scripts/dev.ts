import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const serverPort = process.env.BOOKWRITER_PORT ?? '4317';
const env = {
  ...process.env,
  NODE_ENV: 'development',
  BOOKWRITER_PORT: serverPort,
  BOOKWRITER_DEV_UI_URL: 'http://localhost:5173',
};

console.log(`Starting BookWriter dev servers (API :${serverPort}, UI :5173)…`);
const api = Bun.spawn(['bun', '--watch', 'apps/server/src/index.ts'], { cwd: root, env, stdout: 'inherit', stderr: 'inherit', stdin: 'inherit' });
const ui = Bun.spawn(['bunx', 'vite', '--config', 'apps/web/vite.config.ts'], {
  cwd: root,
  env: { ...process.env, BOOKWRITER_API_URL: `http://127.0.0.1:${serverPort}` },
  stdout: 'inherit',
  stderr: 'inherit',
  stdin: 'inherit',
});

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  try {
    api.kill();
  } catch {
    /* ignore */
  }
  try {
    ui.kill();
  } catch {
    /* ignore */
  }
};
process.on('SIGINT', () => {
  stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stop();
  process.exit(0);
});
const code = await Promise.race([api.exited, ui.exited]);
stop();
process.exit(code ?? 0);
