/**
 * The generated side of the benches calls the generated functions, and loads nothing of the hand-written side: a part of
 * it borrowed there would be measured as generated code. The files are those of the cross-language bench's native cells
 * and of the layered bench (`benchmark/layers/`), in every language.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Side {
  /** The files that run the generated functions, with those they share with the hand-written side. */
  readonly files: readonly string[];
  /** What a file of the language loads. */
  readonly loads: RegExp;
  /** The generated module, as the files load it. */
  readonly generated: RegExp;
}

const SIDES: Readonly<Record<string, Side>> = {
  typescript: {
    files: [
      'benchmark/crosslang/ts-cell/mode-library.ts',
      'benchmark/crosslang/ts-cell/bench_postgres.ts',
      'benchmark/crosslang/ts-cell/bench_postgres/behaviors.ts',
      'benchmark/crosslang/call.ts',
      'benchmark/layers/ts/gen.ts',
      'benchmark/layers/ts/flat/behaviors.ts',
      'benchmark/layers/ts/replay.ts',
    ],
    loads: /(?:from|import)\s*\(?\s*['"`]([^'"`]+)/g,
    generated: /bench_/,
  },
  go: {
    files: [
      'go/lm_bench/lm_orm_native/main.go',
      'go/lm_bench/lm_orm_native/target_postgres.go',
      'go/lm_bench/lm_orm_native/gen/benchpostgres/behaviors.go',
      'go/lm_bench/layers/gen/gen.go',
      'go/lm_bench/layers/gen/flat/behaviors.go',
      'go/lm_bench/layers/replay/replay.go',
      'go/lm_bench/layers/replay/driver.go',
    ],
    loads: /^(?:import)?\s+(?:\w+ )?"([^"]+)"(?:\s*\/\/.*)?$/gm,
    generated: /\/gen\/benchpostgres$/,
  },
  rust: {
    files: [
      'rust/orm_bench/src/main.rs',
      'rust/orm_bench/src/gen/mod.rs',
      'rust/orm_bench/src/gen/postgres.rs',
      'rust/orm_bench/benches/layer1/gen.rs',
      'rust/orm_bench/benches/layer1/flat.rs',
      'rust/orm_bench/benches/layer2/gen.rs',
      'rust/orm_bench/benches/layer2/server.rs',
    ],
    loads: /^\s*(?:pub )?(?:use|mod|extern crate) ([^;]+);/gm,
    generated: /crate::behaviors|^gen/,
  },
  python: {
    files: ['python/orm_bench/main.py', 'python/orm_bench/behaviors_postgres.py', 'python/orm_bench_layers/gen.py', 'python/orm_bench_layers/flat.py', 'python/orm_bench_layers/replay.py'],
    loads: /^\s*((?:from|import) .+)$/gm,
    generated: /behaviors_postgres/,
  },
  php: {
    files: [
      'php/orm_bench/main.php',
      'php/orm_bench/OrmBench.php',
      'php/orm_bench/behaviors_postgres.php',
      'php/orm_bench_layers/gen.php',
      'php/orm_bench_layers/flat.php',
      'php/orm_bench_layers/leaves.php',
      'php/orm_bench_layers/replay.php',
    ],
    loads: /(?:^use|\brequire(?:_once)?|\binclude(?:_once)?)\s+([^;]+);/gm,
    generated: /behaviors_/,
  },
};

/** The hand-written cells: `mode-sdk`, `orm_bench_sdk`, `lm_orm`, and the `hand` files of the layered bench. */
const HAND = /sdk|\blm_orm\b|\bhand\b/i;

// @verifies BENCH-1, BENCH-2
describe('the generated side of the benches loads nothing hand-written', () => {
  for (const [language, { files, loads, generated }] of Object.entries(SIDES)) {
    it(language, () => {
      const loaded = files.flatMap((file) => [...readFileSync(join(ROOT, file), 'utf8').matchAll(loads)].map((m) => ({ file, module: m[1] })));
      expect(loaded.filter(({ module }) => generated.test(module)), 'the generated module is among what is loaded').not.toEqual([]);
      expect(loaded.filter(({ module }) => HAND.test(module))).toEqual([]);
    });
  }
});
