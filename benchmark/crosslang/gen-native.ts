/**
 * Generate the code of the bench operations (`behaviors.ts`) for every language and database, with the call an application
 * makes (`generateBehaviors`, of the built package), that of layer 1 (`../layers/flat.ts`), and the types the go and rust
 * runtimes share with it.
 *
 *   tsx benchmark/crosslang/gen-native.ts generate [sqlite|postgres|mysql ...]
 *   tsx benchmark/crosslang/gen-native.ts check                                 # exit 1 when a committed file is not what is generated now
 *
 * `check` leaves the files as they are generated now: `git diff` shows what changed.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBehaviors } from '../../dist/index.cjs';
import { bc, bcOptions } from '../../src/scp/emit/generate';
import { ORM_DIALECTS, type OrmDialect } from './contract';

// @implements BENCH-1
const HERE = dirname(fileURLToPath(import.meta.url));
// @implements BENCH-1
const ROOT = join(HERE, '..', '..');
// @implements BENCH-1
const source = join(HERE, 'behaviors.ts');

/** The generated file of each language, and the files beside it. */
// @implements BENCH-1
const OUT = {
  typescript: (d: OrmDialect) => [join(HERE, 'ts-cell', `bench_${d}.ts`), join(HERE, 'ts-cell', `bench_${d}`, 'behaviors.ts')],
  go: (d: OrmDialect) => ['behaviors.go', 'behaviors_rows.go', 'models/models.go'].map((f) => join(ROOT, 'go/lm_bench/lm_orm_native/gen', `bench${d}`, f)),
  rust: (d: OrmDialect) => [`${d}.rs`, `${d}/behaviors.rs`].map((f) => join(ROOT, 'rust/orm_bench/src/gen', f)),
  python: (d: OrmDialect) => [`behaviors_${d}.py`, `_behaviors_${d}_rows.py`, `_behaviors_${d}_behaviors.py`].map((f) => join(ROOT, 'python/orm_bench', f)),
  php: (d: OrmDialect) => [`behaviors_${d}.php`, `behaviors_${d}/rows.php`, `behaviors_${d}/behaviors.php`].map((f) => join(ROOT, 'php/orm_bench', f)),
} as const;
// @implements BENCH-1
const LANGS = Object.keys(OUT) as (keyof typeof OUT)[];

/** The generated file of layer 1 of each language, on PostgreSQL. */
// @implements BENCH-2
const FLAT = {
  typescript: [join(HERE, '../layers/ts/flat.ts'), join(HERE, '../layers/ts/flat/behaviors.ts')],
  go: [join(ROOT, 'go/lm_bench/layers/gen/flat/behaviors.go')],
  rust: [join(ROOT, 'rust/orm_bench/benches/layer1/flat.rs')],
  python: [join(ROOT, 'python/orm_bench_layers/flat.py')],
  php: [join(ROOT, 'php/orm_bench_layers/flat.php')],
} as const;

/** The types the generated code and the runtime of a language share: the same for every module. */
// @implements BENCH-1
const WIRE = {
  go: join(ROOT, 'go/litedbmodel_runtime/wire/wire.go'),
  rust: join(ROOT, 'rust/litedbmodel_runtime/src/wire.rs'),
} as const;

// @implements BENCH-1
async function generate(dialects: readonly OrmDialect[]): Promise<void> {
  for (const dialect of dialects) {
    for (const lang of LANGS) {
      const [out] = OUT[lang](dialect);
      // The PHP cell of layer 2 runs those of two databases in one process: the rows of each are in a namespace of their own.
      const own = lang === 'php' && dialect === 'mysql' ? { typesIn: 'Bench\\mysql' } : {};
      await generateBehaviors({ source, behavior: 'Bench', dialect, lang, out, ...own, leafImport: join(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: '../../../dist/index.cjs' });
      console.error(`  ${out.slice(ROOT.length + 1)}`);
    }
  }
  for (const lang of LANGS) {
    const [out] = FLAT[lang];
    await generateBehaviors({ source: join(HERE, '../layers/flat.ts'), behavior: 'Flat', dialect: 'postgres', lang, out, leafImport: join(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: '../../../dist/index.cjs' });
    console.error(`  ${out.slice(ROOT.length + 1)}`);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'bench-wire-'));
  const any = join(ROOT, 'conformance/select-star.ts'); // they are the same whatever the methods are
  for (const lang of ['go', 'rust'] as const) {
    await bc(any, ['generate', '--from', any, '--behavior', 'SelectStar', '--out', join(scratch, lang), ...bcOptions(lang), '--shared-types-out', WIRE[lang]]);
    if (lang === 'rust') execFileSync('rustfmt', ['--edition', '2021', WIRE.rust]);
  }
}

// @implements BENCH-1
const [mode = 'generate', ...named] = process.argv.slice(2);
// @implements BENCH-1
const dialects = (named.length === 0 ? ORM_DIALECTS : named) as readonly OrmDialect[];
// @implements BENCH-1
if (!['generate', 'check'].includes(mode) || dialects.some((d) => !ORM_DIALECTS.includes(d))) {
  console.error('usage: gen-native.ts [generate|check] [sqlite|postgres|mysql ...]');
  process.exit(2);
}
// @implements BENCH-1
const files = [...ORM_DIALECTS.flatMap((d) => LANGS.flatMap((l) => OUT[l](d))), ...Object.values(FLAT).flat(), ...Object.values(WIRE)];
// @implements BENCH-1
const read = (): (string | undefined)[] => files.map((f) => (existsSync(f) ? readFileSync(f, 'utf8') : undefined));
// @implements BENCH-1
const before = read();
// @implements BENCH-1
await generate(mode === 'check' ? ORM_DIALECTS : dialects);
if (mode === 'check') {
  const after = read();
  const changed = files.filter((_, i) => before[i] !== after[i]);
  if (changed.length > 0) {
    console.error(`✗ ${changed.length} generated file(s) of the bench are not what behaviors.ts gives now:\n${changed.map((f) => `  ${f.slice(ROOT.length + 1)}`).join('\n')}\n  npm run native:gen`);
    process.exit(1);
  }
  console.error(`✓ ${files.length} generated files are up to date`);
}
