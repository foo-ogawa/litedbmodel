// Lower the bench's declarations (`native-model.ts`) to the source bc generates every language's module from.
//
//   npx tsx --tsconfig benchmark/tsconfig.json --conditions=import benchmark/crosslang/emit-native.ts <dialect>:<class>...
//
// Writes `.generated/<dialect>.source.ts` (gitignored), which `gen-native.sh` hands to `bc generate` / `bc check`.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitBehaviorModule } from '../../src/scp/emit';
import type { OrmDialect } from './contract';
import { columnOptions, endpoints, models } from './native-model';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '.generated');
mkdirSync(OUT, { recursive: true });
for (const leg of process.argv.slice(2)) {
  const [dialect, behavior] = leg.split(':') as [OrmDialect, string];
  const { source } = emitBehaviorModule({ behavior, dialect, endpoints, models, columnOptions });
  writeFileSync(join(OUT, `${dialect}.source.ts`), source);
}
