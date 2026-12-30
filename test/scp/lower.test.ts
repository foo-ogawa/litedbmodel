/**
 * What `lowerBehaviors` writes for the methods of `./emit-models`, per dialect: the SQL, what each `?` binds, the types.
 *
 * The SQL comes from the builders `DBModel` runs; that it runs, and gives the rows, is `test/integration/EmitterEndToEnd`.
 */

import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DBModel, generateBehaviors, lowerBehaviors, type LowerSpec } from '../../src';
import { EmitContext } from '../../src/scp/emit/emitter';
import { compiler } from '../../src/scp/emit/lower';
import { NAMED_DB } from './emit-models';

const LEAF = '../../src/scp/leaf-transport.js';
type Dialect = LowerSpec['dialect'];
const file = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

const cache = new Map<string, Promise<string>>();
async function lower(dialect: Dialect, behavior = 'Blog', source = './emit-models.ts', limits: Pick<LowerSpec, 'findHardLimit' | 'hasManyHardLimit'> = {}): Promise<string> {
  return (await lowerBehaviors({ source: file(source), behavior, dialect, leafImport: LEAF, ...limits })).source;
}
/** The module of one class, lowered once. */
function module(dialect: Dialect, behavior = 'Blog'): Promise<string> {
  const key = `${dialect}:${behavior}`;
  let made = cache.get(key);
  if (made === undefined) cache.set(key, (made = lower(dialect, behavior)));
  return made;
}

/** The lines of one method. */
function bodyOf(source: string, method: string): string[] {
  const start = source.indexOf(`@behavior static ${method}(`);
  expect(start, `method '${method}' is not in the module`).toBeGreaterThan(-1);
  const lines = source.slice(start, source.indexOf('\n  }', start)).split('\n');
  return lines.slice(1).map((l) => l.trim());
}

/** `method(params): result` as the module declares it. */
function signatureOf(source: string, method: string): string {
  return new RegExp(`@behavior static (${method}\\([^)]*\\): [^{]*) \\{`).exec(source)![1];
}

afterEach(() => DBModel.setLimitConfig({ findHardLimit: null, hasManyHardLimit: null }));

// @verifies BC-1-01, GEN-7
// @verifies(ts) GEN-7
// @verifies(go) GEN-7
// @verifies(python) GEN-7
// @verifies(php) GEN-7
// @verifies(rust) GEN-7
describe('lowerBehaviors — the module', () => {
  it('imports the authoring marks of behavior-contracts and the one leaf catalog', async () => {
    const source = await module('sqlite');
    expect(source).toContain(`import { Db, type _Pair } from "${LEAF}";`);
    expect(source).toMatch(/^import \{ behavior, type .*\} from 'behavior-contracts';$/m);
    expect(source).toContain('export class Blog {');
    expect(source).not.toMatch(/@leaf\s+static/);
  });

  it('has the methods the class declares', async () => {
    const source = await module('sqlite');
    const names = [...source.matchAll(/@behavior static (\w+)\(/g)].map((m) => m[1]);
    expect(names).toEqual([
      'usersWithPosts', 'usersByIds', 'feed', 'authorsWithAnyPost', 'usersWhoWrote', 'postsOfAuthorView', 'pagedPosts', 'lockedPosts', 'tenantPostsByKeys',
      'tenantUsersWithPosts', 'createUser', 'renameUser', 'removeUser', 'createComments', 'retitlePosts', 'removeComments',
    ]);
  });

  it('names a row after its model, and one row type serves every method that reads it', async () => {
    const source = await module('sqlite');
    expect(source).toMatch(/interface User \{\n {2}id: Int;\n {2}name: string \| null;\n\}/);
    expect(signatureOf(source, 'usersByIds')).toBe('usersByIds(ids: Int[]): User[]');
    expect(signatureOf(source, 'authorsWithAnyPost')).toBe('authorsWithAnyPost(): User[]');
  });
});

// @verifies SQL-2, COND-5, QM-1, COND-3
describe('lowerBehaviors — reads', () => {
  it('a list is ONE value, in the membership form of the dialect', async () => {
    const line = async (d: Dialect): Promise<string> => bodyOf(await module(d), 'usersByIds')[0];
    expect(await line('postgres')).toContain('SELECT * FROM e2e_users WHERE id = ANY(?) ORDER BY id ASC", [ids]');
    expect(await line('sqlite')).toContain('SELECT * FROM e2e_users WHERE id IN (SELECT +value FROM json_each(?)) ORDER BY id ASC", [ids]');
    expect(await line('mysql')).toContain('"/*v*/SELECT * FROM e2e_users WHERE id IN (/*[*/?/*]*/) ORDER BY id ASC", [ids]');
  });

  it('EXISTS names the column of the outer row; a subquery binds its own value', async () => {
    const source = await module('sqlite');
    expect(bodyOf(source, 'authorsWithAnyPost')[0]).toContain('WHERE EXISTS (SELECT 1 FROM e2e_posts WHERE e2e_posts.author_id = e2e_users.id)');
    expect(bodyOf(source, 'usersWhoWrote')[0]).toContain('WHERE e2e_users.id IN (SELECT e2e_posts.author_id FROM e2e_posts WHERE e2e_posts.title = ?) ORDER BY id ASC", [title]');
  });

  it('the query of a query-based model comes first, and so does its value', async () => {
    expect(bodyOf(await module('sqlite'), 'postsOfAuthorView')[0]).toContain(
      'WITH derived AS (SELECT id, title FROM e2e_posts WHERE author_id = ?) SELECT * FROM derived ORDER BY id ASC", [author]',
    );
  });

  it('a page position that is an argument is bound', async () => {
    for (const dialect of ['postgres', 'sqlite', 'mysql'] as const) {
      const source = await module(dialect);
      expect(bodyOf(source, 'pagedPosts')[0]).toContain('"SELECT id, title FROM e2e_posts ORDER BY id ASC LIMIT ? OFFSET ?", [Db.pageCount("LIMIT", limit), Db.pageCount("OFFSET", offset)]');
      expect(signatureOf(source, 'pagedPosts')).toBe('pagedPosts(limit: Int, offset: Int): PagedPostsPost[]');
    }
  });

  it('a page position that may be left out: its clause is written only when it is given', async () => {
    const start = 'SELECT id, name FROM repo_users ORDER BY id ASC';
    for (const dialect of ['postgres', 'sqlite', 'mysql'] as const) {
      const source = await lower(dialect, 'PageRepo', './lower-repo.ts');
      const texts = (method: string): string[] => [...bodyOf(source, method).join('\n').matchAll(/Db\.query<\w+>\("([^"]*)", \[([^\]]*)\]/g)].map((m) => `${m[1]} <- ${m[2]}`);
      expect(texts('page')).toEqual([`${start} <- `, `${start} OFFSET ? <- Db.pageCount("OFFSET", offset)`, `${start} LIMIT ? <- Db.pageCount("LIMIT", limit)`, `${start} LIMIT ? OFFSET ? <- Db.pageCount("LIMIT", limit), Db.pageCount("OFFSET", offset)`]);
      expect(texts('sized')).toEqual([`${start} LIMIT ? <- Db.pageCount("LIMIT", limit)`, `${start} LIMIT ? OFFSET ? <- Db.pageCount("LIMIT", limit), Db.pageCount("OFFSET", offset)`]);
      expect(signatureOf(source, 'page')).toContain('page(limit: Int | null, offset: Int | null)');
      expect(texts('withPosts').filter((t) => t.includes('repo_posts'))).toHaveLength(1);
    }
  });

  it('a page size that is left out: the cap of the model holds, and only then', async () => {
    const source = bodyOf(await lower('postgres', 'PageRepo', './lower-repo.ts'), 'events').join('\n');
    expect(source).toContain('ORDER BY id ASC LIMIT 1001"');
    expect(source).toContain('ORDER BY id ASC LIMIT ?"');
    expect(source.match(/guard: \{ limit: 1000, model: "EventModel"/g)).toHaveLength(1);
  });

  it('one parent at most: its integer key is a value, and is a list for more than one', async () => {
    const equal = { postgres: 'repo_posts.author_id = ?::bigint', mysql: 'WHERE author_id = ?', sqlite: 'WHERE author_id = ?' };
    const listed = { postgres: 'repo_comments.post_id = ANY(?::bigint[])', mysql: 'post_id IN (/*[*/?/*]*/)', sqlite: 'IN (SELECT +value FROM json_each(?))' };
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const source = await lower(dialect, 'OneRepo', './lower-repo.ts');
      const body = (method: string): string => bodyOf(source, method).join('\n');
      expect(body('first')).toContain(equal[dialect]);
      expect(body('first')).toMatch(/const posts: Post\[\] = userRow === null \? \[\] : Db\.query<Post>\(.*, \[userRow\.id\]/);
      // The author is found by its primary key, so there is one of them, too. A post may have none.
      expect(body('byId')).toContain('const authorKey: Int | null = postsRow === null ? null : postsRow.author_id;');
      expect(body('byId')).toMatch(/const author: .*= authorKey === null \? \[\] : Db\.query<.*, \[authorKey\]/);
      expect(body('byId')).toMatch(/const posts2: Post\[\] = authorRow === null \? \[\] : Db\.query<Post>\(.*, \[authorRow\.id\]/);
      for (const method of ['byTwoIds', 'byIds']) expect(body(method)).toContain(listed[dialect]);
      for (const method of ['byTwoIds', 'byIds', 'two', 'limited']) expect(body(method), method).toContain('Db.distinct<');
    }
  });

  // GEN-17: one row is not put in a list, and no list is made of its key
  it.each(['typescript', 'go', 'rust', 'python', 'php'] as const)('%s: one parent is held as a row, and given its children as one', async (language) => {
    const { source } = await lowerBehaviors({ source: file('./lower-repo.ts'), behavior: 'OneRepo', dialect: 'postgres', leafImport: LEAF, language });
    for (const method of ['first', 'byId']) expect(bodyOf(source, method).join('\n'), method).not.toMatch(/Db\.(distinct|attach|loadedMany|loadedManyKeyed)</);
    const made = {
      typescript: 'Db.attachOne<UserWithPosts, Post[]>(userRow, posts, "hasMany:posts")',
      rust: 'Db.loadedOne<User, Post>(userRow, "posts", posts)',
      go: 'Db.loadedOneKeyed<User, Post, Int>(userRow, "posts", posts, ',
      python: 'Db.loadedOneKeyed<User, Post, Int>(userRow, "posts", posts, ',
      php: 'Db.loadedOneKeyed<User, Post, Int>(userRow, "posts", posts, ',
    }[language];
    expect(bodyOf(source, 'first').join('\n')).toContain(`userRow === null ? null : ${made}`);
  });

  it('a row lock is the end of the statement', async () => {
    expect(bodyOf(await module('postgres'), 'lockedPosts')[0]).toContain('"SELECT id, title FROM e2e_posts WHERE author_id = ? ORDER BY id ASC FOR SHARE", [authorId]');
  });

  it('a composite key is one list per column, and one list of tuples on SQLite', async () => {
    const pg = bodyOf(await module('postgres'), 'tenantPostsByKeys');
    expect(pg.slice(0, 2)).toEqual(['const keys2: Int[] = keys.map((k) => k.tenant_id);', 'const keys3: Int[] = keys.map((k) => k.user_id);']);
    expect(pg[2]).toContain('(e2e_tenant_posts.tenant_id, e2e_tenant_posts.user_id) IN (SELECT * FROM UNNEST(?::bigint[], ?::bigint[]))');
    expect(pg[2]).toContain('[keys2, keys3]');
    const lite = bodyOf(await module('sqlite'), 'tenantPostsByKeys');
    expect(lite[0]).toBe('const keys2: _Pair<Int, Int>[] = keys.map((k) => ({ a: k.tenant_id, b: k.user_id }));');
    expect(lite[1]).toContain('[Db.tuples<Int, Int>(keys2)]');
    expect(lite[1]).toContain("(e2e_tenant_posts.tenant_id, e2e_tenant_posts.user_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))");
    const mysql = bodyOf(await module('mysql'), 'tenantPostsByKeys');
    expect(mysql.slice(0, 2)).toEqual(pg.slice(0, 2));
    expect(mysql[2]).toContain("(e2e_tenant_posts.tenant_id, e2e_tenant_posts.user_id) IN (/*[*/(?, ?)/*]*/)");
    expect(mysql[2]).toContain('[keys2, keys3]');
  });
});

// @verifies GEN-15
describe('lowerBehaviors — conditions left out per call (SKIP)', () => {
  it('the condition that always stays is in the statement; the others are parts of it', async () => {
    const line = bodyOf(await module('sqlite'), 'feed')[0];
    expect(line).toContain('"SELECT * FROM e2e_posts WHERE author_id = ?", [authorId]');
    expect(line).toContain(
      'parts: [{ lead: " AND ", join: " AND ", items: [{ skipped: title === null, sql: "title LIKE ?", params: [title] }, { skipped: minId === null, sql: "id >= ?", params: [minId] }], tail: " ORDER BY id ASC", tailParams: [], needed: false }]',
    );
    expect(signatureOf(await module('sqlite'), 'feed')).toBe('feed(authorId: Int, title: string | null, minId: Int | null): Post[]');
  });

  it('a statement with nothing to leave out has no options at all', async () => {
    expect(bodyOf(await module('sqlite'), 'usersByIds')[0]).not.toContain('parts:');
    expect(bodyOf(await module('sqlite'), 'usersByIds')[0]).not.toContain('db:');
  });
});

/** A method of the conformance corpus, whose models have a column for each value helper and a query of every kind of template value. */
async function ofCorpus(dialect: Dialect, method: string): Promise<string> {
  return bodyOf(await lower(dialect, 'Conformance', '../../conformance/declarations.ts'), method).join('\n');
}

// @verifies(ts) COND-2-01
// @verifies(go) COND-2-01
// @verifies(python) COND-2-01
// @verifies(php) COND-2-01
// @verifies(rust) COND-2-01
describe('lowerBehaviors — the sql template', () => {
  // docs/sql-tagged-template.md@a93f47ca lines 177-185: a column is its name, a model its table, a list one `?` for each element, a
  // value `?`; line 15: a value beside the template is that of its `?`
  it('columns, a model, a list and values', async () => {
    const body = await ofCorpus('sqlite', 'postsTagged');
    expect(body).toContain('WHERE id IN (SELECT post_id FROM conf_tags WHERE label IN (?, ?) AND id >= ?) AND title <> ? ');
    expect(body).toContain('["world", label, minTag, title]');
  });

  // The same lines: `sql.ref()` is `table.column`, `sql.raw()` its text, a template in another is expanded in place with its
  // parameters, null is NULL
  it('sql.ref, sql.raw, null and a template in another', async () => {
    const body = await ofCorpus('sqlite', 'newestTaggedOf');
    expect(body).toContain(
      'SELECT conf_posts.id AS id, conf_users.name AS author, NULL AS note FROM conf_posts JOIN conf_users ON conf_users.id = conf_posts.author_id ' +
        'WHERE conf_posts.id IN (SELECT post_id FROM conf_tags WHERE label IN (?, ?) OR label = ?) ORDER BY conf_posts.id DESC LIMIT 1',
    );
    expect(body).toContain('["greeting", "first", "world", author]');
  });
});

// @verifies(ts) COND-8-01
// @verifies(go) COND-8-01
// @verifies(python) COND-8-01
// @verifies(php) COND-8-01
// @verifies(rust) COND-8-01
describe('lowerBehaviors — the value helpers', () => {
  // docs/api-guide.md@a93f47ca lines 279 (dbNull), 280 (dbNotNull) and 284 (dbIn); COND-8: the boolean literals, and the list is bound
  it('dbTrue, dbFalse, dbNull, dbNotNull and dbIn in a condition', async () => {
    for (const dialect of ['postgres', 'sqlite', 'mysql'] as const) {
      const body = await ofCorpus(dialect, 'partsByHelpers');
      expect(body).toContain('WHERE active = TRUE AND archived = FALSE AND gone IS NULL AND seen IS NOT NULL AND kind ');
      expect(body).toContain('[kinds]');
    }
  });

  // docs/api-guide.md@a93f47ca line 290 (dbNow); COND-8: `dbNull` writes NULL. Only the keys are bound
  it('dbNow and dbNull in a write', async () => {
    for (const [dialect, now] of [['postgres', 'NOW()'], ['mysql', 'NOW()'], ['sqlite', 'CURRENT_TIMESTAMP']] as const) {
      const body = await ofCorpus(dialect, 'stampNow');
      const insert = body.split('\n').find((line) => line.includes('INSERT INTO conf_stamps'))!;
      expect(insert.match(/VALUES \(([^"]*)\)"/)![1].split(', ').sort()).toEqual(['?', now].sort());
      expect(insert).toContain('", [id]');
      expect(body).toContain('UPDATE conf_stamps SET at = NULL WHERE id = ?", [clearedId]');
    }
  });
});

// @verifies REL-1, REL-5, GEN-17
describe('lowerBehaviors — relations', () => {
  it('one statement per level, sent only when there are keys', async () => {
    const body = bodyOf(await module('sqlite'), 'usersWithPosts');
    expect(body.map((l) => l.replace(/ =.*/, ''))).toEqual([
      'const users: UserWithPostsWithComments[]', 'const postsParentKeys: (Int | null)[]', 'const postsKeys: Int[]', 'const posts: PostWithComments[]',
      'const commentsParentKeys: (Int | null)[]', 'const commentsKeys: Int[]', 'const comments: Comment[]', 'const postsWithComments: PostWithComments[]',
      'const usersWithPosts: UserWithPostsWithComments[]', 'return usersWithPosts;',
    ]);
    expect(body[3]).toContain('postsKeys.length === 0 ? [] : Db.query<PostWithComments>(');
    expect(body[3]).toContain('WHERE author_id IN (SELECT +value FROM json_each(?)) ORDER BY id ASC", [postsKeys]');
    expect(body[7]).toContain('Db.attach<PostWithComments, Comment, Int>(posts, commentsParentKeys, comments, comments.map((r) => r.post_id), "hasMany:comments", false)');
    expect(body[8]).toContain('Db.attach<UserWithPostsWithComments, PostWithComments, Int>(users, postsParentKeys, postsWithComments, postsWithComments.map((r) => r.author_id), "hasMany:posts", false)');
  });

  // GEN-7, REL-8: a row is its model, whatever a method has read for it
  it.each(['go', 'python', 'php'] as const)('%s: a row has its own columns alone, and its relations beside it', async (language) => {
    const { source } = await lowerBehaviors({ source: fileURLToPath(new URL('./emit-models.ts', import.meta.url)), behavior: 'Blog', dialect: 'sqlite', language });
    const body = bodyOf(source, 'usersWithPosts').join('\n');
    expect(body).toMatch(/Db\.queryRows<User>\(/);
    expect(body).toMatch(/Db\.loadedManyKeyed<User, Post, Int>\(users, "posts", .*, postsKeys\)/);
    expect(source).not.toMatch(/Db\.attach|interface \w+With/);
  });

  it('rust: a row with relations is made of its columns and what it shares with the others', async () => {
    const { source } = await lowerBehaviors({ source: fileURLToPath(new URL('./emit-models.ts', import.meta.url)), behavior: 'Blog', dialect: 'sqlite', language: 'rust' });
    const body = bodyOf(source, 'usersWithPosts').join('\n');
    expect(body).toMatch(/: User\[\] = Db\.joined<User>\(Db\.query<data\.User>\(.*\)\.map\(\(r\) => \(\{ id: r\.id, .*_row: none \}\)\), "id"\);/);
    expect(body).toMatch(/Db\.loadedMany<User, Post, Int>\(users, "posts", /);
  });

  // REL-8, GEN-19: what it read of a relation of one row, a method uses the columns of
  it.each(['go', 'rust', 'python', 'php'] as const)('%s: a relation of the one row of a relation is said to have no form in a method', async (language) => {
    const lowered = lowerBehaviors({ source: file('./lower-failures.ts'), behavior: 'OfRelated', dialect: 'sqlite', language });
    await expect(lowered).rejects.toThrow(/OfRelated\.byAuthor: .* is a relation of a relation here, which has no form in the generated code; read those rows in a statement of their own/);
  });

  // GEN-7: a row is called after its model, without the `Model` at the end
  it.each(['typescript', 'go', 'rust', 'python', 'php'] as const)('%s: the rows of two models are not of one name', async (language) => {
    const lowered = lowerBehaviors({ source: file('./lower-failures.ts'), behavior: 'OneName', dialect: 'sqlite', language });
    await expect(lowered).rejects.toThrow("OneName.twins: the rows of 'TwinModel' (twins) and of 'Twin' (old_twins) are both 'Twin' in the generated code: rename one of the models");
    await expect(lowered).rejects.toThrow("OneName.couples: the rows of 'CoupleModel' (pairs) and of 'Couple' (old_pairs) are both 'Couple' in the generated code: rename one of the models");
    const ofOneName = lowerBehaviors({ source: file('./same-name/both.ts'), behavior: 'OneClassName', dialect: 'sqlite', language });
    await expect(ofOneName).rejects.toThrow("OneClassName.drawers: the rows of 'DrawerModel' (drawers) and of 'DrawerModel' (old_drawers) are both 'Drawer' in the generated code: rename one of the models");
  });

  it('objects of two shapes of one method fail, and say what to write', async () => {
    await expect(lower('sqlite', 'TwoShapes', './lower-failures.ts')).rejects.toThrow("'nested' makes objects of two shapes, one inside the other or in another list, which are both 'NestedResult' in the generated code: return the rows themselves, or write a method for each");
  });

  it.each(['typescript', 'go', 'rust', 'python', 'php'] as const)('%s: one model is read, written and related to in any number of places', async (language) => {
    const { source } = await lowerBehaviors({ source: file('./lower-failures.ts'), behavior: 'OneModel', dialect: 'sqlite', language });
    expect(source.match(/"SELECT \* FROM e2e_users\b/g)!.length).toBeGreaterThanOrEqual(3);
  });

  it('a create of nothing but defaults names one column, and fails for SQLite, which has no word for it', async () => {
    for (const dialect of ['postgres', 'mysql'] as const) expect(await lower(dialect, 'AllDefault', './lower-failures.ts')).toContain('INSERT INTO marks (id) VALUES (DEFAULT)');
    await expect(lower('sqlite', 'AllDefault', './lower-failures.ts')).rejects.toThrow("AllDefault.one: every value is dbImmediate('DEFAULT'), for which SQLite has no word: give one column a value");
  });

  // REL-1, GEN-12-5: a passthrough() column says no type, so the type of its property tells bytes from a text
  it.each(['typescript', 'go', 'rust', 'python', 'php'] as const)('%s: a relation keyed by passthrough() columns is of bytes or not by the types of the properties', async (language) => {
    const lowered = (behavior: string) => lowerBehaviors({ source: file('./lower-failures.ts'), behavior, dialect: 'mysql', language });
    await expect(lowered('KeyedByUnknown')).rejects.toThrow("relation 'sameAny' of MarkModel is keyed by 'any' of MarkModel, a passthrough() column whose type is not known: declare bytes as Uint8Array, and any other value by its type");
    await expect(lowered('KeyedByBytesAndText')).rejects.toThrow("relation 'named' of MarkModel: its keys are of different types, 'seal' and 'name', of which one holds bytes; declare the two columns with one type");
    const { source } = await lowered('KeyedByPassthroughText');
    expect(source).toContain('kind IN (/*[*/?/*]*/)');
    expect(source).not.toContain('hexText');
  });

  // REL-8, FR-001-02: the read of a relation takes the keys of all the rows, and is the one a method runs
  it.each(['go', 'rust', 'python', 'php'] as const)('%s: each relation of a row the application gets has a read of its own', async (language) => {
    const { source } = await lowerBehaviors({ source: fileURLToPath(new URL('./emit-models.ts', import.meta.url)), behavior: 'Blog', dialect: 'sqlite', language });
    const sql = /"(SELECT \* FROM e2e_posts WHERE [^"]*)"/;
    const read = bodyOf(source, '_userPosts').join('\n');
    expect(read).toContain(', [keys], ');
    const inMethod = sql.exec(bodyOf(source, 'usersWithPosts').join('\n'))![1];
    expect(sql.exec(read)![1]).toBe(inMethod);
  });

  it('typescript: the children are put in the rows', async () => {
    const { source } = await lowerBehaviors({ source: fileURLToPath(new URL('./emit-models.ts', import.meta.url)), behavior: 'Blog', dialect: 'sqlite', language: 'typescript' });
    expect(source).toContain('Db.attach<');
    expect(source).not.toMatch(/Db\.(queryRows|loadedMany)/);
  });

  it('the nested rows have their columns at every level', async () => {
    const source = await module('sqlite');
    expect(source).toMatch(/interface UserWithPostsWithComments \{\n {2}id: Int;\n {2}name: string \| null;\n {2}posts: PostWithComments\[\];\n\}/);
    expect(source).toMatch(/interface PostWithComments \{\n {2}id: Int;\n {2}author_id: Int \| null;\n {2}title: string \| null;\n {2}comments: Comment\[\];\n\}/);
    expect(source).toMatch(/interface Comment \{\n {2}id: Int;\n {2}post_id: Int \| null;\n {2}body: string \| null;\n\}/);
  });

  it('a composite key binds one list of tuples, and on PostgreSQL the array of each column', async () => {
    const lite = bodyOf(await module('sqlite'), 'tenantUsersWithPosts');
    expect(lite[1]).toBe('const postsParentKeys: (_Pair<Int, Int> | null)[] = users.map((r) => ({ a: r.tenant_id, b: r.user_id }));');
    expect(lite[2]).toContain('Db.distinct<_Pair<Int, Int>>(postsParentKeys)');
    expect(lite[3]).toContain("(tenant_id, user_id) IN (SELECT json_extract(value, '$[0]')");
    const pg = bodyOf(await module('postgres'), 'tenantUsersWithPosts');
    expect(pg[3]).toContain('[Db.firsts<Int, Int>(postsKeys), Db.seconds<Int, Int>(postsKeys)]');
    expect(pg[3]).toContain('unnest(?::bigint[], ?::bigint[])');
  });

  it('a key of three columns binds, on PostgreSQL, the array of each', async () => {
    const source = await lower('postgres', 'SeatRepo', './lower-repo.ts');
    const all = bodyOf(source, 'all').join('\n');
    expect(all).toContain('[Db.firsts<Int, _Pair<Int, Int>>(notesKeys), Db.firsts<Int, Int>(Db.seconds<Int, _Pair<Int, Int>>(notesKeys)), Db.seconds<Int, Int>(Db.seconds<Int, _Pair<Int, Int>>(notesKeys))]');
    expect(all).toContain('unnest(?::bigint[], ?::bigint[], ?::bigint[]) AS _unnest_repo_seat_notes(');
    expect(bodyOf(source, 'one').join('\n')).toMatch(/\[\[(\w+)\.a\], \[\1\.b\.a\], \[\1\.b\.b\]\]/);
  });

  it('a condition of a relation is a value of its own, whatever it is', async () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const body = bodyOf(await lower(dialect, 'SeatRepo', './lower-repo.ts'), 'nulls').join('\n');
      expect(body.split('"[null]"'), dialect).toHaveLength(3);
    }
  });

  // @verifies(go) GEN-14-03
  // @verifies(rust) GEN-14-03
  // @verifies(python) GEN-14-03
  // @verifies(php) GEN-14-03
  it.each(['go', 'rust', 'python', 'php'] as const)('%s: a select without a key a relation needs fails the generation', async (language) => {
    const lowered = (behavior: string) => lowerBehaviors({ source: file('./lower-failures.ts'), behavior, dialect: 'postgres', language });
    await expect(lowered('Unkeyed')).rejects.toThrow(/Unkeyed\.one: relation 'posts' is keyed by "id", which the read does not select/);
    await expect(lowered('ChildKeyUnread')).rejects.toThrow(/ChildKeyUnread\.one: relation 'titles' is keyed by "author_id", which the select of TitleOnlyModel does not read/);
  });

  // @verifies(go) GEN-14-05
  // @verifies(rust) GEN-14-05
  // @verifies(python) GEN-14-05
  // @verifies(php) GEN-14-05
  it.each(['go', 'rust', 'python', 'php'] as const)('%s: an expression that is no declared column fails the generation, and says what to write', async (language) => {
    const lowered = (behavior: string) => lowerBehaviors({ source: file('./lower-failures.ts'), behavior, dialect: 'postgres', language });
    await expect(lowered('UndeclaredExpression')).rejects.toThrow(/UndeclaredExpression\.one: 'uname' is not a column of UserModel, so it has no type: declare it with @column/);
    await expect(lowered('UnnamedExpression')).rejects.toThrow(/UnnamedExpression\.one: 'UPPER\(name\)' has no name of its own, which differs between the databases: name it with AS/);
  });

  // @verifies GEN-14-03
  it('a relation whose key the read does not select cannot be loaded', async () => {
    await expect(lower('postgres', 'Unkeyed', './lower-failures.ts')).rejects.toThrow(
      /lower-failures\.ts:11:\d+ Unkeyed\.one: relation 'posts' is keyed by "id", which the read does not select\n.*Unkeyed\.composite: relation 'posts' is keyed by "user_id", which the read does not select/,
    );
    await expect(lower('postgres', 'ChildKeyUnread', './lower-failures.ts')).rejects.toThrow(/relation 'titles' is keyed by "author_id", which the select of TitleOnlyModel does not read/);
  });
});

// @verifies GEN-5-01, CRUD-4-1, SQL-2, CRUD-7
describe('lowerBehaviors — writes', () => {
  it('INSERT, UPDATE and DELETE bind their values in the order of the statement', async () => {
    const source = await module('sqlite');
    expect(bodyOf(source, 'createUser')[0]).toContain('"INSERT INTO e2e_users (name) VALUES (?) RETURNING id", [name]');
    expect(bodyOf(source, 'renameUser')[0]).toContain('"UPDATE e2e_users SET name = ? WHERE id = ?", [name, id]');
    expect(bodyOf(source, 'removeUser')[0]).toContain('"DELETE FROM e2e_users WHERE id = ?", [id]');
  });

  it('a write gives null, or with returning the primary keys', async () => {
    const source = await module('sqlite');
    expect(signatureOf(source, 'renameUser')).toBe('renameUser(name: string, id: Int): null');
    expect(signatureOf(source, 'createUser')).toBe('createUser(name: string): UserPkeyResult');
    expect(source).toMatch(/interface UserPkeyResult \{\n {2}key: string\[\];\n {2}values: Int\[\]\[\];\n\}/);
  });

  it('MySQL has no RETURNING: what gives the key of the row is beside the statement', async () => {
    expect(bodyOf(await module('mysql'), 'createUser')[0]).toContain('"INSERT INTO e2e_users (name) VALUES (?)", [name], { idColumn: "id", before: null, after: null, anchorSql: "", counted: false, skipsDuplicate: false, duplicates: null }, "User.create:id,name"');
    expect(bodyOf(await module('postgres'), 'createUser')[0]).toContain('RETURNING id", [name], null, "User.create:id,name"');
  });

  it('a batch is one list of records on MySQL and SQLite, one list per column on PostgreSQL', async () => {
    const lite = await module('sqlite');
    expect(bodyOf(lite, 'createComments')[1]).toContain("INSERT INTO e2e_comments (body, post_id) SELECT json_extract(value, '$.body'), json_extract(value, '$.post_id') FROM json_each(?)\", [rows]");
    expect(signatureOf(lite, 'createComments')).toBe('createComments(rows: CreateCommentsRows[]): null');
    const pg = bodyOf(await module('postgres'), 'createComments');
    expect(pg.slice(0, 2)).toEqual(['const rows_post_id: (Int | null)[] = rows.map((r) => r.post_id);', 'const rows_body: (string | null)[] = rows.map((r) => r.body);']);
    expect(pg[3]).toContain(`UNNEST(COALESCE(?, (ARRAY[(NULL::${JSON.stringify('"e2e_comments"').slice(1, -1)}).body])[1:0]), ?::bigint[])`);
    expect(pg[3]).toContain('[rows_body, rows_post_id]');
  });

  it('no record, no statement', async () => {
    expect(bodyOf(await module('sqlite'), 'createComments')[1]).toContain('= rows.length === 0 ? 0 : Db.writeSQL(');
    expect(bodyOf(await module('postgres'), 'tenantPostsByKeys')[2]).toContain('keys.length === 0 ? [] : Db.query<TenantPost>(');
  });

  it('a delete by a list is the membership predicate of a read', async () => {
    expect(bodyOf(await module('postgres'), 'removeComments')[0]).toContain('"DELETE FROM e2e_comments WHERE id = ANY(?)", [ids]');
    expect(bodyOf(await module('sqlite'), 'removeComments')[0]).toContain('"DELETE FROM e2e_comments WHERE id IN (SELECT +value FROM json_each(?))", [ids]');
  });
});

// @verifies GEN-10-01
describe('lowerBehaviors — the limits of a read', () => {
  it('findHardLimit: one row more is read, and going over it fails', async () => {
    DBModel.setLimitConfig({ findHardLimit: 2 });
    const source = await lower('sqlite');
    expect(bodyOf(source, 'usersByIds')[0]).toContain('ORDER BY id ASC LIMIT 3"');
    expect(bodyOf(source, 'usersByIds')[0]).toContain('guard: { limit: 2, model: "UserModel", relation: "" }');
    // A limit the call names is not capped.
    expect(bodyOf(source, 'pagedPosts')[0]).toContain('ORDER BY id ASC LIMIT ? OFFSET ?"');
    expect(bodyOf(source, 'pagedPosts')[0]).not.toContain('guard:');
  });

  it('hasManyHardLimit: the same, on the statement of the relation', async () => {
    DBModel.setLimitConfig({ hasManyHardLimit: 7 });
    const body = bodyOf(await lower('sqlite'), 'usersWithPosts');
    expect(body[3]).toContain('ORDER BY id ASC LIMIT 8"');
    expect(body[3]).toContain('guard: { limit: 7, model: "UserModel", relation: "posts" }');
    expect(body[0]).not.toContain('guard:');
  });

  it('the limits of the application can be given to the generator, and are not left behind', async () => {
    const body = bodyOf(await lower('sqlite', 'Blog', './emit-models.ts', { findHardLimit: 2, hasManyHardLimit: 7 }), 'usersWithPosts');
    expect(body[0]).toContain('ORDER BY id ASC LIMIT 3"');
    expect(body[3]).toContain('ORDER BY id ASC LIMIT 8"');
    expect(DBModel.getLimitConfig()).toEqual({ findHardLimit: null, hasManyHardLimit: null });
  });

  it('no limit, no guard', async () => {
    expect(bodyOf(await module('sqlite'), 'usersByIds')[0]).not.toContain('LIMIT');
  });
});

// @verifies GEN-16
// @verifies(ts) TYPE-1
// @verifies(go) TYPE-1
// @verifies(python) TYPE-1
// @verifies(php) TYPE-1
// @verifies(rust) TYPE-1
describe('lowerBehaviors — the type of a column', () => {
  it('holds null, unless its property is declared without the `?`, or it is the primary key', async () => {
    const row = /interface Row \{([^}]*)\}/.exec(await lower('sqlite', 'Values', './values-repo.ts'))![1];
    expect(row.trim().split(/;\s*/).filter(Boolean)).toEqual([
      'id: Int', 'kind: string', 'n: Int', 'score: Float | null', 'flag: boolean | null', 'at: string | null', 'day: string | null', 'note: string | null', '__rev: Int | null', '_mark: string | null',
    ]);
  });
});

// @verifies GEN-6-01
describe('lowerBehaviors — two databases (#217)', () => {
  it('a relation is read from the database of the model it reads, the rows it belongs to from their own', async () => {
    const body = bodyOf(await module('sqlite', 'NamedDb'), 'postsWithAuthor');
    expect(body[0]).not.toContain('db:');
    expect(body[3]).toContain(`{ db: "${NAMED_DB}", parts: null, guard: null, cast: null }`);
  });

  it('a read and a write name the database of their model, on every dialect', async () => {
    for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
      const source = await module(dialect, 'NamedDb');
      expect(bodyOf(source, 'usersOnB')[0]).toContain(`{ db: "${NAMED_DB}", `);
      expect(bodyOf(source, 'renameUserOnB')[0]).toContain(`{ db: "${NAMED_DB}", `);
    }
  });
});

// @verifies GEN-11-01, GEN-19-01
// @verifies(ts) GEN-11-01
// @verifies(go) GEN-11-01
// @verifies(python) GEN-11-01
// @verifies(php) GEN-11-01
// @verifies(rust) GEN-11-01
// @verifies(ts) GEN-19-01, GEN-19-1
// @verifies(go) GEN-19-01, GEN-19-1
// @verifies(python) GEN-19-01, GEN-19-1
// @verifies(php) GEN-19-01, GEN-19-1
// @verifies(rust) GEN-19-01, GEN-19-1
describe('lowerBehaviors — what cannot be generated', () => {
  it('says every place at once, with what to write', async () => {
    const message = await lower('postgres', 'Refused', './lower-failures.ts').then(() => '', (e: Error) => e.message);
    const why = (method: string): string => new RegExp(`Refused\\.${method}: (.*)`).exec(message)?.[1] ?? '';
    expect(message).toMatch(/^lowerBehaviors: \d+ place\(s\) cannot be generated/);
    for (const method of ['createsOfQuery', 'updatesOfQuery', 'deletesOfQuery']) expect(why(method), method).toMatch(/is read by its QUERY, and is not written to: write to the model of the table/);
    expect(why('sqlAlone')).toMatch(/a batch write needs a column with a value/);
    for (const method of ['sqlOfRow', 'sqlOfSome']) expect(why(method), method).toMatch(/'name' is SQL that is not the same for every record of the batch; pass its value, or write the statement with execute\(\)/);
    expect(why('built')).toMatch(/'where\.add\(User\.name, name\)' has no form in the generated code/);
    expect(why('plainNumber')).toMatch(/'id' is a number, which does not say whether it is an integer; declare it bigint/);
    expect(why('negative')).toMatch(/'limit' must be a non-negative integer/);
    expect(why('fraction')).toMatch(/is no value of a column declared @column\.bigint\(\)/);
    expect(why('nullOrUndefined')).toMatch(/'name' may be null \(write NULL\) and undefined \(do not write it\)/);
    expect(why('everyRow')).toMatch(/DELETE requires a condition that is never left out/);
    expect(why('skipsInOr')).toMatch(/an or\(\) has at most 4 conditions to leave out; write a method for each/);
    expect(why('deleteOr')).toMatch(/DELETE requires a condition that is never left out/);
    expect(why('skipWholeSubquery')).toMatch(/a subquery with SKIP inside is not left out as a whole too/);
    expect(why('skipInNestedSubquery')).toMatch(/SKIP inside a subquery of a subquery has no form/);
    expect(why('nullOrNoRow')).toMatch(/'name' may be null \(IS NULL\) and undefined \(no row\)/);
    expect(why('rowOrNoRow')).toMatch(/may be null \(IS NULL\) and undefined \(no row\)/);
    expect(why('loadedLate')).toMatch(/load the relations before the write/);
    expect(why('loadedElsewhere')).toMatch(/load the relations in the function \(of transaction\(\) or withWriter\(\)\) that reads the rows/);
    expect(why('connection')).toMatch(/open the transaction where the method is called/);
    for (const method of ['skipWhereUndefined', 'skipWhereNotNull', 'skipNullAsUndefined', 'skipUndefinedAsNull', 'skipColumnAsUndefined', 'skipMissingRowColumn', 'skipMissingRowAlias', 'nullSameAsUndefined']) expect(why(method), method).toMatch(/tells null from undefined, which the other languages have as one/);
    expect(why('perRow')).toMatch(/one statement per row|has no form in the generated code/);
    expect(why('elsewhere')).toMatch(/an 'if' here is 'if \(!row\) return null;'/);
    expect(why('computed')).toMatch(/'name\.toUpperCase\(\)' has no form in the generated code/);
  });

  it('says the other way to write it', async () => {
    const message = await lower('postgres', 'Instead', './lower-failures.ts').then(() => '', (e: Error) => e.message);
    const why = (method: string): string => new RegExp(`Instead\\.${method}: (.*)`).exec(message)?.[1] ?? 'it is generated';
    const said: Record<string, RegExp> = {
      conditions: /write the conditions, or the values, as a list/,
      chosenConditions: /leave a condition out with \[\[User\.name, name \?\? SKIP\]\]/,
      spreadConditions: /leave a condition out with \[\[User\.name, name \?\? SKIP\]\]/,
      chosenOrder: /for another order or query, write a method for each/,
      chosenRead: /write a method for each/,
      chosenQuery: /its SQL is a constant here, one literal and not joined with '\+': pass what changes in the params, or write a method for each query/,
      pickedQuery: /'Counted\.picked\(name, all\)\.find\(\[\]\)' has no form .*; its SQL is a constant here, one literal and not joined with '\+': pass what changes in the params, or write a method for each query/,
      orderAsAsked: /'order' is a constant here: .*; write a method for each/,
      selectJoined: /'select' is a constant here: .* as one literal, not joined with '\+'/,
      reloaded: /read the row again/,
      filtered: /write the test as a condition of the read/,
      pairs: /'keys' is a tuple: declare an object with a name for each value/,
      tuple: /write \[\[User\.tenant_id, User\.id\], \[\[tenantId, id\]\]\]/,
      bytes: /the type 'unknown' of 'body' .*; declare bytes as Uint8Array/,
      driverValue: /write its SQL in a sql template/,
      rawText: /write it in the sql template itself, and write a method for each/,
      conflict: /use onConflict with onConflictIgnore or onConflictUpdate/,
    };
    for (const [method, text] of Object.entries(said)) expect(why(method), method).toMatch(text);
  });

  it('fails for each thing it would leave out: no call, option or default is dropped', async () => {
    const message = await lower('postgres', 'LeftOut', './lower-failures.ts').then(() => '', (e: Error) => e.message);
    const why = (method: string): string => new RegExp(`LeftOut\\.${method}: (.*)`).exec(message)?.[1] ?? 'it is generated';
    for (const method of ['firstOr', 'others', 'othersUnused', 'nested']) expect(why(method), method).toMatch(/take each value out by a plain name/);
    expect(message).toMatch(/LeftOut\.spreadCalls: write the calls out/);
    expect(why('resultUnused')).toMatch(/only rowCount of its result/);
    expect(why('callUnused')).toMatch(/nothing reads/);
    expect(why('loopOverRead')).toMatch(/give the rows a name first/);
    for (const method of ['fromSecond', 'upToTen', 'gaps']) expect(why(method), method).toMatch(/a counting loop here writes a list in chunks/);
    expect(why('chunkUnused')).toMatch(/write the chunk here \('chunk'\)/);
    expect(why('readOnlyAsAsked')).toMatch(/'readOnly' is no option of transaction\(\)/);
    for (const method of ['defaultCreated', 'defaultUpdated', 'defaultInBatch']) expect(why(method), method).toMatch(/'name' is written twice, and the second value is left out in some calls/);
    for (const method of ['otherTable', 'otherTableUpdated']) expect(why(method), method).toMatch(/has no option 'tableName' in the generated code/);
    expect(why('returnsAsAsked')).toMatch(/'returning' is a constant here/);
    expect(why('locksAsAsked')).toMatch(/'forUpdate' is a constant here/);
    expect(why('elementOr')).toMatch(/has no form in the generated code|write the records as/);
  });

  // GEN-19: only what the generation names is left as it is written; any other failure is of the whole call, and writes no file
  // @verifies(ts) GEN-19
  it('fails as a whole, and leaves the files as they are, for a fault that is not of what the method writes', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'lower-fault-')), 'kept.ts');
    writeFileSync(out, 'the file of before');
    const read = vi.spyOn(EmitContext.prototype, 'select').mockImplementationOnce(() => { throw new TypeError('a fault of the generator'); });
    try {
      await expect(generateBehaviors({ source: file('./lower-failures.ts'), behavior: 'KeptWell', dialect: 'postgres', leafImport: LEAF, lang: 'typescript', out })).rejects.toThrow(/KeptWell\.\w+: a fault of the generator/);
    } finally {
      read.mockRestore();
    }
    expect(readdirSync(dirname(out))).toEqual(['kept.ts']);
    expect(readFileSync(out, 'utf8')).toBe('the file of before');
  });

  it('writes a JSON column as the text of the document, without the fields the caller may not give', async () => {
    const source = await lower('postgres', 'CardRepo', './lower-repo.ts');
    // Two methods take the one type, with a type of no name in it.
    expect(source.match(/interface CardDoc\w* \{/g)).toEqual(['interface CardDoc {', 'interface CardDoc_place {']);
    expect(bodyOf(source, 'one')[0]).toContain('[Db.jsonText(doc, "phone,place,place.zip,_absent"), id]');
    expect(bodyOf(source, 'all').join()).toContain('rows.map((r) => (r.doc === null ? null : Db.jsonText(r.doc, "phone,place,place.zip,_absent")))');
    expect(bodyOf(source, 'text')[0]).toContain('[Db.jsonText(title, ""), title, id]');
    // In the other languages a text is the text of a document: a JSON column is read as one.
    const { source: go } = await lowerBehaviors({ source: file('./lower-repo.ts'), behavior: 'CardRepo', dialect: 'postgres', leafImport: LEAF, language: 'go' });
    expect(bodyOf(go, 'text')[0]).toContain('[title, title, id]');
    expect(bodyOf(go, 'one')[0]).toContain('[Db.jsonText(doc, "phone,place,place.zip"), id]');
    expect(bodyOf(go, 'copied_1').join('\n')).not.toContain('jsonText');
    // The column of a row is the text already; one of a text column is not.
    const copied = bodyOf(source, 'copied_1').join('\n');
    expect(copied).toMatch(/\[\w+\.doc, to, \w+\.title\]/);
    expect(copied).toMatch(/\[\(?\w+\.title === null \? null : Db\.jsonText\(\w+\.title, ""\)\)?, to\]/);
  });

  it('names the columns of no type to the leaf, for a language that reads them as text', async () => {
    const read = async (language: LowerSpec['language'], behavior: string): Promise<string> =>
      (await lowerBehaviors({ source: file('./lower-repo.ts'), behavior, dialect: 'mysql', leafImport: LEAF, language })).source;
    const go = await read('go', 'ScanRepo');
    expect(bodyOf(go, 'scans')[0]).toContain('cast: { bool: null, text: null, passthrough: ["scan"] }');
    expect(bodyOf(go, 'titles')[0]).not.toContain('cast:');
    expect(go).toContain('scan: string | null;');
    expect(await read('typescript', 'ScanRepo')).not.toContain('cast:'); // it takes the value of the driver, as find() does
    // The text is made to be read: written back, it would be another value.
    await expect(read('go', 'ScanCopyRepo')).rejects.toThrow(/'\w+\.scan' is a passthrough\(\) column, which the other languages read as a text/);
    expect(bodyOf(await read('typescript', 'ScanCopyRepo'), 'copied_1')[0]).toContain('.scan, to]');
  });

  it('takes a constant of another module by every way to name it', async () => {
    const source = await lower('postgres', 'ConstantsRepo', './lower-repo.ts');
    const given = ['a', 'old', 'b', 'by default', 'new', 'old', 'first', 'a', 'a', 'c', 'l1', 'a', 'l0', 'a', 'own', 'plain', 'deep', 'plain', 'default', 'static'];
    given.forEach((value, i) => expect(bodyOf(source, `c${i}`)[0]).toContain(`WHERE name = ?", ["${value}"]`));
  });

  // @verifies COND-6, FR-025-06
  it('leaves a condition of a subquery out when its value is SKIP', async () => {
    const source = await lower('postgres', 'SkippedInSubquery', './lower-repo.ts');
    expect(bodyOf(source, 'wrote')[0]).toContain('WHERE repo_users.id IN (SELECT repo_posts.author_id FROM repo_posts WHERE repo_posts.author_id = ?)", [1],');
  });

  it('takes conditions and options that are constants, with what is in them', async () => {
    const source = await lower('postgres', 'HeldRepo', './lower-repo.ts');
    expect(bodyOf(source, 'open')[0]).toContain(`WHERE status = ? AND name <> ? ORDER BY id ASC LIMIT 3", ["open", "x"]`);
  });

  it('fails for what can change, or is known only when the program runs, by whatever way it is written', async () => {
    const message = await lower('postgres', 'ChangingRepo', './lower-repo.ts').then(() => '', (e: Error) => e.message);
    for (let i = 0; i < 20; i++) expect(message, `x${i}`).toMatch(new RegExp(`lower-repo\\.ts:\\d+:\\d+ ChangingRepo\\.x${i}: '.*' is not a literal, .*: pass it as an argument, or declare it so that nothing can change it`));
    // It says how the constant is written, by its own name.
    expect(message).toMatch(/x5: .*\(const INDEXED = \[ … \] as const\)/);
    expect(message).toMatch(/x17: .*\(const WRITABLE = \{ … \} as const\)/);
    expect(message).toMatch(/x19: .*\(const MOMENT = '2026-01-02T03:04:05\.678Z', and new Date\(MOMENT\) here\)/);
  });

  it('fails for a constant that would keep the value of the moment it is generated in', async () => {
    const message = await lower('postgres', 'Kept', './lower-failures.ts').then(() => '', (e: Error) => e.message);
    const why = (method: string): string => new RegExp(`Kept\\.${method}: (.*)`).exec(message)?.[1] ?? 'it is generated';
    for (const method of ['byEnv', 'byTime', 'byField', 'byList']) expect(why(method), method).toMatch(/is not a literal, and the generated code would keep the value it has now/);
    const source = await lower('postgres', 'KeptWell', './lower-failures.ts');
    expect(bodyOf(source, 'page')[0]).toMatch(/WHERE name = \? LIMIT .*\["n5"(, 10)?\]/);
  });
});

// @verifies GEN-1
describe('the compiler of TypeScript', () => {
  const missing = (name: string) => Promise.reject(Object.assign(new Error(`Cannot find package '${name}' imported from lower.js`), { code: 'ERR_MODULE_NOT_FOUND' }));
  const has = (modules: Record<string, unknown>) => compiler((name) => (name in modules ? Promise.resolve({ default: modules[name] }) : missing(name)));
  const six = { version: '6.0.2', createProgram: () => undefined };
  const install = 'Install it with "npm install --save-dev typescript@6", or keep TypeScript 7 and add "npm install --save-dev @typescript/typescript6".';

  it('is typescript where it has one, and typescript6 beside version 7', async () => {
    const other = { ...six };
    expect(await has({ typescript: six, '@typescript/typescript6': other })).toBe(six);
    expect(await has({ typescript: { version: '7.1.2' }, '@typescript/typescript6': other })).toBe(other);
    expect(await has({ '@typescript/typescript6': other })).toBe(other);
  });

  it('that is not there fails with what is, and with what to install', async () => {
    await expect(has({ typescript: { version: '7.1.2' } })).rejects.toThrow(`(found: typescript 7.1.2). ${install}`);
    await expect(has({})).rejects.toThrow(`(found: none). ${install}`);
    await expect(compiler(() => Promise.reject(new SyntaxError('broken')))).rejects.toThrow(SyntaxError);
  });
});

// @verifies SQL-2
describe('a list where one value is taken', () => {
  it('fails the generation at each place', async () => {
    await expect(lower('sqlite', 'ListAsOneValue', './lower-failures.ts')).rejects.toThrow(
      /7 place\(s\)[\s\S]*\.between: a list is no value[\s\S]*\.nested: a list is no value[\s\S]*\.nested: a list is no value[\s\S]*\.inElement: a list is no value[\s\S]*\.cast: a list is not one value[\s\S]*\.castOf: a list is not one value: cast its elements[\s\S]*\.castOf: a list is not one value/,
    );
  });

  it('fails a write of PostgreSQL as a read, by the types of the columns', async () => {
    await expect(lower('postgres', 'ListInAWrite', './lower-failures.ts')).rejects.toThrow(
      /2 place\(s\)[\s\S]*\.one: a bigint is no value[\s\S]*\.two: a list is no value/,
    );
  });

  // @verifies COL-4-03, FR-024-05
  it.each(['postgres', 'mysql', 'sqlite'] as const)('fails the generation of a value of another type than its column on %s', async (dialect) => {
    const message = await lower(dialect, 'OtherTypes', './lower-failures.ts').then(() => '', (e: Error) => e.message);
    const why = (method: string): string => new RegExp(`OtherTypes\\.${method}: (.*)`).exec(message)?.[1] ?? '';
    expect(why('equal')).toMatch(/a bigint is no value of a column declared @column\.text\(\).*\(in 'title'\)/);
    expect(why('list')).toMatch(/a bigint is no value of a column declared @column\.text\(\)/);
    expect(why('keyed')).toMatch(/a boolean is no value of a column declared @column\.text\(\)/);
    expect(why('ordered')).toMatch(/a number.* is no value of a column declared @column\.bigint\(\).*\(in 'id'\)/);
    expect(why('create')).toMatch(/a Date is no value of a column declared @column\.text\(\)/);
  });

  it('fails a part of SQL given as a value', async () => {
    await expect(lower('postgres', 'SqlAsAValue', './lower-failures.ts')).rejects.toThrow('SqlAsAValue.one: what sql makes is no value');
  });

  // @verifies COL-4-03, FR-024-07
  it('takes a value beside a name of the model that stands for something else', async () => {
    await expect(lower('postgres', 'NamesOfOthers', './lower-failures.ts')).resolves.toBeDefined();
  });

  it('is the list of the condition where the column is named by a text', async () => {
    await expect(lower('sqlite', 'NamedByText', './lower-failures.ts')).resolves.toBeDefined();
  });
});
