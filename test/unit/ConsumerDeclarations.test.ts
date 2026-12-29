/**
 * A project that writes declarations (`declaration: true`) can export a value whose inferred type comes from
 * litedbmodel: each type such a type names is one the package's entry point exports, or one the compiler can print
 * expanded. Otherwise the project fails with TS2742 ("cannot be named").
 *
 * The package is built and packed as it is published, installed into a project outside this repository, and the
 * project is compiled with both module resolutions that read its `exports`.
 *
 * The same installed package shows its public names: the ones the API reference (`docs/api`) lists.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(__dirname, '../..');
const TSC = resolve(ROOT, 'node_modules/.bin/tsc');
const FIXTURE = resolve(ROOT, 'test/fixtures/consumer-declarations/index.ts');

/** The names the API reference lists: the pages its index links, and what the index writes in full. */
// @implements API-1
function documentedNames(): string[] {
  const index = readFileSync(join(ROOT, 'docs/api/README.md'), 'utf8');
  const pages = [...index.matchAll(/\]\((?:classes|interfaces|functions)\/(\w+)\.md\)/g)].map((m) => m[1]!);
  const written = [...index.slice(index.indexOf('\n## Type Aliases')).matchAll(/^#### (\w+)$/gm)].map((m) => m[1]!);
  return [...new Set([...pages, ...written])];
}

/** `source`, compiled as a file of the project that installed the package. */
// @implements API-1
function compile(project: string, source: string) {
  const path = join(project, 'probe.ts');
  writeFileSync(path, source);
  const program = ts.createProgram([path], {
    strict: true, noEmit: true, skipLibCheck: true, experimentalDecorators: true, target: ts.ScriptTarget.ES2022, types: [],
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  });
  return { program, checker: program.getTypeChecker(), file: program.getSourceFile(path)! };
}

// @implements API-1
function declared(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

/** Every type the declarations of `roots` name, and the types those name, inside the package. */
// @implements API-1
function namedBy(checker: ts.TypeChecker, roots: ts.Symbol[], packageDir: string): Set<ts.Symbol> {
  const reached = new Set<ts.Symbol>();
  const queue = [...roots];
  // @implements API-1
  const visit = (node: ts.Node): void => {
    const name = ts.isTypeReferenceNode(node) ? node.typeName
      : ts.isExpressionWithTypeArguments(node) ? node.expression
        : ts.isTypeQueryNode(node) ? node.exprName
          : ts.isImportTypeNode(node) ? node.qualifier
            : undefined;
    const found = name && checker.getSymbolAtLocation(name);
    if (found) {
      const symbol = declared(checker, found);
      if (!reached.has(symbol)) {
        reached.add(symbol);
        queue.push(symbol);
      }
    }
    ts.forEachChild(node, visit);
  };
  while (queue.length > 0) {
    for (const declaration of queue.pop()!.declarations ?? []) {
      if (declaration.getSourceFile().fileName.includes(packageDir)) visit(declaration);
    }
  }
  return reached;
}

// @verifies API-1, API-1-01, API-1-02
describe('the declarations of a project that uses the packed package', () => {
  let work: string;
  let project: string;

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'litedbmodel-consumer-'));
    const pkg = join(work, 'package');
    mkdirSync(pkg);
    copyFileSync(join(ROOT, 'package.json'), join(pkg, 'package.json'));
    execFileSync(TSC, ['-p', join(ROOT, 'tsconfig.json'), '--outDir', join(pkg, 'dist'), '--declarationMap', 'false', '--sourceMap', 'false']);
    execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', work, '--cache', join(work, 'npm-cache')], { cwd: pkg, stdio: 'pipe' });
    const tarball = readdirSync(work).find((file) => file.endsWith('.tgz'))!;

    project = join(work, 'project');
    const installed = join(project, 'node_modules/litedbmodel');
    mkdirSync(installed, { recursive: true });
    execFileSync('tar', ['-xzf', join(work, tarball), '-C', installed, '--strip-components=1']);
    for (const dependency of ['@types', 'behavior-contracts', 'reflect-metadata']) {
      symlinkSync(join(ROOT, 'node_modules', dependency), join(project, 'node_modules', dependency), 'dir');
    }
    copyFileSync(FIXTURE, join(project, 'index.ts'));
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
    writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        strict: true, declaration: true, emitDeclarationOnly: true, outDir: 'out', rootDir: '.',
        experimentalDecorators: true, skipLibCheck: true, target: 'ES2022', lib: ['ES2022'], types: ['node'],
      },
      files: ['index.ts'],
    }));
  }, 120_000);

  afterAll(() => rmSync(work, { recursive: true, force: true }));

  // @verifies API-1-02
  it.each([['nodenext', 'nodenext'], ['esnext', 'bundler']])('are written with module %s and moduleResolution %s', (module, moduleResolution) => {
    let errors = '';
    try {
      execFileSync(TSC, ['-p', 'tsconfig.json', '--module', module, '--moduleResolution', moduleResolution], { cwd: project, encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      errors = (e as { stdout: string }).stdout;
    }
    expect(errors).toBe('');
  }, 60_000);

  // Beside the listed names the entry exports only what the declarations of a user's project need, public or not
  // (types a listed name's declaration reaches, such as `ColumnsOf`), and values marked internal for the code the
  // package is built from.
  // @verifies API-1-01
  it('exports the names the API reference lists, and no other name a user could take as public', () => {
    const { checker, file } = compile(project, "import * as api from 'litedbmodel';\nexport { api };\n");
    const specifier = (file.statements[0] as ts.ImportDeclaration).moduleSpecifier;
    const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(specifier)!);
    const listed = documentedNames();
    const names = exported.map((symbol) => symbol.name);
    expect(listed).toContain('DBModel');
    expect(listed.filter((name) => !names.includes(name))).toEqual([]);

    // @implements API-1
    const isValue = (symbol: ts.Symbol): boolean =>
      !symbol.declarations?.some((d) => ts.isExportSpecifier(d) && (d.isTypeOnly || d.parent.parent.isTypeOnly))
      && (declared(checker, symbol).flags & ts.SymbolFlags.Value) !== 0;
    const others = exported.filter((symbol) => !listed.includes(symbol.name));
    const unmarked = others.filter((symbol) => isValue(symbol)
      && !declared(checker, symbol).getJsDocTags(checker).some((tag) => tag.name === 'internal'));
    expect(unmarked.map((symbol) => symbol.name)).toEqual([]);

    const roots = exported.filter((symbol) => listed.includes(symbol.name)).map((symbol) => declared(checker, symbol));
    const reached = namedBy(checker, roots, 'node_modules/litedbmodel/');
    const unneeded = others.filter((symbol) => !isValue(symbol) && !reached.has(declared(checker, symbol)));
    expect(unneeded.map((symbol) => symbol.name)).toEqual([]);
  }, 60_000);

  // Names of the sources that no user writes, and a module of the package behind its entry points.
  // @verifies API-1
  it('cannot import a name that is not public', () => {
    const hidden = ['getTransactionContext', 'condsToRecord', 'createOrCond', 'CondElement'];
    const { program, file } = compile(project, [
      ...hidden.map((name) => `import { ${name} } from 'litedbmodel';`),
      "import * as below from 'litedbmodel/dist/DBValues';",
      `export const taken = [${hidden.slice(0, 3).join(', ')}, below];`,
      'export type Taken = CondElement;',
    ].join('\n'));
    const refused = program.getSemanticDiagnostics(file).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
    for (const name of [...hidden, "'litedbmodel/dist/DBValues'"]) {
      expect(refused.filter((message) => message.includes(name)), name).not.toEqual([]);
    }
    const load = createRequire(join(project, 'index.js'));
    expect(() => load.resolve('litedbmodel/dist/DBValues')).toThrow(/not defined by "exports"/);
    const manifest = JSON.parse(readFileSync(join(project, 'node_modules/litedbmodel/package.json'), 'utf8')) as { exports: object };
    expect(Object.keys(manifest.exports).sort()).toEqual(['.', './drivers', './eslint-plugin', './scp']);
  }, 60_000);

  // What a user writes, as the published documents and examples show it.
  // @verifies API-1
  it('lists in the API reference every name the README, the documents and the examples import', () => {
    const files = [
      'README.md',
      ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`),
      ...readdirSync(join(ROOT, 'test/examples')).map((f) => `test/examples/${f}`),
    ];
    const written = new Set<string>();
    for (const path of files) {
      for (const match of readFileSync(join(ROOT, path), 'utf8').matchAll(/import\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*['"]litedbmodel['"]/g)) {
        for (const part of match[1]!.split(',')) {
          const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!;
          if (name !== '') written.add(name);
        }
      }
    }
    expect(written).toContain('DBModel');
    // and the names the published documents and the change log show to a user without such an import
    for (const name of ['Column', 'Conds', 'CondsOf', 'OrderSpec', 'PkeyResult', 'WriteValue', 'Logger',
      'castToDatetime', 'castToJson', 'getTransactionConnection']) {
      written.add(name);
    }
    const listed = documentedNames();
    expect([...written].filter((name) => !listed.includes(name))).toEqual([]);
  });
});
