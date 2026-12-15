export {};
const proc = Bun.spawnSync(['bunx', 'biome', 'check', '.'], { stdout: 'inherit', stderr: 'inherit', stdin: 'inherit' });
process.exit(proc.exitCode ?? 1);
