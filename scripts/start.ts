import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const exe = join(root, 'dist', 'BookWriter.exe');
const cmd = existsSync(exe) ? [exe, ...process.argv.slice(2)] : ['bun', join(root, 'apps', 'server', 'src', 'index.ts'), ...process.argv.slice(2)];
const proc = Bun.spawn(cmd, { cwd: root, stdout: 'inherit', stderr: 'inherit', stdin: 'inherit', env: { ...process.env, NODE_ENV: process.env.NODE_ENV ?? 'production' } });
const code = await proc.exited;
process.exit(code ?? 0);
