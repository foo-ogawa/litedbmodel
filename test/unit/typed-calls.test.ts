/**
 * A call of a generated method with another type than it declares, or with a column its model does not declare, does not
 * compile, nor does a null in a column that holds none: of the module generated for each database. `npm run types:check`
 * compiles this file too, and fails when one of the lines below marked `@ts-expect-error` is accepted.
 */
import 'reflect-metadata';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { generateBehaviors } from '../../src';
import { Item } from './typed-calls-repo';

// @verifies FR-023-03
describe('a model', () => {
  it('has no column it does not declare', () => {
    const wrong = () => [
      // @ts-expect-error the model declares no such column
      Item.find([[Item.nope, 1n]]),
    ];
    expect(wrong).toBeTypeOf('function');
  });
});

const ROOT = resolve(__dirname, '../..');

/** The errors of `file`, compiled as the tests are. */
function errorsOf(file: string): string[] {
  const config = ts.readConfigFile(resolve(ROOT, 'test/tsconfig.json'), ts.sys.readFile).config;
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, resolve(ROOT, 'test'));
  const program = ts.createProgram([file], { ...options, noEmit: true });
  return ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
}

describe.each(['sqlite', 'postgres', 'mysql'] as const)('a generated method, on %s', (dialect) => {
  const out = resolve(ROOT, `conformance/.generated/typed-calls/${dialect}.ts`);
  beforeAll(async () => {
    mkdirSync(dirname(out), { recursive: true });
    await generateBehaviors({
      source: resolve(__dirname, 'typed-calls-repo.ts'), behavior: 'ItemRepo', dialect, lang: 'typescript', out,
      leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
    });
  }, 120_000);
  /** The errors of a use of the function the generated module has for the method. */
  const errorsWith = (name: string, use: string) => {
    const caller = resolve(dirname(out), `${dialect}-${name}.ts`);
    writeFileSync(caller, `import { bindAsync } from './${dialect}/behaviors';\nconst { byId } = bindAsync(undefined as never);\n${use}\n`);
    return errorsOf(caller);
  };

  // @verifies FR-023-02
  it('refuses a call with another type than it declares', () => {
    expect(errorsWith('wrong', "void byId({ id: '1' });")).toEqual([expect.stringContaining("Type 'string' is not assignable to type 'bigint'")]);
  }, 120_000);

  // @verifies FR-019-01
  it('gives a column that holds no null a type that refuses one', () => {
    expect(errorsWith('null', 'void byId({ id: 1n }).then(([row]) => { row.name = null; row.label = null; });')).toEqual(["Type 'null' is not assignable to type 'string'."]);
  }, 120_000);
});
