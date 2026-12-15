import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export {};

const dir = join(import.meta.dir, '..', 'apps', 'server', 'src', 'db', 'migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
console.log('BookWriter migrations (append-only SQL, applied by apps/server/src/db/index.ts):');
for (const f of files) console.log(`  - ${f}`);
console.log('\nThe initial schema is hand-authored SQL to capture SQLite-specific CHECK constraints, partial/expression unique indexes and FTS5 tables.');
console.log('To add a migration, create the next numbered file (e.g. 0001_name.sql) in apps/server/src/db/migrations and register it in MIGRATIONS in apps/server/src/db/index.ts.');
