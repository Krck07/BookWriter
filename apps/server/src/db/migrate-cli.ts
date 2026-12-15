import { join } from 'node:path';
import { openLibraryDb } from './index';
import { resolvePaths } from '../runtime/paths';

const paths = resolvePaths();
const result = openLibraryDb(paths.defaultLibraryPath);
console.log(`Library: ${paths.defaultLibraryPath}`);
console.log(result.migrateResult.applied.length ? `Applied migrations: ${result.migrateResult.applied.join(', ')}` : 'Database already up to date.');
result.db.close();
