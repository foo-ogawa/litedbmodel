/**
 * The LIVE-DB cross-language conformance leg (#36 WS7g; leaf/emitter cutover #144).
 *
 * A leaf-executed module CANNOT be replayed from a serialized bundle — the leaf needs a live,
 * in-process database handle — so the recorder-era "compile a bundle, ship it in the corpus, replay
 * it in every language" model is exactly what the leaf cutover retires. What each language runs now
 * is its OWN GENERATED MODULE, lowered from the SAME declaration the TS leg runs:
 *
 * ```
 * conformance/declarations.ts       →  lowerSpecFor(dialect)     the ONE declaration
 *   → lowerBehaviors                                            the library's lowering
 *   → tsc --strict                                              bc's authoring requirement
 *   → bc generate --lang python-native | php-native | go-typed-native | rust-typed-native   the real CLI, per live dialect
 *   → <lang> runtime binds the leaf transport to a LIVE pg / mysql connection, or a SQLite database file
 * ```
 *
 * So this module owns exactly two things, and NEITHER of them re-declares a fixture or re-executes
 * a query:
 *
 *  1. {@link generateLanguageModules} — generate the declaration for `sqlite` + `postgres` + `mysql` in every language
 *     but TS, or compare the committed modules with it.
 *  2. {@link buildLivedbCorpus} — PROJECT the frozen `conformance/vectors/exec.json` onto the live
 *     dialects. The expected statements / results / DB state are the ones `harness.ts` already
 *     captured by executing the generated TS module against SQLite, live PostgreSQL and live MySQL; this file
 *     re-captures nothing, so a language leg is byte-compared against the SAME reference the TS leg
 *     is, by construction rather than by a cross-check.
 *
 * A vector carrying a `config` (a per-vector `findHardLimit`) is EXCLUDED: the cap is baked into the
 * emitted SQL, so such a vector belongs to a DIFFERENT generated module than the one the language
 * legs hold. The TS leg (`test/scp/conformance-vectors.test.ts`) generates per config and covers them.
 *
 * Run (via vitest's ESM resolver, like gen-vectors):
 *   npm run conformance:gen:livedb                          # regenerate the modules + the corpus
 *   LIVEDB_GEN_MODE=check npm run conformance:gen:livedb    # drift-gate them instead
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bc, bcOptions, generateModule } from '../src/scp/emit/generate';
import { type DialectName } from '../src/scp/dialect';
import { CORPUS_VERSION, OWN_SCHEMA, SCHEMA, resetStatements, lowerSpecFor, type EncodedStatement, type EncodedValue, type ExpectErrorVector, type Suite } from './harness';

// @implements GEN-2
const HERE = dirname(fileURLToPath(import.meta.url));
// @implements GEN-2
const ROOT = join(HERE, '..');

// @implements GEN-2, GEN-15
export const LIVEDB_DIR = join(HERE, 'vectors-livedb');
// @implements GEN-2, GEN-15
export const LIVEDB_CORPUS = join(LIVEDB_DIR, 'livedb.json');
// @implements GEN-2, GEN-15
const EXEC_SUITE = join(HERE, 'vectors', 'exec.json');
// @implements GEN-2, GEN-15
const GUARD_SUITE = join(HERE, 'vectors', 'guard.json');

/** The dialects a language leg runs against a REAL database: a SQLite file, a PostgreSQL and a MySQL server. */
// @implements GEN-1, CONF-1
const LIVE_DIALECTS: readonly DialectName[] = ['sqlite', 'postgres', 'mysql'] as const;

/** The module of the hand-written `SELECT *` reads (`select-star.ts`), which each language's test runs on SQLite. */
// @implements GEN-1
const SELECT_STAR = 'select_star';

/** The module of the keys and batches of `text()` columns (`text-keys.ts`), which each language's test runs on PostgreSQL. */
// @implements GEN-1
const TEXT_KEYS = 'text_keys';
// @implements GEN-1
type Extra = typeof SELECT_STAR | typeof TEXT_KEYS;

// ══════════════════════════════════════════════════════════════════════════════
// 1. The language modules — `bc generate` over the harness declaration.
// ══════════════════════════════════════════════════════════════════════════════

/** Where a generated module goes, by its language: for one dialect, or for a module of its own. */
// @implements GEN-1
const OUT: Readonly<Record<'python' | 'php' | 'go' | 'rust', (module: DialectName | Extra) => string>> = {
  python: (d) => join(ROOT, 'python', 'conformance', `behaviors_${d}.py`),
  php: (d) => join(ROOT, 'php', 'conformance', `behaviors_${d}.php`),
  // bc names the package after the class, so each dialect has a directory of its own.
  go: (d) => join(ROOT, 'go', 'conformance', 'gen', d, 'behaviors.go'),
  rust: (d) =>
    d === SELECT_STAR || d === TEXT_KEYS
      ? join(ROOT, 'rust', 'litedbmodel_runtime', 'tests', 'gen', `${d}.rs`)
      : join(ROOT, 'rust', 'livedb_runner', 'src', 'gen', `${d}.rs`),
};
/**
 * PHP runs the modules of the three databases in one process: the rows of each are in a namespace of their own. The
 * package of the Python modules has no `__init__.py`.
 */
// @implements GEN-1, REL-8
const typesOf = (lang: string, module: DialectName | Extra): { typesIn?: string } => (lang === 'php' ? { typesIn: `Conformance\\${module}` } : lang === 'python' ? { typesIn: 'conformance' } : {});

// @implements GEN-1
const LANGS = ['python', 'php', 'go', 'rust'] as const;

/**
 * Generate every module of every language, or with `check` compare the committed ones with what is generated now. The wire
 * types are in the runtimes already: the modules import them.
 */
// @implements GEN-1
export async function generateLanguageModules(mode: 'generate' | 'check' = 'generate'): Promise<void> {
  for (const dialect of LIVE_DIALECTS) {
    for (const lang of LANGS) await generateModule({ ...lowerSpecFor(dialect), lang, ...typesOf(lang, dialect) }, OUT[lang](dialect), { check: mode === 'check' });
  }
  const textKeys = { source: join(HERE, 'text-keys.ts'), behavior: 'TextKeys', dialect: 'postgres' as const, leafImport: join(HERE, '../src/scp/leaf-transport.js') };
  for (const lang of LANGS) await generateModule({ ...textKeys, lang, ...typesOf(lang, TEXT_KEYS) }, OUT[lang](TEXT_KEYS), { check: mode === 'check' });
  const source = join(HERE, 'select-star.ts');
  for (const lang of LANGS) await bc(source, [mode, '--from', source, '--behavior', 'SelectStar', '--out', OUT[lang](SELECT_STAR), ...bcOptions(lang)]);
}

// ══════════════════════════════════════════════════════════════════════════════
// 2. The corpus — the frozen exec suite, projected onto the live dialects.
// ══════════════════════════════════════════════════════════════════════════════

/**
 * One live-DB vector: a method of the GENERATED module, its input, and everything the TS leg
 * observed when it ran that method against the real server for this dialect. A language leg calls
 * the SAME method on its own generated module and must reproduce all three.
 */
// @implements GEN-2, GEN-15
export interface LivedbVector {
  readonly name: string;
  readonly dialect: DialectName;
  /** The generated module's method name. */
  readonly entry: string;
  readonly input: EncodedValue;
  /**
   * Every statement the leaf transport handed the driver, in order, in the driver-bound form. None where the relations of the given
   * rows are read on MySQL: the reference reads those by `DBModel`, which writes a statement there by its values.
   */
  readonly expectedStatements?: readonly EncodedStatement[];
  /** The FULL materialized result — nested relation children and their field VALUES included. */
  readonly expectedResult: EncodedValue;
  /** DB state after a write, queried through the same connection. */
  readonly expectedDbState?: readonly { readonly query: string; readonly rows: EncodedValue }[];
  /** The fields of the `LimitExceededError` the call fails with, of a read over a row cap. */
  readonly expectedError?: ExpectErrorVector['expectedError'];
  /** The conditions of the requirements that this vector shows. */
  readonly verifies?: readonly string[];
}

// @implements GEN-2, GEN-15
export interface LivedbSuite {
  readonly suite: 'livedb';
  readonly corpusVersion: number;
  readonly note: string;
  /** The DDL + seed each language leg applies in its OWN namespace before the first vector. */
  readonly schema: readonly string[];
  /** What it applies after them, on each database. */
  readonly ownSchema: Readonly<Record<string, readonly string[]>>;
  readonly reset: Readonly<Record<string, readonly string[]>>;
  readonly vectors: readonly LivedbVector[];
}

/** The result of a call that fails, with the error of its own language. */
// @implements GEN-2, GEN-15
const FAILS: EncodedValue = { $fails: true };

/** A frozen suite (the harness's live capture) — read, never re-derived. */
// @implements GEN-2, GEN-15
function frozenSuite(path: string): Suite {
  if (!existsSync(path)) {
    throw new Error(`livedb: ${path} is missing — run \`npm run conformance:gen\` first`);
  }
  const suite = JSON.parse(readFileSync(path, 'utf8')) as Suite;
  if (suite.corpusVersion !== CORPUS_VERSION) {
    throw new Error(`livedb: ${path} corpusVersion ${suite.corpusVersion} != ${CORPUS_VERSION}`);
  }
  return suite;
}

/** Project the frozen exec suite onto the live dialects (the language legs' corpus). */
// @implements GEN-2, GEN-15
export function buildLivedbCorpus(): LivedbSuite {
  const vectors: LivedbVector[] = [];
  for (const v of frozenSuite(EXEC_SUITE).vectors) {
    // `config` bakes a different cap into the SQL ⇒ a different module than the language legs hold.
    if (v.kind !== 'exec' || v.config !== undefined) continue;
    vectors.push({
      name: v.name,
      dialect: v.dialect,
      entry: v.entry,
      input: v.input,
      ...(v.dialect === 'mysql' && v.uses !== undefined ? {} : { expectedStatements: v.expectedStatements }),
      expectedResult: v.expectedResult,
      ...(v.expectedDbState !== undefined ? { expectedDbState: v.expectedDbState } : {}),
      ...(v.verifies !== undefined ? { verifies: v.verifies } : {}),
    });
  }
  // Of the failures, those under no `config` (which would bake another cap into the SQL): the caps are the declaration's own.
  for (const v of frozenSuite(GUARD_SUITE).vectors) {
    if (v.kind !== 'expect-error' || Object.keys(v.config).length > 0) continue;
    vectors.push({
      name: v.name, dialect: v.dialect, entry: v.entry, input: v.input, expectedStatements: v.expectedStatements, expectedResult: FAILS,
      ...(v.expectedError !== undefined ? { expectedError: v.expectedError } : {}), ...(v.expectedDbState !== undefined ? { expectedDbState: v.expectedDbState } : {}),
      ...(v.verifies !== undefined ? { verifies: v.verifies } : {}),
    });
  }
  if (vectors.length === 0) throw new Error('livedb: the exec suite yielded no live-dialect vectors');
  return {
    suite: 'livedb',
    corpusVersion: CORPUS_VERSION,
    note:
      "The methods of conformance/declarations.ts, executed by each language runtime's OWN " +
      'bc-generated module against a SQLite file and live PostgreSQL + MySQL. Every expected field is the one the TS ' +
      'leg captured from the same declaration on the same database (conformance/vectors/exec.json) — ' +
      'a language leg is byte-compared against the TS reference, statements and full nested result ' +
      'alike.',
    schema: SCHEMA,
    ownSchema: OWN_SCHEMA,
    reset: { postgres: resetStatements('postgres'), mysql: resetStatements('mysql') },
    vectors,
  };
}

/** Stable, pretty JSON so the corpus diffs cleanly and freezes deterministically. */
// @implements GEN-2, GEN-15
function serialize(suite: LivedbSuite): string {
  return JSON.stringify(suite, null, 2) + '\n';
}

/**
 * (Re)generate the language modules AND write the live-DB corpus. Returns the corpus path.
 * `mode: 'check'` drift-gates the modules and the corpus instead of writing them.
 */
// @implements GEN-2, GEN-15
export async function writeLivedbCorpus(mode: 'generate' | 'check' = 'generate'): Promise<string> {
  await generateLanguageModules(mode);
  const serialized = serialize(buildLivedbCorpus());
  if (mode === 'check') {
    if (!existsSync(LIVEDB_CORPUS)) throw new Error(`livedb: ${LIVEDB_CORPUS} is missing`);
    if (readFileSync(LIVEDB_CORPUS, 'utf8') !== serialized) {
      throw new Error(`livedb: ${LIVEDB_CORPUS} has drifted from the frozen exec suite — regenerate it`);
    }
    return LIVEDB_CORPUS;
  }
  mkdirSync(LIVEDB_DIR, { recursive: true });
  writeFileSync(LIVEDB_CORPUS, serialized, 'utf8');
  return LIVEDB_CORPUS;
}
