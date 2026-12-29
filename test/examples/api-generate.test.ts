// The files below are what the README shows (`npm run docs:check`). The test writes them as the files of an application, and runs them.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DBModel, generateBehaviors, Middleware, type GenerateSpec } from '../../src';

const MODEL = `
// #region generate-model generateBehaviors
// src/user-repo.ts
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model } from 'litedbmodel';

@model('posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
}
export const Post = PostModel.asModel();

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @hasMany(() => [User.id, Post.author_id]) declare posts: Promise<PostModel[]>;
}
export const User = UserModel.asModel();

export class UserRepo {
  @behavior static async withPosts(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    await user?.posts;
    return user;
  }
}
// #endregion
`;

const SCRIPT = `
// #region generate-script generateBehaviors
// generate.ts, run with: npx tsx generate.ts
import { generateBehaviors } from 'litedbmodel';

const repo = { source: 'src/user-repo.ts', behavior: 'UserRepo', dialect: 'sqlite' } as const;
await generateBehaviors({ ...repo, lang: 'typescript', out: 'src/user-repo.generated.ts' });
await generateBehaviors({ ...repo, lang: 'go', out: 'gen/userrepo/userrepo.go' });
// #endregion
`;

const CALL = `
// #region generate-call generateBehaviors
// src/titles.ts
import { Middleware } from 'litedbmodel';
import './user-repo.generated.js'; // UserRepo runs the generated code from here on
import { UserRepo } from './user-repo.js';

export function titlesOf(id: bigint): Promise<(string | undefined)[]> {
  return Middleware.run(async () => {
    const user = await UserRepo.withPosts(id);
    return ((await user?.posts) ?? []).map((post) => post.title);
  });
}
// #endregion
`;

const ROOT = resolve(__dirname, '../..');
const cwd = process.cwd();
let app: string;

beforeAll(() => {
  mkdirSync(join(ROOT, 'conformance/.generated'), { recursive: true });
  app = mkdtempSync(join(ROOT, 'conformance/.generated/app-'));
  for (const [file, text] of [['src/user-repo.ts', MODEL], ['generate.ts', SCRIPT], ['src/titles.ts', CALL], ['tsconfig.json', '{ "extends": "../../tsconfig.json", "include": ["src"] }'], ['go.mod', 'module example.com/app\n\ngo 1.25\n']] as const) {
    mkdirSync(dirname(join(app, file)), { recursive: true });
    writeFileSync(join(app, file), text);
  }
  mkdirSync(join(app, 'node_modules'));
  symlinkSync(ROOT, join(app, 'node_modules/litedbmodel'));
  symlinkSync(join(ROOT, 'node_modules/behavior-contracts'), join(app, 'node_modules/behavior-contracts'));
  process.chdir(app);
});
afterAll(() => {
  process.chdir(cwd);
  rmSync(app, { recursive: true });
});

const run = (file: string): Promise<Record<string, (id: bigint) => Promise<unknown>>> => import(pathToFileURL(join(app, file)).href);

// @verifies GEN-1-01, GEN-8, REL-8
it('the class, the script and the call of the README', async () => {
  const warned = vi.spyOn(console, 'warn');
  await run('generate.ts');
  expect(warned).not.toHaveBeenCalled(); // no method is left as it is written
  expect(readFileSync('gen/userrepo/userrepo.go', 'utf8')).toMatch(/^func WithPosts\(/m);

  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
  await Middleware.run(async () => {
    for (const sql of ['CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)', 'CREATE TABLE posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT)',
      "INSERT INTO users VALUES (1, 'Alice')", "INSERT INTO posts VALUES (1, 1, 'First'), (2, 1, 'Second'), (3, 2, 'Other')"]) await DBModel.execute(sql);
  });
  const { titlesOf } = await run('src/titles.ts');
  expect(await titlesOf(1n)).toEqual(['First', 'Second']);
  expect(await titlesOf(9n)).toEqual([]);

  const { UserRepo } = (await run('src/user-repo.ts')) as unknown as { UserRepo: { withPosts(id: bigint): Promise<{ posts: Promise<{ title?: string }[]> } | null> } };
  await Middleware.run(async () => {
    // #region generate-relation generateBehaviors
    const user = await UserRepo.withPosts(1n);
    const titles = ((await user?.posts) ?? []).map((post) => post.title);
    // #endregion
    expect(titles).toEqual(['First', 'Second']);
  });
}, 60_000);

// @verifies GEN-1-01
it.each([['go', 'go'], ['python', 'py'], ['php', 'php'], ['rust', 'rs']] as [GenerateSpec['lang'], string][])('the same class in %s, for each database', async (lang, extension) => {
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    const out = `gen/${lang}-${dialect}/user_repo.${extension}`;
    await generateBehaviors({ source: 'src/user-repo.ts', behavior: 'UserRepo', dialect, lang, out });
    // The file the application imports, and those beside it
    const written = readdirSync(dirname(out), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');
    expect(readFileSync(out, 'utf8')).toContain('GENERATED');
    expect(written).toMatch(/with_?posts/i);
    expect(written).toMatch(/\b(func \(r \*User\) Posts|def posts|function posts|pub fn posts)\(/);
  }
}, 60_000);

/** The modules of the README's class that the examples of the other languages run, committed beside them. */
const README_MODULES: [GenerateSpec['lang'], 'sqlite' | 'postgres', string][] = [
  ['go', 'sqlite', 'go/examples/userrepo/userrepo.go'],
  ['python', 'sqlite', 'python/tests/userrepo/user_repo.py'],
  ['php', 'sqlite', 'php/tests/userrepo/user_repo.php'],
  ['rust', 'postgres', 'rust/litedbmodel_runtime/tests/user_repo/user_repo.rs'],
];

// @verifies GEN-1-01
it('the generated code of the other languages’ examples is what the generator writes now', async () => {
  const root = mkdtempSync(join(ROOT, 'conformance/.generated/readme-'));
  mkdirSync(join(root, 'go'));
  writeFileSync(join(root, 'go/go.mod'), readFileSync(join(ROOT, 'go/go.mod'), 'utf8'));
  mkdirSync(join(root, 'python/tests/userrepo'), { recursive: true });
  writeFileSync(join(root, 'python/tests/userrepo/__init__.py'), '');
  const filesOf = (base: string, dir: string): string[] => readdirSync(join(base, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !e.parentPath.includes('__pycache__'))
    .map((e) => join(e.parentPath, e.name).slice(base.length + 1))
    .sort();
  for (const [lang, dialect, out] of README_MODULES) {
    mkdirSync(join(root, dirname(out)), { recursive: true });
    await generateBehaviors({ source: 'src/user-repo.ts', behavior: 'UserRepo', dialect, lang, out: join(root, out) });
    // To bring the committed files up to date, copy the ones written under `root`.
    expect(filesOf(ROOT, dirname(out)), root).toEqual(filesOf(root, dirname(out)));
    for (const file of filesOf(root, dirname(out))) expect(readFileSync(join(ROOT, file), 'utf8'), `${join(root, file)} -> ${file}`).toBe(readFileSync(join(root, file), 'utf8'));
  }
  rmSync(root, { recursive: true });
}, 60_000);
