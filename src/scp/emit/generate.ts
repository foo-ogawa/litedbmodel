/**
 * litedbmodel v2 SCP — `@behavior` methods → a file of the language that runs them.
 *
 * `lowerBehaviors` writes the module `bc generate` reads, `bc generate` writes the code. The module is a cache file: the
 * application neither writes nor reads it.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { lowerModule, type LoweredModule, type LowerSpec } from './lower';
import { ROWS, type TargetLanguage } from './emitter';
import { type Names, rowFiles } from './row-types';

// @implements GEN-1
export interface GenerateSpec extends Omit<LowerSpec, 'language'> {
  /** The language of the generated file. */
  readonly lang: TargetLanguage;
  /** The path of the generated file. */
  readonly out: string;
  /** Where the file generated for TypeScript imports this library from. Default `litedbmodel`. */
  readonly runtimeImport?: string;
  /**
   * Where the types of the rows are, for the code that uses them: the import path of the package of `out` in Go, the package
   * of `out` in Python, a namespace in PHP. By default it is found from the `go.mod` or the `__init__.py` files above `out`,
   * and in PHP is that of the other classes of `out`, `BehaviorContractsNative\\<behavior>`.
   */
  readonly typesIn?: string;
}

/** The leaves of `src/scp/leaf-transport.ts`, and the function each runtime has for them, in the case of its language. */
// @implements GEN-1, BC-1
const LEAVES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(['query', 'queryRows', 'rowGroup', 'joined', 'writable', 'takeLock', 'writeSQL', 'writeReturning', 'runSQL', 'distinct', 'tuples', 'firsts', 'seconds', 'loadedMany', 'loadedManyKeyed', 'loadedOne', 'loadedOneKeyed', 'held', 'heldIn', 'first', 'one', 'concat', 'batches', 'now', 'dateText', 'likeText', 'hexText', 'numeral', 'numberText', 'fractionKey', 'keysToMatch', 'withEqualKeys', 'pageCount', 'jsonText'].map((n) => [n, n])),
  transaction: 'runInTransaction',
  withWriter: 'runWithWriter',
};
// @implements GEN-1
const snake = (name: string): string => name.replace(/([a-z])([A-Z]+)/g, '$1_$2').toLowerCase();
// @implements GEN-1
const pascal = (name: string): string => name[0].toUpperCase() + name.slice(1);

/** The Go package of the runtime. */
// @implements GEN-1
export const GO_RUNTIME = 'github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime';

/** How `bc generate` writes each language: its emitter, and where the runtime is. */
// @implements GEN-1, BC-1
const TARGETS: Readonly<Record<TargetLanguage, { readonly emitter: string; readonly leaf?: (name: string) => string; readonly from: Readonly<Record<string, string>> }>> = {
  typescript: { emitter: 'typescript-native', from: {} },
  go: {
    emitter: 'go-typed-native',
    leaf: pascal,
    from: { 'shared-types-import': `${GO_RUNTIME}/wire`, 'leaf-transport-import': GO_RUNTIME },
  },
  rust: {
    emitter: 'rust-typed-native',
    leaf: snake,
    from: { 'shared-types-import': 'litedbmodel_runtime::generated', 'leaf-transport-import': 'litedbmodel_runtime::generated' },
  },
  python: {
    emitter: 'python-native',
    leaf: snake,
    from: { 'leaf-transport-import': 'litedbmodel_runtime.leaves' },
  },
  php: { emitter: 'php-native', leaf: (name) => name, from: { 'leaf-transport-import': 'LiteDbModel\\Runtime\\Leaves' } },
};

/** The options of `bc generate` for a language. */
// @implements GEN-1, BC-1
export function bcOptions(lang: TargetLanguage): string[] {
  const { emitter, leaf, from } = TARGETS[lang];
  return [
    '--lang', emitter,
    ...Object.entries(from).flatMap(([name, value]) => [`--${name}`, value]),
    ...(leaf === undefined ? [] : ['--leaf-transport', ...Object.entries(LEAVES).map(([n, f]) => `${n}=${leaf(f)}`)]),
  ];
}

/**
 * Generate the `@behavior` methods of one class into a file.
 *
 * ```ts
 * await generateBehaviors({ source: 'src/user-repo.ts', behavior: 'UserRepo', dialect: 'postgres', lang: 'go', out: 'gen/userrepo/userrepo.go' });
 * ```
 */
// @implements GEN-1
export async function generateBehaviors(spec: GenerateSpec): Promise<void> {
  const path = resolve(spec.out);
  if (spec.lang === 'typescript') return bindingFile(spec, path);
  const { notRead } = await generateModule(spec, path);
  for (const [relation, why] of notRead) console.warn(`generateBehaviors: ${spec.behavior}: a row has no method for the relation ${relation}: ${why}`);
}

/**
 * TypeScript: the application goes on calling its class, and `out`, imported once, puts the generated code behind it. A
 * method that cannot be generated stays as it is, and is named on the console.
 */
// @implements GEN-8, GEN-9
async function bindingFile(spec: GenerateSpec, path: string): Promise<void> {
  const file = basename(path).replace(/\.ts$/, '');
  const { bound, skipped, records, asRead, models, changing } = await generateModule(spec, join(dirname(path), file, 'behaviors.ts'), { models: true });
  for (const { name, why } of skipped) console.warn(`generateBehaviors: ${spec.behavior}.${name} is not generated, and runs as it is: ${why}`);
  const { modelStamp } = await import('../../behaviors');
  const { DBModel } = await import('../../DBModel');
  const importOf = (file: string): string => {
    const from = relative(dirname(path), file).replace(/\\/g, '/').replace(/\.ts$/, '.js');
    return JSON.stringify(from.startsWith('.') ? from : `./${from}`);
  };
  const modules = [...new Set(models.flatMap((m) => m.from?.module ?? []))];
  const classes = models.map((m) => m.model as unknown as typeof DBModel);
  const limits = models.map(({ limits: l, from }, i) => {
    const model = from === undefined ? '' : `, m${modules.indexOf(from.module)}.${from.name}`;
    return `${DBModel._nameOfModel(classes[i])}: [${l.findHardLimit ?? null}, ${l.hasManyHardLimit ?? null}${model}]`;
  });
  writeFileSync(path, `// GENERATED by litedbmodel (generateBehaviors). DO NOT EDIT.
// Import it once, where the application starts: the methods of ${spec.behavior} then run the generated code.
import { bindBehaviors, generatedRuntime } from ${JSON.stringify(spec.runtimeImport ?? 'litedbmodel')};
import { ${spec.behavior} } from ${importOf(resolve(spec.source))};
${modules.map((m, i) => `import * as m${i} from ${importOf(m)};\n`).join('')}import { bindAsync } from './${file}/behaviors.js';

const g = generatedRuntime('${spec.dialect}', { ${limits.join(', ')} });
${records.map((s) => `${s}\n`).join('')}const run = bindAsync(g.leaves(${asRead}) as never);

bindBehaviors(${spec.behavior}, {
  file: './${file}.js',
  stamp: { made: '${modelStamp(classes, changing)}', now: ${changing.length === 0 ? 'g.now' : `() => g.now(${JSON.stringify(changing)})`} },
  fallback: g.fallback,
  methods: {
${bound.map((b) => `    ${b.name}: { run: ${b.run}, result: ${b.result}${b.asWritten === undefined ? '' : `, asWritten: ${b.asWritten}`} },`).join('\n')}
  },
});
`);
}

/**
 * The code `bc` writes for the methods, in one file: what {@link generateBehaviors} puts behind the file it is asked for.
 *
 * @param how `check` compares the file with the code instead, and fails when they differ. `edit` is applied to the lowered
 *   module: how a test breaks it on purpose. `models`: see {@link lowerModule}. `byName`: the TypeScript also has
 *   `bindJson` and `bindJsonAsync`, whose methods take their arguments by name.
 */
// @implements GEN-1, BC-1
export async function generateModule(
  spec: Omit<GenerateSpec, 'out'>,
  out: string,
  how: { readonly check?: boolean; readonly edit?: (source: string) => string; readonly models?: boolean; readonly byName?: boolean } = {},
): Promise<LoweredModule & { readonly from: string }> {
  const { lang, ...rest } = spec;
  const lowerResult = await lowerModule({ ...rest, language: lang }, how.models);
  const { source, rows } = lowerResult;
  const from = lowered(spec, how.edit?.(source) ?? source, lowerResult.rowTypes);
  const files = lang === 'typescript' || !rows.some((r) => r.relations.length > 0) ? undefined : { language: lang, dir: dirname(out), name: basename(out).replace(/\.\w+$/, ''), behavior: spec.behavior, rows, within: spec.typesIn ?? withinOf(lang, out, spec.behavior) };
  const names = files === undefined ? undefined : await bcNames(spec.source, files.language);
  const placed = files === undefined ? undefined : rowFiles(files.language, files, names!, GO_RUNTIME);
  const behaviors = placed?.behaviors ?? out;
  mkdirSync(dirname(behaviors), { recursive: true });
  const types = placed?.typeImport === undefined ? [] : ['--type-import', `./${basename(from).replace(/\.ts$/, '.rows.js')}=${placed.typeImport}`];
  await bc(spec.source, [how.check === true ? 'check' : 'generate', '--from', from, '--behavior', spec.behavior, '--out', behaviors, ...types, ...bcOptions(lang), ...(how.byName === true ? ['--wire-entry'] : [])]).catch((e: Error) => {
    throw new Error(`generateBehaviors: ${spec.behavior} (${lang}, ${spec.dialect}): ${e.message}`);
  });
  if (files !== undefined) {
    const own = lang === 'go' ? { package: /^package (\w+)$/m.exec(readFileSync(behaviors, 'utf8'))![1] } : {};
    for (const [path, text] of rowFiles(files.language, { ...files, ...own }, names!, GO_RUNTIME).files) {
      if (how.check === true) {
        if (!existsSync(path) || readFileSync(path, 'utf8') !== text) throw new Error(`generateBehaviors: ${spec.behavior} (${lang}, ${spec.dialect}): ${path} is not what is generated now`);
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  }
  return { ...lowerResult, from };
}

/** Where `out` is, as the code that uses it names it. */
// @implements GEN-1, REL-8
function withinOf(lang: TargetLanguage, out: string, behavior: string): string {
  if (lang === 'php') return `BehaviorContractsNative\\${behavior}`;
  if (lang === 'go') {
    const given = `give typesIn, the import path of the package of '${out}'`;
    const root = above(out, 'go.mod', given);
    const module = /^module (\S+)$/m.exec(readFileSync(join(root, 'go.mod'), 'utf8'))?.[1];
    if (module === undefined) throw new Error(`generateBehaviors: '${join(root, 'go.mod')}' names no module; ${given}`);
    return [module, ...relative(root, dirname(resolve(out))).split(/[\\/]/).filter((p) => p !== '')].join('/');
  }
  const parts: string[] = [];
  for (let at = dirname(resolve(out)); existsSync(join(at, '__init__.py')); at = dirname(at)) parts.unshift(basename(at));
  return parts.join('.');
}

/** The lowered module, in the cache of the packages the source uses: `bc` resolves its imports from there. */
// @implements GEN-1
function lowered(spec: Omit<GenerateSpec, 'out'>, source: string, rows?: string): string {
  const dir = join(above(spec.source, 'node_modules'), 'node_modules', '.cache', 'litedbmodel');
  const file = join(dir, `${spec.behavior}.${spec.dialect}.${createHash('sha256').update(source).update(rows ?? '').digest('hex').slice(0, 12)}.ts`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, rows === undefined ? source : source.replace(ROWS, `./${basename(file).replace(/\.ts$/, '.rows.js')}`));
  if (rows !== undefined) writeFileSync(file.replace(/\.ts$/, '.rows.ts'), rows);
  return file;
}

/** The nearest directory above `file` that has `path` in it. */
// @implements GEN-1
function above(file: string, path: string, otherwise?: string): string {
  for (let at = dirname(resolve(file)); ; at = dirname(at)) {
    if (existsSync(join(at, path))) return at;
    if (dirname(at) === at) throw new Error(`generateBehaviors: no '${path}' above '${file}'${otherwise === undefined ? '' : `; ${otherwise}`}`);
  }
}

/** The `behavior-contracts` that `source` imports: where it is, and its package.json. */
// @implements GEN-1, BC-1
function bcOf(source: string): { readonly root: string; readonly version: string; readonly bin: { readonly bc: string }; readonly exports: Readonly<Record<string, { readonly import: string } | undefined>> } {
  const root = join(above(source, join('node_modules', 'behavior-contracts', 'package.json')), 'node_modules', 'behavior-contracts');
  return { root, ...(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Omit<ReturnType<typeof bcOf>, 'root'>) };
}

/** What the code that `bc` writes for `language` calls the types of a declaration and their fields. */
// @implements GEN-7, BC-1
async function bcNames(source: string, language: TargetLanguage): Promise<Names> {
  const { root, version, exports } = bcOf(source);
  const names = exports['./names'];
  if (names === undefined) throw new Error(`generateBehaviors: behavior-contracts ${version} does not tell the names it generates; install the version litedbmodel depends on`);
  const { typeName, fieldName } = (await import(pathToFileURL(join(root, names.import)).href)) as Record<'typeName' | 'fieldName', (emitter: string, name: string) => string>;
  const { emitter } = TARGETS[language];
  return { type: (name) => typeName(emitter, name), field: (name) => fieldName(emitter, name) };
}

/** Run the `bc` of the `behavior-contracts` that `source` imports. */
// @implements GEN-1, BC-1
export async function bc(source: string, args: readonly string[]): Promise<void> {
  const { root, bin } = bcOf(source);
  await promisify(execFile)(process.execPath, [join(root, bin.bc), ...args]).catch((e: { stderr?: string; message: string }) => {
    throw new Error(e.stderr?.trim() || e.message);
  });
}
