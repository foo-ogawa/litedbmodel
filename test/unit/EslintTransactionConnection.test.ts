/** `litedbmodel/eslint-plugin` reports a connection `transaction({ connection })` cannot run on. */
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Linter, type ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import ts from 'typescript';

const plugin = createRequire(import.meta.url)('../../eslint-plugin') as ESLint.Plugin & {
  configs: { recommended: { rules: Record<string, string> } };
};

const RULE = 'litedbmodel/no-misused-transaction-connection';

/** The message IDs reported for `code`. */
const reported = (code: string, options: { dir?: string; program?: ts.Program; file?: string } = {}): (string | undefined)[] =>
  new Linter(options.dir === undefined ? {} : { cwd: options.dir }).verify(code, [{
    files: ['**/*.ts'],
    languageOptions: {
      parser: tseslint.parser as Linter.Parser,
      parserOptions: options.program === undefined ? {} : { programs: [options.program] },
    },
    plugins: { litedbmodel: plugin },
    rules: { [RULE]: 'error' },
  }], options.file ?? 'use.ts').map((m) => m.messageId ?? m.message);

const BASES = [
  "import { DBModel } from 'litedbmodel';",
  'const DbA = DBModel.createDBBase(a);',
  'const DbB = DBModel.createDBBase(b);',
  'class User extends DbA {}',
  'class Post extends DbB {}',
].join('\n');

const inFunction = (body: string): string => `${BASES}\nasync function run(given: any, Model: any) {\n${body}\n}`;

// @verifies TX-7-2
describe('the connection given to transaction()', () => {
  it('is in the recommended rules as an error', () => {
    expect(plugin.configs.recommended.rules[RULE]).toBe('error');
  });

  it.each([
    ['a base', 'const conn = await DbA.acquireConnection(); await DbB.transaction(f, { connection: conn });'],
    ['a model of a base', 'const conn = await User.acquireConnection(); await Post.transaction(f, { connection: conn });'],
    ['DBModel', 'const conn = await DBModel.acquireConnection(); await DbA.transaction(f, { connection: conn });'],
    ['a base, to DBModel', 'const conn = await DbA.acquireConnection(); await DBModel.transaction(f, { connection: conn });'],
    ['written in place', 'await DbB.transaction(f, { connection: await DbA.acquireConnection() });'],
  ])('of another database is reported: %s', (_name, body) => {
    expect(reported(inFunction(body))).toEqual(['otherDatabase']);
  });

  it.each([
    ['the same base', 'const conn = await DbA.acquireConnection(); await DbA.transaction(f, { connection: conn });'],
    ['a model of the same base', 'const conn = await DbA.acquireConnection(); await User.transaction(f, { connection: conn });'],
    // The example of README.md@c304def85 "Transactions on an acquired connection".
    ['the README example of nesting', `const conn = await DbA.acquireConnection();
      try {
        await DbB.transaction(async () => {
          await DbA.transaction(async () => {}, { connection: conn });
        });
      } finally {
        conn.release();
      }`],
    ['a connection that was given to the function', 'await DbB.transaction(f, { connection: given });'],
    ['a target that was given to the function', 'const conn = await DbA.acquireConnection(); await Model.transaction(f, { connection: conn });'],
    ['a connection assigned twice', 'let conn = await DbA.acquireConnection(); conn = given; await DbB.transaction(f, { connection: conn });'],
    ['no connection option', 'await DbB.transaction(f, { retryLimit: 1 });'],
  ])('is not reported: %s', (_name, body) => {
    expect(reported(inFunction(body))).toEqual([]);
  });

  it('is not reported when a base is imported and there is no type information', () => {
    const code = "import { DbA, DbB } from './db';\nasync function run() { const conn = await DbA.acquireConnection(); await DbB.transaction(f, { connection: conn }); }";
    expect(reported(code)).toEqual([]);
  });

  it.each([
    ["'BEGIN'", "await conn.query('BEGIN'); await DbA.transaction(f, { connection: conn });"],
    ['a template without values', 'await conn.query(`start transaction isolation level serializable`); await DbA.transaction(f, { connection: conn });'],
    ['statements in between', "await conn.query('begin'); await conn.query('SELECT 1'); await conn.query('ROLLBACK TO SAVEPOINT s'); await DbA.transaction(f, { connection: conn });"],
  ])('BEGIN was sent on is reported: %s', (_name, body) => {
    expect(reported(inFunction(`const conn = await DbA.acquireConnection();\n${body}`))).toEqual(['alreadyBegun']);
  });

  it('BEGIN was sent on is reported for a connection that was given to the function', () => {
    expect(reported(inFunction("await given.query('BEGIN'); await DbA.transaction(f, { connection: given });"))).toEqual(['alreadyBegun']);
  });

  it.each([
    ['BEGIN in a branch that returns', "if (given) { await conn.query('BEGIN'); return; } await DbA.transaction(f, { connection: conn });"],
    ['BEGIN in the other branch', "if (given) { await conn.query('BEGIN'); } else { await DbA.transaction(f, { connection: conn }); }"],
    ['BEGIN in a branch without braces', "if (given) await conn.query('BEGIN'); else await DbA.transaction(f, { connection: conn });"],
    ['ended by END', "await conn.query('BEGIN'); await conn.query('END'); await DbA.transaction(f, { connection: conn });"],
    ['ended by ABORT', "await conn.query('BEGIN'); await conn.query('abort'); await DbA.transaction(f, { connection: conn });"],
    ['begun and ended in one text', "await conn.query('BEGIN; UPDATE t SET n = 1; COMMIT'); await DbA.transaction(f, { connection: conn });"],
    ['committed before', "await conn.query('BEGIN'); await conn.query('COMMIT'); await DbA.transaction(f, { connection: conn });"],
    ['BEGIN after the transaction', "await DbA.transaction(f, { connection: conn }); await conn.query('BEGIN');"],
    ['BEGIN in another function', "const begin = async () => { await conn.query('BEGIN'); }; await DbA.transaction(f, { connection: conn });"],
    ['BEGIN on another connection', "await given.query('BEGIN'); await DbA.transaction(f, { connection: conn });"],
    ['a statement put together', "await conn.query(`BEGIN ${given}`); await conn.query('BEG' + 'IN'); await DbA.transaction(f, { connection: conn });"],
  ])('is not reported: %s', (_name, body) => {
    expect(reported(inFunction(`const conn = await DbA.acquireConnection();\n${body}`))).toEqual([]);
  });

  it('BEGIN was sent on is reported when the call is in a block inside that of BEGIN', () => {
    const body = "const conn = await DbA.acquireConnection(); await conn.query('BEGIN'); try { await DbA.transaction(f, { connection: conn }); } finally { conn.release(); }";
    expect(reported(inFunction(body))).toEqual(['alreadyBegun']);
  });

  it('is not reported for a connection that was assigned again after BEGIN', () => {
    const body = "let conn = await DbA.acquireConnection(); await conn.query('BEGIN'); conn = await DbA.acquireConnection(); await DbA.transaction(f, { connection: conn });";
    expect(reported(inFunction(body))).toEqual([]);
  });

  // The form of README.md, `export const User = UserModel.asModel()`.
  it('follows asModel() to the class it was made of', () => {
    const models = 'class UserModel extends DbA {}\nexport const User = UserModel.asModel() as typeof UserModel;\nexport type User = UserModel;';
    const body = 'async function run() { const conn = await User.acquireConnection(); await DbB.transaction(f, { connection: conn }); }';
    expect(reported(`${BASES.replace('class User extends DbA {}\n', '')}\n${models}\n${body}`)).toEqual(['otherDatabase']);
  });
});

// @verifies TX-7-2
describe('transaction() after BEGIN was sent with execute()', () => {
  it.each([
    ['DBModel', "await DBModel.execute('BEGIN'); await DBModel.transaction(f);"],
    ['a base and a model of it', "await DbA.execute('BEGIN'); await User.transaction(f, { retryLimit: 1 });"],
  ])('is reported: %s', (_name, body) => {
    expect(reported(inFunction(body))).toEqual(['alreadyExecuted']);
  });

  it('is reported inside a method of a model', () => {
    const code = `${BASES}\nclass Job extends DbA { @behavior static async run() { await DbA.execute('BEGIN'); await DbA.transaction(async () => {}); } }`;
    expect(reported(code)).toEqual(['alreadyExecuted']);
  });

  it.each([
    ['another database', "await DbA.execute('BEGIN'); await DbB.transaction(f);"],
    ['committed before', "await DbA.execute('BEGIN'); await DbA.execute('COMMIT'); await DbA.transaction(f);"],
    ['BEGIN in a branch', "if (given) { await DbA.execute('BEGIN'); return; } await DbA.transaction(f);"],
    ['a sender that was given to the function', "await given.execute('BEGIN'); await given.transaction(f);"],
    ['another statement', "await DbA.execute('UPDATE t SET n = 1'); await DbA.transaction(f);"],
  ])('is not reported: %s', (_name, body) => {
    expect(reported(inFunction(body))).toEqual([]);
  });
});

// @verifies TX-7-2
describe('the database of a model declared in another file, with type information', () => {
  let dir: string;
  let program: ts.Program;
  const sources: Record<string, string> = {
    'litedbmodel.ts': [
      'export abstract class DBModel {',
      '  static createDBBase(config: unknown): typeof DBModel { return this; }',
      '  static asModel(): unknown { return this; }',
      '  static async acquireConnection(): Promise<{ query(sql: string): Promise<void> }> { return undefined as never; }',
      '  static async transaction(func: () => Promise<void>, options?: { connection?: unknown }): Promise<void> {}',
      '}',
    ].join('\n'),
    'db.ts': "import { DBModel } from './litedbmodel';\nexport const DbA = DBModel.createDBBase(1);\nexport const DbB = DBModel.createDBBase(2);",
    'as-model.ts': "import { DbA } from './db';\nclass NoteModel extends DbA {}\nexport const Note = NoteModel.asModel() as typeof NoteModel;\nexport type Note = NoteModel;",
    'note.ts': [
      "import { DbB } from './db';",
      "import { Note } from './as-model';",
      'export async function run() {',
      '  const conn = await Note.acquireConnection();',
      '  await DbB.transaction(async () => {}, { connection: conn });',
      '}',
    ].join('\n'),
    'models.ts': "import { DbA, DbB } from './db';\nexport class User extends DbA {}\nexport default class Post extends DbB {}",
    'other.ts': [
      "import { DbA } from './db';",
      "import Post, { User } from './models';",
      'export async function run() {',
      '  const conn = await User.acquireConnection();',
      '  await Post.transaction(async () => {}, { connection: conn });',
      '}',
    ].join('\n'),
    'same.ts': [
      "import { DbA } from './db';",
      "import { User } from './models';",
      'export async function run(Model: typeof DbA) {',
      '  const conn = await User.acquireConnection();',
      '  await DbA.transaction(async () => {}, { connection: conn });',
      '  await Model.transaction(async () => {}, { connection: conn });',
      '}',
    ].join('\n'),
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lint-connection-'));
    for (const [name, text] of Object.entries(sources)) writeFileSync(join(dir, name), text);
    program = ts.createProgram(Object.keys(sources).map((name) => join(dir, name)), { strict: true, target: ts.ScriptTarget.ES2022 });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const lint = (name: string) => reported(sources[name]!, { dir, program, file: join(dir, name) });

  it('reports a connection of another database', () => {
    expect(lint('other.ts')).toEqual(['otherDatabase']);
  });

  it('follows asModel() across files', () => {
    expect(lint('note.ts')).toEqual(['otherDatabase']);
  });

  it('reports nothing for the same base, or for a target it cannot decide', () => {
    expect(lint('same.ts')).toEqual([]);
  });
});
