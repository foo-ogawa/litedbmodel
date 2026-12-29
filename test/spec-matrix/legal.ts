/** Which kinds of values the types of the library take in each place: the compiler is asked, over the calls of `values.ts`. */
import { resolve } from 'node:path';
import ts from 'typescript';
import { KINDS, PLACES, type Kind, type PlaceName } from './values';

/** The kinds as an application writes them. */
const WRITTEN: Record<Kind, string> = {
  text: "'a'", emptyText: "''", integer: '1n', number: '1', fraction: '1.5', nan: 'NaN', infinity: 'Infinity', over64: '18446744073709551616n', boolean: 'true', null: 'null',
  undefined: 'undefined', skip: 'SKIP', date: 'new Date()', invalidDate: 'new Date(NaN)', emptyList: '[]', list: "['a', 'b']", integers: '[1n, 2n]', listOfNull: "['a', null]",
  listOfUndefined: "['a', undefined]", listOfSkip: "['a', SKIP]", object: '{ a: 1 }', objects: '[{ a: 1 }, { a: 2 }]', bytes: 'new Uint8Array([1, 2])', sql: "dbRaw(\"'a'\")", function: "() => 'a'", symbol: "Symbol('x')",
};

export function legal(): ReadonlySet<string> {
  const cells = (Object.keys(PLACES) as PlaceName[]).flatMap((place) => (Object.keys(KINDS) as Kind[]).map((kind) => ({ place, kind })));
  // The call as it is run, with the kind written where its argument stands. The compiler of the tests leaves the names of the imports in front.
  const lines = cells.map(({ place, kind }) => {
    const text = String(PLACES[place].call).replace(/__vi_import_\d+__\.|__vite_ssr_import_\d+__\.|\(0, ([\w.]+)\)/g, (_m, name: string | undefined) => name ?? '');
    const [, async = '', arg, body] = /^(async )?\(?(\w+)\)? => ([\s\S]*)$/.exec(text)!;
    return `void (${async}() => ${body.replace(new RegExp(`\\b${arg}\\b(?!:)`, 'g'), `(${WRITTEN[kind]})`).replace(/\s*\n\s*/g, ' ')});`;
  });
  const file = resolve(__dirname, 'legal.made.ts');
  const source = `import { column, DBModel, dbDynamic, dbRaw, parentRef, SKIP, sql } from '../../src';\nimport { beside, Filtered, given, Owner, Post, User } from './values';\nconst at = new Date();\nvoid [beside, column, DBModel, given, at];\n${lines.join('\n')}\n`;
  const { config } = ts.readConfigFile(resolve(__dirname, '../tsconfig.json'), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, resolve(__dirname, '..'));
  const host = ts.createCompilerHost({ ...options, noEmit: true });
  const [read, exists] = [host.getSourceFile.bind(host), host.fileExists.bind(host)];
  host.fileExists = (f) => f === file || exists(f);
  host.getSourceFile = (f, ...rest) => (f === file ? ts.createSourceFile(f, source, ts.ScriptTarget.ES2022, true) : read(f, ...rest));
  const program = ts.createProgram([file], { ...options, noEmit: true }, host);
  const made = program.getSourceFile(file)!;
  const wrong = new Set([...program.getSyntacticDiagnostics(made), ...program.getSemanticDiagnostics(made)].map((d) => made.getLineAndCharacterOfPosition(d.start!).line - 4));
  if ([...wrong].some((l) => l < 0)) throw new Error('the calls could not be read');
  return new Set(cells.filter((_c, i) => !wrong.has(i)).map(({ place, kind }) => `${place} / ${kind}`));
}
