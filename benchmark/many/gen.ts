/** The generated code of `rows.ts`, beside the cell of each language. It is made for a run, and not committed. */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBehaviors } from '../../dist/index.cjs';

// @implements BENCH-1
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// @implements BENCH-1
const OUT = [
  ['typescript', 'postgres', 'benchmark/many/gen/rows_postgres.ts'],
  ['typescript', 'mysql', 'benchmark/many/gen/rows_mysql.ts'],
  ['python', 'postgres', 'python/orm_bench_many/gen/rows_postgres.py'],
  ['python', 'mysql', 'python/orm_bench_many/gen/rows_mysql.py'],
  ['php', 'postgres', 'php/orm_bench_many/gen/rows_postgres.php'],
  ['php', 'mysql', 'php/orm_bench_many/gen/rows_mysql.php'],
  ['go', 'postgres', 'go/lm_bench/many/gen/rows.go'],
  ['rust', 'postgres', 'rust/orm_bench/benches/many/gen/rows.rs'],
] as const;

for (const [lang, dialect, file] of OUT) {
  const out = join(ROOT, file);
  mkdirSync(dirname(out), { recursive: true });
  await generateBehaviors({ source: join(ROOT, 'benchmark/many/rows.ts'), behavior: 'Rows', dialect, lang, out, leafImport: join(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: '../../../dist/index.cjs' });
}
