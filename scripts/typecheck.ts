export {};
const proc = Bun.spawnSync(['bunx', 'tsc', '--noEmit', '-p', 'tsconfig.json'], { stdout: 'inherit', stderr: 'inherit', stdin: 'inherit' });
process.exit(proc.exitCode ?? 1);
