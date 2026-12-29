/** The files one `generateBehaviors` call writes for `./emit-models` `Blog`: they compile, and what they declare is named by the rules. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DBModel, generateBehaviors, type GenerateSpec } from '../../src';

const ROOT = resolve(__dirname, '../..');
const DIR = join(ROOT, 'conformance/.generated/one-call');

/** One call. @returns the path of the file the application is given. */
async function generated(lang: GenerateSpec['lang'], dialect: GenerateSpec['dialect'], extension: string): Promise<string> {
  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
  const out = join(DIR, `${lang}-${dialect}`, `blog.${extension}`);
  mkdirSync(dirname(out), { recursive: true });
  await generateBehaviors({
    source: join(ROOT, 'test/scp/emit-models.ts'), behavior: 'Blog', dialect, lang, out,
    leafImport: join(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: join(ROOT, 'src/index.js'),
    ...(lang === 'go' ? { typesIn: 'example.com/app/blog' } : {}), // the file is in no module here
  });
  return out;
}

// @verifies GEN-1-01
describe('the TypeScript of one call', () => {
  // GEN-1: "One generate call for a class of `@behavior` methods, a dialect and a language writes the generated module"
  it('compiles as strict TypeScript, for each database', async () => {
    const files: string[] = [];
    for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) files.push(await generated('typescript', dialect, 'ts'));
    const project = join(DIR, 'tsconfig.json');
    writeFileSync(project, JSON.stringify({ extends: join(ROOT, 'conformance/tsconfig.json'), include: [], files }));
    const { status, stdout } = spawnSync(join(ROOT, 'node_modules/.bin/tsc'), ['-p', project], { cwd: ROOT, encoding: 'utf8' });
    expect(stdout).toBe('');
    expect(status).toBe(0);
  }, 120_000);
});

const METHODS = [
  'usersWithPosts', 'usersByIds', 'feed', 'authorsWithAnyPost', 'usersWhoWrote', 'postsOfAuthorView', 'pagedPosts', 'lockedPosts', 'tenantPostsByKeys',
  'tenantUsersWithPosts', 'createUser', 'renameUser', 'removeUser', 'createComments', 'retitlePosts', 'removeComments',
];
const pascal = (name: string): string => name[0].toUpperCase() + name.slice(1);
const snake = (name: string): string => name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
const found = (text: string, declared: RegExp): string[] => [...text.matchAll(declared)].map((m) => m[1]);
/** What a call fails with: not a row, nor a value. */
const FAILURES = ['BehaviorError', 'ErrorDetail'];
/** The text of every file of a call: those next to the one the application is given are its parts. */
const allOf = (file: string): string => readdirSync(dirname(file), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');

/** What each language declares for its application: a name that starts with `_` (in Go `F__`) is not for it. */
const LANGUAGES: readonly [GenerateSpec['lang'], string, (method: string) => string, (text: string) => { types: string[]; methods: string[] }][] = [
  ['go', 'go', pascal, (text) => ({ types: found(text, /^type (?!F__)([A-Z]\w*)/gm), methods: found(text, /^func (?!F__)([A-Z]\w*)\(/gm) })],
  ['python', 'py', snake, (text) => ({ types: found(text, /^class ([A-Za-z]\w*)/gm), methods: found(text, /^def ([A-Za-z]\w*)/gm) })],
  ['php', 'php', (method) => method, (text) => ({ types: found(text, /^\s*final class ([A-Za-z]\w*)/gm), methods: found(text, /^\s*public static function ([A-Za-z]\w*)/gm) })],
  ['rust', 'rs', (method) => method, (text) => ({ types: found(text, /^pub (?:struct|type) ([A-Za-z]\w*)/gm), methods: found(text, /^pub fn ([A-Za-z]\w*)/gm) })],
];

// @verifies(ts) GEN-7-01
// @verifies(go) GEN-7-01
// @verifies(python) GEN-7-01
// @verifies(php) GEN-7-01
// @verifies(rust) GEN-7-01
describe('what the generated code declares', () => {
  // GEN-7: a row of all columns is its model, whatever relations a method has read for it; a returned key is `…PkeyResult`
  const ROWS = ['User', 'Comment', 'Post', 'AuthorPost', 'TenantPost', 'TenantUser', 'UserPkeyResult'];

  it.each(LANGUAGES)('%s: the rows and the methods of the rules, and nothing else', async (lang, extension, named, declared) => {
    const { types, methods } = declared(allOf(await generated(lang, 'sqlite', extension)));
    expect(methods.sort()).toEqual(METHODS.map(named).sort());
    // GEN-7: a row of selected columns and a value of a method are named after the method
    const ofMethod = (type: string): boolean => METHODS.some((m) => type.startsWith(pascal(m)));
    expect(types.filter((t) => !ofMethod(t) && !FAILURES.includes(t)).sort()).toEqual([...ROWS].sort());
    expect(types.filter(ofMethod)).toEqual(expect.arrayContaining(['PagedPostsPost', 'LockedPostsPost']));
  }, 60_000);

  // GEN-8: the application imports the file and goes on calling its own class
  it('typescript: nothing', async () => {
    expect(readFileSync(await generated('typescript', 'sqlite', 'ts'), 'utf8')).not.toMatch(/^export /m);
  }, 60_000);
});
