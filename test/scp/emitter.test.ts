/**
 * The decorator → SCP lowering emitter: what a DECLARED endpoint set lowers to, per dialect.
 *
 * The input is `./emit-models` — decorated models plus endpoint declarations with no SQL in them. The
 * assertions pin the SQL the emitter baked in, so a change in a `makesql` builder or in the emitter is
 * visible here rather than only in a live run. The emitted source is also type-checked and fed to the
 * REAL `bc generate` in `test/integration/EmitterEndToEnd.test.ts`.
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { emitBehaviorModule, resetLimitConfig, setLimitConfig, type EndpointSet } from '../../src/scp';
import type { Column } from '../../src/Column';
import { column, hasMany, model } from '../../src/decorators';
import type { ModelClassLike } from '../../src/scp/decorator-adapter';
import { EMIT_COLUMN_OPTIONS, EMIT_ENDPOINTS, Keyed, NAMED_DB, NAMED_DB_ENDPOINTS, emitModels, Post, NamedUser, TenantUser, User } from './emit-models';

/**
 * The endpoints a dialect can express. ONE declaration is deliberately NOT emittable everywhere and is
 * a loud reject rather than silently-wrong SQL (asserted below): a RETURNING write on MySQL.
 */
function endpointsFor(dialect: 'sqlite' | 'postgres' | 'mysql'): EndpointSet {
  const drop = dialect === 'mysql' ? ['createUser'] : [];
  return Object.fromEntries(Object.entries(EMIT_ENDPOINTS).filter(([k]) => !drop.includes(k)));
}

function emit(dialect: 'sqlite' | 'postgres' | 'mysql', endpoints: EndpointSet = endpointsFor(dialect)) {
  return emitBehaviorModule({
    behavior: 'Blog',
    dialect,
    endpoints,
    models: emitModels,
    columnOptions: EMIT_COLUMN_OPTIONS,
  });
}

/** The text of ONE emitted method, from its marker to its closing brace. */
function methodOf(source: string, method: string): string {
  const at = source.indexOf(` static async ${method}(`, source.indexOf('\nexport class '));
  expect(at, `method '${method}' is not emitted`).toBeGreaterThan(-1);
  return source.slice(source.lastIndexOf('\n', at) + 1, source.indexOf('\n  }', at));
}

/** The body lines of ONE emitted method (whitespace-trimmed). */
function bodyOf(source: string, method: string): string[] {
  return methodOf(source, method).split('\n').slice(1).map((l) => l.trim());
}

/** What ONE emitted method declares of its calls. */
function siteOf(source: string, method: string): string {
  return /nativeCalls: \{ (.*) \} \}\) static/.exec(methodOf(source, method))?.[1] ?? '';
}

describe('emitter — the emitted module is SCP-restricted TS', () => {
  it('imports only bc authoring markers, and exports the declared class', () => {
    const { source } = emit('sqlite');
    expect(source.match(/^import .*$/gm)).toEqual(["import { behavior, leaf, type Int, type WireValue } from 'behavior-contracts';"]);
    expect(source).toContain('export class Blog {');
    expect(source).not.toContain('irVersion');
  });

  it('every emitted method is `@behavior static`', () => {
    const { source, endpoints } = emit('sqlite');
    for (const e of endpoints) expect(source).toMatch(new RegExp(`^  @behavior(\\(.*\\))? static async ${e.name}\\(`, 'm'));
  });
});

describe('emitter — READ', () => {
  it('bakes the dialect SELECT the makesql builder produced (bounded WHERE is static)', () => {
    expect(bodyOf(emit('postgres').source, 'usersByIds')[0]).toContain(
      'SELECT id, name FROM e2e_users WHERE id = ANY(?) ORDER BY id ASC',
    );
    expect(bodyOf(emit('sqlite').source, 'usersByIds')[0]).toContain(
      'SELECT id, name FROM e2e_users WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id ASC',
    );
    expect(bodyOf(emit('mysql').source, 'usersByIds')[0]).toContain(
      "SELECT id, name FROM e2e_users WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC",
    );
  });

  it('#46 — the PG IN-list is the NO-CAST `= ANY(?)` form (a value-inferred cast breaks int/uuid/empty)', () => {
    const line = bodyOf(emit('postgres').source, 'usersByIds')[0];
    expect(line).toContain('id = ANY(?)');
    expect(line).not.toContain('::text[]');
    expect(line).not.toContain('PG_ARRAY_CAST');
    // ONE param — the whole key set. The text does not depend on how many keys are passed.
    expect(line).toMatch(/", ids\);$/);
  });

  it('types the projection + the bound params from the model column SoT (never hand-written)', () => {
    const { source, endpoints } = emit('sqlite');
    expect(source).toContain('interface UsersByIdsRow {');
    // id is INTEGER → bc's `int` (a JS bigint on the TS plane); name is the pinned TEXT.
    expect(source).toMatch(/interface UsersByIdsRow \{\n {2}id: Int \| null;\n {2}name: string \| null;\n\}/);
    // The BOUND param is the bc scalar of the column's SQL type — an INTEGER key set is `Int[]`.
    expect(endpoints.find((e) => e.name === 'usersByIds')?.params).toEqual([{ name: 'ids', type: 'Int[]' }]);
  });

  it('#97 — a correlated EXISTS carries the parentRef as `<parent>.<col>`, no param', () => {
    expect(bodyOf(emit('sqlite').source, 'authorsWithAnyPost')[0]).toContain(
      'WHERE EXISTS (SELECT 1 FROM e2e_posts WHERE e2e_posts.author_id = e2e_users.id)',
    );
  });

  it('#97 — a typed IN-subquery binds its own param inside the subquery', () => {
    const line = bodyOf(emit('sqlite').source, 'usersWhoWrote')[0];
    expect(line).toContain('WHERE e2e_users.id IN (SELECT e2e_posts.author_id FROM e2e_posts WHERE e2e_posts.title = ?)');
    expect(line).toMatch(/", title\);$/);
  });

  it('#98 — a QUERY view reads from the derived CTE, its own params bound FIRST', () => {
    const line = bodyOf(emit('sqlite').source, 'postsOfAuthorView')[0];
    expect(line).toContain('WITH derived AS (SELECT id, title FROM e2e_posts WHERE author_id = ?) SELECT id, title FROM derived ORDER BY id ASC');
    expect(line).toMatch(/", 1 as Int\);$/); // the fragment's own literal param rides the CTE slot (an integer constant is an `Int`)
  });
});

describe('emitter — #133 composite tuple-IN (a CONSTANT number of params, whatever the tuple count)', () => {
  it('postgres binds ONE ARRAY PER KEY COLUMN through UNNEST (v1 bound 2×N params instead)', () => {
    const r = emit('postgres', { tenantPostsByKeys: EMIT_ENDPOINTS.tenantPostsByKeys });
    expect(bodyOf(r.source, 'tenantPostsByKeys')[0]).toContain(
      '(e2e_tenant_posts.tenant_id, e2e_tenant_posts.user_id) IN (SELECT * FROM UNNEST(?::bigint[], ?::bigint[]))',
    );
    expect(bodyOf(r.source, 'tenantPostsByKeys')[0]).toMatch(/", keys_tenant_id, keys_user_id\);$/);
    expect(r.endpoints[0].params).toEqual([
      { name: 'keys_tenant_id', type: 'Int[]' },
      { name: 'keys_user_id', type: 'Int[]' },
    ]);
  });

  it('mysql/sqlite bind ONE JSON array-of-tuples param (the builders\' own shape)', () => {
    const my = emit('mysql', { tenantPostsByKeys: EMIT_ENDPOINTS.tenantPostsByKeys });
    expect(bodyOf(my.source, 'tenantPostsByKeys')[0]).toContain(
      "(e2e_tenant_posts.tenant_id, e2e_tenant_posts.user_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt)",
    );
    expect(my.endpoints[0].params).toEqual([{ name: 'keys', type: 'Int[][]' }]);
    const lite = emit('sqlite', { tenantPostsByKeys: EMIT_ENDPOINTS.tenantPostsByKeys });
    expect(bodyOf(lite.source, 'tenantPostsByKeys')[0]).toContain(
      "(e2e_tenant_posts.tenant_id, e2e_tenant_posts.user_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))",
    );
  });

  it('the `?` count is FIXED — it does not grow with the number of tuples', () => {
    const r = emit('postgres', { tenantPostsByKeys: EMIT_ENDPOINTS.tenantPostsByKeys });
    expect((bodyOf(r.source, 'tenantPostsByKeys')[0].match(/\?::bigint\[\]/g) ?? []).length).toBe(2);
  });

  it('a single-column tupleIn is a loud reject (use `in`)', () => {
    expect(() =>
      emit('postgres', {
        bad: { kind: 'read', model: TenantUser, where: [{ kind: 'tupleIn', columns: ['tenant_id'], param: 'k' }] },
      }),
    ).toThrow(/needs at least two key columns/);
  });
});

describe('emitter — SKIP / dynamic WHERE (assembled by the runtime at execution time)', () => {
  it('bakes the BOUNDED predicate statically and passes only the optional ones as fragments', () => {
    const body = bodyOf(emit('sqlite').source, 'feed');
    const call = body.join(' ');
    // The BOUNDED predicate IS the emitted statement's WHERE — static SQL + a main param, exactly as it
    // is on a read that declares no optional predicate at all (CLAUDE.md §2, native-clean). With a plan
    // the `sql` port is the statement's HEAD: it STOPS at the end of that WHERE, and the tail rides the
    // plan (#198 / #202 — the runtime concatenates instead of scanning for the boundary).
    expect(call).toContain('SELECT id, author_id, title FROM e2e_posts WHERE author_id = ?", authorId, [authorId], ');
    // …so the plan holds the ACTUALLY-optional predicates and nothing else: no `skipped: false` frag,
    // and `author_id` never appears in one. `lead` is ` AND ` because the head ends in a WHERE; `tail`
    // is the text that follows it and `tailParams` its own bound values (none here).
    expect(call).toContain(
      '{ frags: [{ skipped: title === null, sql: "title LIKE ?", params: [title] }, { skipped: minId === null, sql: "id >= ?", params: [minId] }], lead: "AND", tail: " ORDER BY id ASC", tailParams: [] }',
    );
    expect(call).not.toContain('skipped: false');
    expect(call.slice(call.indexOf('frags'))).not.toContain('author_id');
  });

  it('a read with ONLY optional predicates leads with WHERE — the head carries none to continue', () => {
    const r = emit('sqlite', {
      optionalOnly: {
        kind: 'read',
        model: Post,
        select: ['id', 'title'],
        where: [
          { column: 'author_id', op: 'eq', param: 'authorId', optional: true },
          { column: 'title', op: 'eq', param: 'title', optional: true },
        ],
        order: 'id ASC',
      },
    });
    const line = bodyOf(r.source, 'optionalOnly')[0];
    // The head is the statement UP TO its (absent) WHERE — no ` WHERE` text at all — so the first
    // survivor has to OPEN one. That is `lead`, decided by the builder that emitted the head.
    expect(line).toContain('Statements.optionalOnly("SELECT id, title FROM e2e_posts", [], ');
    expect(line).toContain('lead: "WHERE"');
    expect(line).toContain('tail: " ORDER BY id ASC"');
  });

  it('#198 — a SKIP read on a QUERY view: the CTE\'s OWN tail is inside the head, not the splice point', () => {
    const r = emit('sqlite', {
      viewFeed: {
        kind: 'read',
        model: Post,
        select: ['id', 'title'],
        // The CTE is a statement of its OWN: it carries a tail (` ORDER BY … LIMIT …`) and a QUOTED
        // ` WHERE `. A lexical scan of the finished statement took the CTE's ORDER BY for the outer
        // one's and spliced the clause INSIDE the CTE, and read the quoted ` WHERE ` as a real one and
        // continued it with ` AND ` (#198). Both are structurally impossible now: the whole CTE is part
        // of the HEAD, which ends at the OUTER statement's WHERE region.
        view: { query: "SELECT id, title FROM e2e_posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 2" },
        where: [{ column: 'title', op: 'eq', param: 'title', optional: true }],
        order: 'id ASC',
      },
    });
    const line = bodyOf(r.source, 'viewFeed')[0];
    expect(line).toContain(
      'Statements.viewFeed("WITH derived AS (SELECT id, title FROM e2e_posts WHERE title <> \' WHERE \' ORDER BY id ASC LIMIT 2) SELECT id, title FROM derived", [], ',
    );
    // The OUTER statement carries no WHERE, so the survivor OPENS one — the CTE's WHERE is not the
    // outer statement's and does not make this an ` AND `.
    expect(line).toContain('lead: "WHERE"');
    expect(line).toContain('tail: " ORDER BY id ASC"');
  });

  it('#202 — a QUOTED `?` in the ORDER BY is TEXT: it rides the tail and binds nothing', () => {
    const r = emit('postgres', {
      quotedOrderFeed: {
        kind: 'read',
        model: Post,
        select: ['id', 'title'],
        where: [
          { column: 'author_id', op: 'eq', param: 'authorId' },
          { column: 'id', op: 'ge', param: 'minId', optional: true },
        ],
        // `order` is a free string on the PUBLIC `ReadEndpoint` type, so a quoted `?` reaches the tail.
        // Counting the tail's `?`s to place the survivors' params mis-bound every value after it (#202).
        order: "CASE WHEN title = '?' THEN 0 ELSE 1 END, id ASC",
        limit: { param: 'limit' },
      },
    });
    const line = bodyOf(r.source, 'quotedOrderFeed')[0];
    expect(line).toContain('Statements.quotedOrderFeed("SELECT id, title FROM e2e_posts WHERE author_id = ?", authorId, [authorId], ');
    // The tail carries the quoted `?` AND the bound page. `tailParams` is the page count ALONE — the
    // quoted `?` binds nothing, and there is no count anywhere to get wrong.
    expect(line).toContain('tail: " ORDER BY CASE WHEN title = \'?\' THEN 0 ELSE 1 END, id ASC LIMIT ?", tailParams: [limit]');
  });

  it('the optional parameters are declared nullable; the bounded one is not', () => {
    const feed = emit('sqlite').endpoints.find((e) => e.name === 'feed');
    expect(feed?.params).toEqual([
      { name: 'authorId', type: 'Int' },
      { name: 'title', type: 'string | null' },
      { name: 'minId', type: 'Int | null' },
    ]);
  });

  it('a fully-bounded read carries NO plan at all (native-clean)', () => {
    expect(bodyOf(emit('sqlite').source, 'usersByIds')[0]).not.toContain('frags');
  });
});

describe('emitter — RELATIONS (one query per level, N+1-free)', () => {
  it('lowers users → posts → comments as keys / SELECT / attach, deepest level attached first', () => {
    const body = bodyOf(emit('sqlite').source, 'usersWithPosts');
    expect(body.map((l) => l.replace(/ =.*/, ''))).toEqual([
      'const e2e_users: UsersWithPostsRowColumns[]',
      'const postsKeys: Int[]',
      'const posts: UsersWithPostsRow_postsColumns[]',
      'const commentsKeys: Int[]',
      'const comments: UsersWithPostsRow_posts_comments[]',
      'const commentsGraph: UsersWithPostsRow_posts[]',
      'const postsGraph: UsersWithPostsRow[]',
      'return postsGraph;',
    ]);
    expect(body[1]).toContain('(e2e_users, ["id"])');
    expect(body[2]).toContain('WHERE author_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC", postsKeys)');
    expect(body[3]).toContain('(posts, ["id"])');
    expect(body[5]).toContain('(posts, comments, ["id"], ["post_id"], "comments", false)');
    expect(body[6]).toContain('(e2e_users, commentsGraph, ["id"], ["author_id"], "posts", false)');
  });

  it('a GUARDED relation child carries the cap, and its parents carry none', () => {
    try {
      setLimitConfig({ hasManyHardLimit: 7 });
      const site = siteOf(emit('sqlite').source, 'usersWithPosts');
      expect([...site.matchAll(/guard: (\{[^}]*\})/g)].map((m) => m[1])).toEqual([
        '{"limit":7,"model":"e2e_posts","relation":"posts"}',
        '{"limit":7,"model":"e2e_comments","relation":"comments"}',
      ]);
      expect(site.slice(0, site.indexOf(' posts: '))).not.toContain('guard');
    } finally {
      resetLimitConfig();
    }
  });

  it('the nested row type carries the child FIELDS at every level (#150 — never an empty struct)', () => {
    const { source } = emit('sqlite');
    expect(source).toContain('posts: UsersWithPostsRow_posts[];');
    expect(source).toContain('comments: UsersWithPostsRow_posts_comments[];');
    expect(source).toMatch(/interface UsersWithPostsRow_posts_comments \{\n {2}id: Int \| null;\n {2}post_id: Int \| null;\n {2}body: string \| null;\n\}/);
  });

  it('composite-key relations bind the key TUPLE set on mysql/sqlite', () => {
    const body = bodyOf(emit('sqlite').source, 'tenantUsersWithPosts');
    expect(body[1]).toContain('_postsKeys(e2e_tenant_users, ["tenant_id","user_id"])');
    expect(body[2]).toContain("(e2e_tenant_posts.tenant_id, e2e_tenant_posts.user_id) IN (SELECT json_extract(value, '$[0]')");
  });

  it('a composite-key relation on POSTGRES binds the SAME single key-tuple param (#159)', () => {
    const body = bodyOf(emit('postgres').source, 'tenantUsersWithPosts');
    // The key set is ONE array of tuples, as on mysql/sqlite.
    expect(body[1]).toContain('_postsKeys(e2e_tenant_users, ["tenant_id","user_id"])');
    // …expanded server-side into typed key rows, so the statement binds exactly ONE param.
    expect(body[2]).toContain(
      'JOIN (SELECT (_t->>0)::bigint AS key0, (_t->>1)::bigint AS key1 FROM json_array_elements(?::json) AS _t) AS _keys ' +
        'ON e2e_tenant_posts.tenant_id = _keys.key0 AND e2e_tenant_posts.user_id = _keys.key1',
    );
    expect(body[2]).toMatch(/", postsKeys\);$/);
    expect(body[2].match(/\?/g)).toHaveLength(1); // ONE placeholder ⇒ ONE bound param
  });
});

describe('emitter — WRITES', () => {
  it('emits the compileWriteNode INSERT / UPDATE / DELETE with the builder param order', () => {
    const { source } = emit('sqlite');
    expect(bodyOf(source, 'createUser')[0]).toContain('INSERT INTO e2e_users (name) VALUES (?) RETURNING id, name');
    expect(bodyOf(source, 'renameUser')[0]).toContain('UPDATE e2e_users SET name = ? WHERE id = ?');
    expect(bodyOf(source, 'renameUser')[0]).toMatch(/", name, id\);$/);
    expect(bodyOf(source, 'removeUser')[0]).toContain('DELETE FROM e2e_users WHERE id = ?');
  });

  it('a non-RETURNING write returns its summary', () => {
    const { source } = emit('sqlite');
    expect(source).toContain('interface WriteSummary {');
    expect(source).toMatch(/interface WriteSummary \{\n {2}changes: Int;\n {2}lastInsertRowid: Int;\n\}/);
  });

  it('a RETURNING write emits for MySQL too — the connection adapter recovers the rows (#130)', () => {
    // MySQL parses no RETURNING, but the recovery is a property of the CONNECTION
    // (`pool-executor.mysqlConnection`), which the runtime reaches like every other statement
    // — so the emitted SQL declares RETURNING on mysql exactly as it does on the other dialects, and
    // the adapter strips it and re-selects. Emitting the mysql module must therefore NOT throw.
    const { source } = emit('mysql', { createUser: EMIT_ENDPOINTS.createUser });
    expect(bodyOf(source, 'createUser')[0]).toContain('INSERT INTO e2e_users (name) VALUES (?) RETURNING id, name');
  });

  it('batch writes bind ONE record-array JSON param on mysql/sqlite', () => {
    const { source, endpoints } = emit('sqlite');
    expect(bodyOf(source, 'createComments')[0]).toContain(
      "INSERT INTO e2e_comments (body, post_id) SELECT json_extract(value, '$.body'), json_extract(value, '$.post_id') FROM json_each(?)",
    );
    expect(bodyOf(source, 'createComments')[0]).toMatch(/", rows\);$/);
    expect(endpoints.find((e) => e.name === 'createComments')?.params).toEqual([{ name: 'rows', type: 'CreateCommentsRecord[]' }]);
    expect(source).toMatch(/interface CreateCommentsRecord \{\n {2}post_id: Int \| null;\n {2}body: string \| null;\n\}/);
  });

  it('batch writes bind ONE ARRAY PER COLUMN on postgres (the UNNEST builder shape)', () => {
    const r = emit('postgres', { createComments: EMIT_ENDPOINTS.createComments });
    expect(bodyOf(r.source, 'createComments')[0]).toContain('UNNEST(?::text[], ?::bigint[])');
    expect(r.endpoints[0].params).toEqual([
      { name: 'rows_post_id', type: '(Int | null)[]' },
      { name: 'rows_body', type: '(string | null)[]' },
    ]);
  });

  it('a written value is `T | null` for a nullable column and `T` for a NOT NULL column (the read row’s nullability)', () => {
    const notNullTitle = { columnTypes: { title: 'TEXT NOT NULL' } };
    const set: EndpointSet = {
      createUser: EMIT_ENDPOINTS.createUser,
      renameUser: EMIT_ENDPOINTS.renameUser,
      createComments: EMIT_ENDPOINTS.createComments,
      retitlePosts: EMIT_ENDPOINTS.retitlePosts,
      addPost: { kind: 'create', model: Post, values: [{ column: 'title', param: 'title' }, { column: 'author_id', param: 'authorId' }] },
    };
    const r = emitBehaviorModule({
      behavior: 'Blog',
      dialect: 'sqlite',
      endpoints: set,
      models: emitModels,
      columnOptions: notNullTitle,
    });
    const params = (n: string) => r.endpoints.find((e) => e.name === n)?.params;
    // nullable column (no NOT NULL): create / update bind `T | null`
    expect(params('createUser')).toEqual([{ name: 'name', type: 'string | null' }]);
    expect(params('renameUser')).toEqual([
      { name: 'name', type: 'string | null' },
      { name: 'id', type: 'Int' }, // a WHERE bind is a comparison operand, not a written value
    ]);
    // negative control: the NOT NULL column keeps the plain scalar, its nullable sibling is `| null`
    expect(params('addPost')).toEqual([
      { name: 'title', type: 'string' },
      { name: 'authorId', type: 'Int | null' },
    ]);
    // createMany / updateMany records
    expect(r.source).toMatch(/interface CreateCommentsRecord \{\n {2}post_id: Int \| null;\n {2}body: string \| null;\n\}/);
    expect(r.source).toMatch(/interface RetitlePostsRecord \{\n {2}id: Int \| null;\n {2}title: string;\n\}/);
  });

  it('deleteMany is a key-set DELETE using the SAME static membership predicate as a read IN-list', () => {
    expect(bodyOf(emit('postgres', { removeComments: EMIT_ENDPOINTS.removeComments }).source, 'removeComments')[0]).toContain(
      'DELETE FROM e2e_comments WHERE id = ANY(?)',
    );
    expect(bodyOf(emit('sqlite', { removeComments: EMIT_ENDPOINTS.removeComments }).source, 'removeComments')[0]).toContain(
      'DELETE FROM e2e_comments WHERE id IN (SELECT value FROM json_each(?))',
    );
  });
});

describe('emitter — #132 row locks (a declared read may take FOR UPDATE / FOR SHARE)', () => {
  it('`lock: share` bakes the ` FOR SHARE` tail into the emitted statement, on every dialect', () => {
    for (const dialect of ['postgres', 'sqlite', 'mysql'] as const) {
      const r = emit(dialect, { lockedPosts: EMIT_ENDPOINTS.lockedPosts });
      expect(bodyOf(r.source, 'lockedPosts')[0]).toContain(
        'Statements.lockedPosts("SELECT id, title FROM e2e_posts WHERE author_id = ? ORDER BY id ASC FOR SHARE", authorId);',
      );
    }
  });

  it('`lock: update` bakes ` FOR UPDATE` — the SAME tail, and NO lock ⇒ no tail at all', () => {
    const shared: EndpointSet = { lockedPosts: EMIT_ENDPOINTS.lockedPosts };
    const exclusive: EndpointSet = { lockedPosts: { ...EMIT_ENDPOINTS.lockedPosts, lock: 'update' } as EndpointSet['lockedPosts'] };
    const unlocked: EndpointSet = { lockedPosts: { ...EMIT_ENDPOINTS.lockedPosts, lock: undefined } as EndpointSet['lockedPosts'] };
    expect(bodyOf(emit('postgres', exclusive).source, 'lockedPosts')[0]).toContain('ORDER BY id ASC FOR UPDATE"');
    expect(bodyOf(emit('postgres', shared).source, 'lockedPosts')[0]).toContain('ORDER BY id ASC FOR SHARE"');
    expect(bodyOf(emit('postgres', unlocked).source, 'lockedPosts')[0]).toContain('ORDER BY id ASC"');
  });
});

describe('emitter — #161 paging (a page position may be an INPUT)', () => {
  /** A page whose position is declared STATIC — the count is a literal, on every dialect. */
  const staticPage: EndpointSet = {
    top: { kind: 'read', model: User, select: ['id', 'name'], order: 'id ASC', limit: 2, offset: 1 },
  };

  it('a `{param}` limit/offset binds as `LIMIT ? OFFSET ?` and declares Int parameters', () => {
    for (const dialect of ['postgres', 'sqlite', 'mysql'] as const) {
      const r = emit(dialect, { pagedPosts: EMIT_ENDPOINTS.pagedPosts });
      // ONE statement, the page bound — not baked. The `?`→`$N` render happens at execution time.
      expect(bodyOf(r.source, 'pagedPosts')[0]).toContain(
        'Statements.pagedPosts("SELECT id, title FROM e2e_posts ORDER BY id ASC LIMIT ? OFFSET ?", limit, offset);',
      );
      expect(r.source).toContain('static async pagedPosts(limit: Int, offset: Int): Promise<PagedPostsRow[]> {');
      expect(r.endpoints[0].params).toEqual([{ name: 'limit', type: 'Int' }, { name: 'offset', type: 'Int' }]);
    }
  });

  it('the STATIC form is byte-unchanged — the count is still an inlined literal, no param', () => {
    for (const dialect of ['postgres', 'sqlite', 'mysql'] as const) {
      const r = emit(dialect, staticPage);
      expect(bodyOf(r.source, 'top')[0]).toContain(
        'Statements.top("SELECT id, name FROM e2e_users ORDER BY id ASC LIMIT 2 OFFSET 1");',
      );
      expect(r.endpoints[0].params).toEqual([]);
    }
  });

  it('the page binds AFTER the WHERE — the order the `?`s occupy in the finished statement', () => {
    const r = emit('postgres', {
      pagedByAuthor: {
        kind: 'read',
        model: Post,
        select: ['id', 'title'],
        where: [{ column: 'author_id', op: 'eq', param: 'authorId' }],
        order: 'id ASC',
        limit: { param: 'limit' },
        offset: { param: 'offset' },
      },
    });
    expect(bodyOf(r.source, 'pagedByAuthor')[0]).toContain(
      'Statements.pagedByAuthor("SELECT id, title FROM e2e_posts WHERE author_id = ? ORDER BY id ASC LIMIT ? OFFSET ?", authorId, limit, offset);',
    );
  });

  it('a SKIP read pages too — the bounded value and the page count keep their static slots', () => {
    const r = emit('postgres', {
      pagedFeed: {
        kind: 'read',
        model: Post,
        select: ['id', 'title'],
        where: [{ column: 'author_id', op: 'eq', param: 'authorId' }, { column: 'title', op: 'like', param: 'title', optional: true }],
        order: 'id ASC',
        limit: { param: 'limit' },
      },
    });
    const line = bodyOf(r.source, 'pagedFeed')[0];
    // The bounded predicate is baked; the page tail binds after it. The runtime CONTINUES that WHERE with
    // the surviving fragment and binds its param between the two — the slot the fragment's own `?`
    // occupies — so `LIMIT ?` stays last however many fragments survive.
    expect(line).toContain('Statements.pagedFeed("SELECT id, title FROM e2e_posts WHERE author_id = ?", authorId, [authorId], ');
    expect(line).toContain(
      '{ frags: [{ skipped: title === null, sql: "title LIKE ?", params: [title] }], lead: "AND", tail: " ORDER BY id ASC LIMIT ?", tailParams: [limit] }',
    );
  });

  it('a BOUND limit is an authored LIMIT — it governs, so no find cap is baked (v1 skip rule)', () => {
    try {
      setLimitConfig({ findHardLimit: 2 });
      const r = emit('sqlite', { pagedPosts: EMIT_ENDPOINTS.pagedPosts });
      expect(bodyOf(r.source, 'pagedPosts')[0]).toContain('ORDER BY id ASC LIMIT ? OFFSET ?');
      expect(r.endpoints[0].findHardLimit).toBeUndefined();
    } finally {
      resetLimitConfig();
    }
  });

  it('rejects a page parameter that is not an identifier', () => {
    expect(() => emit('sqlite', { bad: { kind: 'read', model: User, limit: { param: 'not an ident' } } })).toThrow(
      /parameter 'not an ident' is not a valid TypeScript identifier/,
    );
  });
});

describe('emitter — find hard-limit guard (the LIMIT cap+1 bounded fetch)', () => {
  it('bakes `LIMIT cap + 1` into a capped read and reports the cap the read boundary enforces', () => {
    try {
      setLimitConfig({ findHardLimit: 2 });
      const r = emit('sqlite', { usersByIds: EMIT_ENDPOINTS.usersByIds });
      expect(bodyOf(r.source, 'usersByIds')[0]).toContain('ORDER BY id ASC LIMIT 3');
      expect(r.endpoints[0].findHardLimit).toBe(2);
    } finally {
      resetLimitConfig();
    }
  });

  it('an AUTHORED limit governs — no cap injected, no guard reported (v1 skip rule)', () => {
    try {
      setLimitConfig({ findHardLimit: 2 });
      const r = emit('sqlite', { top: { kind: 'read', model: User, order: 'id ASC', limit: 100 } });
      expect(bodyOf(r.source, 'top')[0]).toContain('ORDER BY id ASC LIMIT 100');
      expect(r.endpoints[0].findHardLimit).toBeUndefined();
    } finally {
      resetLimitConfig();
    }
  });

  it('no configured cap ⇒ byte-unchanged SQL (the native path never configures one)', () => {
    resetLimitConfig();
    expect(bodyOf(emit('sqlite', { usersByIds: EMIT_ENDPOINTS.usersByIds }).source, 'usersByIds')[0]).not.toContain('LIMIT');
  });
});

describe('emitter — fail-closed', () => {
  it('rejects an endpoint naming a column the model does not declare', () => {
    expect(() =>
      emit('sqlite', { bad: { kind: 'read', model: Post, where: [{ column: 'nope', op: 'eq', param: 'x' }] } }),
    ).toThrow(/has no @column 'nope'/);
  });

  it('rejects an endpoint naming a relation the model does not declare', () => {
    expect(() => emit('sqlite', { bad: { kind: 'read', model: TenantUser, with: ['nope'] } })).toThrow(
      /declares no relation 'nope'/,
    );
  });

  it('rejects a relation whose parent key the read does not select — it would answer empty', () => {
    const read = (model: ModelClassLike, select: string[]) => () => emit('sqlite', { r: { kind: 'read', model, select, with: ['posts'] } });
    expect(read(User, ['name'])).toThrow(/relation 'posts' is keyed by "id", which the read does not select/);
    expect(read(TenantUser, ['tenant_id', 'name'])).toThrow(/is keyed by "user_id", which the read does not select/);
    expect(read(TenantUser, ['tenant_id', 'user_id'])).not.toThrow();
  });

});

// ════════════════════════════════════════════════════════════════════════════════
// #217 — named-DB routing: the emitter LOWERS the connection name onto the statement
// ════════════════════════════════════════════════════════════════════════════════

describe('emitter — named-DB (#217): the model names the database, the emitter bakes it in', () => {
  const named = (dialect: 'sqlite' | 'postgres' | 'mysql' = 'sqlite') =>
    emit(dialect, NAMED_DB_ENDPOINTS).source;

  it('a CROSS-DB relation batches on the TARGET model\'s connection, not the parent\'s (v1 LazyRelation.ts:236)', () => {
    const body = bodyOf(named(), 'postsWithAuthor');
    // The PARENT read is on the DEFAULT connection, so it names none.
    expect(body[0]).toContain('Statements.postsWithAuthor("SELECT id, author_id, title FROM scp217_posts ORDER BY id ASC");');
    // The CHILD fetch names `analytics` — the target model's database. Dropping it is exactly
    // the defect: the batch would run against the parent's DB, where scp217_users does not exist.
    expect(body[2]).toContain(`, { DB: "${NAMED_DB}" });`);
    const [parent, child] = siteOf(named(), 'postsWithAuthor').split(' author: ');
    expect(parent).not.toContain('db:');
    expect(child).toContain(`db: "${NAMED_DB}"`);
  });

  it('an ENDPOINT whose own model is on another connection runs EVERY statement there (read and write)', () => {
    const source = named();
    expect(siteOf(source, 'usersOnB')).toContain(`prepare: { arguments: [{ dialect: 'sqlite', db: "${NAMED_DB}" }] }`);
    // A WRITE names it too — that it writes and where it runs are independent facts.
    expect(siteOf(source, 'renameUserOnB')).toContain(`prepare: { arguments: [{ dialect: 'sqlite', write: true, db: "${NAMED_DB}" }] }`);
  });

  it('the name is DIALECT-INDEPENDENT — it routes the statement, it does not shape the SQL', () => {
    // Same connection name on all three dialects: `db` is a routing tag, so only the SQL text differs.
    for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
      expect(siteOf(named(dialect), 'usersOnB')).toContain(`{ db: "${NAMED_DB}" }`);
    }
  });

  it('a DEFAULT-connection model names nothing', () => {
    // The negative half of the same rule: `EMIT_ENDPOINTS`' models declare no connection.
    expect(emit('sqlite').source).not.toContain('db:');
  });
});

describe('emitter — what each leaf declares', () => {
  const direct = (dialect: 'sqlite' | 'postgres' | 'mysql', endpoints: EndpointSet): string => emit(dialect, endpoints).source;
  const site = (source: string): string => /nativeCalls: (\{.*\}) \}\) static/.exec(source)?.[1] ?? '';

  it('gives every statement a leaf typed by its row', () => {
    const source = direct('postgres', { usersByIds: EMIT_ENDPOINTS.usersByIds });
    expect(source).toContain('static async usersByIds(text: string, value0: Int[]): Promise<UsersByIdsRow[]>');
    expect(source).toContain('return await Statements.usersByIds("SELECT id, name FROM e2e_users WHERE id = ANY(?) ORDER BY id ASC", ids);');
    expect(site(source)).toBe("{ return: { count: 'many', fields: { id: { index: 0 }, name: { index: 1 } }, prepare: { arguments: [{ dialect: 'postgres' }] } } }");
  });

  it('declares how many rows a statement gives', () => {
    const byId = [{ column: 'id', op: 'eq', param: 'id' }] as const;
    const count = (endpoint: EndpointSet[string]): string | undefined => /count: '(\w+)'/.exec(site(direct('sqlite', { it: endpoint })))?.[1];
    expect(count({ kind: 'read', model: Keyed, where: byId })).toBe('optional');
    expect(count({ kind: 'read', model: Keyed, limit: 1 })).toBe('optional');
    expect(count({ kind: 'read', model: Keyed, limit: 2 })).toBe('many');
    expect(count({ kind: 'read', model: Keyed, where: [{ ...byId[0], optional: true }] })).toBe('many');
    expect(count({ kind: 'read', model: Keyed, where: byId, view: { query: { sql: 'SELECT id FROM keyed', params: [] } } })).toBe('many');
    expect(count({ kind: 'create', model: Keyed, values: [{ column: 'id', param: 'id' }], returning: ['id'] })).toBe('one');
    expect(count({ kind: 'create', model: Keyed, values: [{ column: 'id', param: 'id' }], onConflict: ['id'], onConflictAction: 'ignore', returning: ['id'] })).toBe('optional');
    expect(count({ kind: 'update', model: Keyed, set: [{ column: 'flag', param: 'flag' }], where: byId, returning: ['id'] })).toBe('optional');
    expect(count({ kind: 'delete', model: Keyed, where: [{ column: 'flag', op: 'eq', param: 'flag' }], returning: ['id'] })).toBe('many');
    expect(direct('sqlite', { it: { kind: 'delete', model: Keyed, where: byId } })).toContain("callee: 'run'");
  });

  it('names the reader a driver needs for a column', () => {
    const readers = (dialect: 'sqlite' | 'postgres' | 'mysql'): string[] =>
      [...site(direct(dialect, { it: { kind: 'read', model: Keyed } })).matchAll(/(\w+): \{ index: \d+(?:, reader: '(\w+)')? \}/g)].map((m) => `${m[1]}:${m[2] ?? '-'}`);
    expect(readers('postgres')).toEqual(['id:-', 'flag:-', 'price:-', 'doc:-']);
    expect(readers('mysql')).toEqual(['id:int64', 'flag:intBool', 'price:-', 'doc:-']);
    expect(readers('sqlite')).toEqual(['id:-', 'flag:intBool', 'price:numericText', 'doc:numericText']);
  });

  it('does not promise that the parents of a relation are unique by their primary key', () => {
    // A table may lack the key its model declares, and children would then go to one of the parents only.
    expect(site(direct('postgres', { it: { kind: 'read', model: Keyed, with: ['children'] } }))).not.toContain('unique');
  });

  it('says how the keys of a relation are compared, where their columns are declared with different types', () => {
    const FAMILY = { INTEGER: column.number, BIGINT: column.bigint, DOUBLE: column.number, NUMERIC: column.decimal, TEXT: column.text, UUID: column.uuid, BOOLEAN: column.boolean } as const;
    type SqlType = keyof typeof FAMILY;
    let keys: string | undefined;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const warnings = (...link: Parameters<typeof compared>): unknown[] => { warn.mockClear(); compared(...link); return warn.mock.calls.flat(); };
    const compared = (dialect: 'sqlite' | 'postgres' | 'mysql', ...links: [parent: SqlType, child: SqlType][]): string | undefined => {
      class Child { declare static id: Column<number, Child> }
      class Parent {}
      const col = (model: object, name: string): Column<unknown, unknown> => (model as Record<string, Column<unknown, unknown>>)[name];
      for (const c of [Child, Parent]) column.number({ primaryKey: true })(c.prototype, 'id');
      links.forEach(([parent, child], i) => { (FAMILY[parent] as typeof column.text)()(Parent.prototype, `p${i}`); (FAMILY[child] as typeof column.text)()(Child.prototype, `c${i}`); });
      hasMany((() => { const keys = links.map((_, i) => [col(Parent, `p${i}`), col(Child, `c${i}`)]); return keys.length === 1 ? keys[0] : keys; }) as never)(Parent.prototype, 'children');
      model('compared_children')(Child);
      model('compared_parents')(Parent);
      const columnTypes = Object.fromEntries(links.flatMap(([parent, child], i) => [[`p${i}`, parent], [`c${i}`, child]]));
      const { source } = emitBehaviorModule({ behavior: 'Compared', dialect, endpoints: { it: { kind: 'read', model: Parent as never, with: ['children'] } }, models: () => Child as never, columnOptions: { columnTypes } });
      keys = /const childrenKeys: (\S+) =/.exec(source)?.[1];
      return /childrenGraph: (\{[^}]*\})/.exec(site(source))?.[1];
    };
    for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
      expect([compared(dialect, ['INTEGER', 'INTEGER']), compared(dialect, ['BIGINT', 'INTEGER']), compared(dialect, ['UUID', 'TEXT'])]).toEqual([undefined, undefined, undefined]);
      expect(compared(dialect, ['INTEGER', 'DOUBLE'])).toBe('{ compare: ["number"] }');
      expect(compared(dialect, ['BOOLEAN', 'INTEGER'])).toBe('{ compare: ["number"] }');
      expect(compared(dialect, ['INTEGER', 'TEXT'])).toBe('{ compare: ["text"] }');
      expect(compared(dialect, ['NUMERIC', 'INTEGER'])).toBe('{ compare: ["text"] }');
      // A composite key names every column, in the order of the key.
      expect(compared(dialect, ['INTEGER', 'INTEGER'], ['TEXT', 'BIGINT'])).toBe('{ compare: [null,"text"] }');
      expect(keys).toBe('WireValue[][]'); // bc has no type for a tuple of different types
      // PostgreSQL writes a boolean as true / false, the others keep it as 1 / 0.
      expect(compared(dialect, ['BOOLEAN', 'TEXT'])).toBe(`{ compare: ["${dialect === 'postgres' ? 'text' : 'digits'}"] }`);
      // A key that finds no row of a text column is warned of, once for a relation; one that does is not.
      const about = (type: string, i = 0): string[] => [`Parent.children: the key p${i} (${type}) is matched against c${i}, a text column. Rows may not be found, or the read may fail. Declare both with the same type.`];
      expect(warnings(dialect, ['BOOLEAN', 'TEXT'])).toEqual(about('BOOLEAN'));
      expect(warnings(dialect, ['DOUBLE', 'TEXT'])).toEqual(about('DOUBLE'));
      expect(warnings(dialect, ['INTEGER', 'TEXT'])).toEqual(dialect === 'mysql' ? [] : about('INTEGER'));
      expect(warnings(dialect, ['INTEGER', 'INTEGER'], ['INTEGER', 'TEXT'])).toEqual(dialect === 'sqlite' ? about('INTEGER', 1) : []);
      expect(warnings(dialect, ['INTEGER', 'INTEGER'], ['BOOLEAN', 'TEXT'])).toEqual(dialect === 'postgres' ? [] : about('BOOLEAN', 1));
      for (const link of [['TEXT', 'INTEGER'], ['TEXT', 'DOUBLE'], ['TEXT', 'BOOLEAN'], ['INTEGER', 'DOUBLE'], ['INTEGER', 'NUMERIC'], ['UUID', 'TEXT']] as const) expect(warnings(dialect, [...link])).toEqual([]);
    }
    warn.mockRestore();
  });

  it('sends what a statement asks of its connection to its preparation', () => {
    const source = direct('postgres', { renameUserOnB: NAMED_DB_ENDPOINTS.renameUserOnB });
    expect(site(source)).toBe(`{ return: { fields: { lastInsertRowid: { source: 'last_insert_rowid' } }, prepare: { arguments: [{ dialect: 'postgres', write: true, db: "${NAMED_DB}" }] }, keywords: { db: "${NAMED_DB}" } } }`);
  });

  /** What the leaf `name` declares for a language: the text between its braces. */
  const target = (source: string, language: string): string | undefined => new RegExp(`^    ${language}: \\{ (.*) \\},$`, 'm').exec(source)?.[1];

  // @verifies FR-101, FR-102, FR-103, CR-001
  it('each language calls the function of its runtime for the number of rows', () => {
    const byId = [{ column: 'id', op: 'eq', param: 'id' }] as const;
    const callees = (endpoint: EndpointSet[string]): (string | undefined)[] => {
      const source = direct('postgres', { it: endpoint });
      return ['typescript', 'go', 'python', 'php', 'rust'].map((l) => /callee: '(\w+)'/.exec(target(source, l) ?? '')?.[1]);
    };
    expect(callees({ kind: 'read', model: Keyed })).toEqual(['query', 'Query', 'query', 'query', 'query']);
    expect(callees({ kind: 'read', model: Keyed, where: byId })).toEqual(['query', 'QueryRow', 'query', 'queryOptional', 'query_opt']);
    expect(callees({ kind: 'delete', model: Keyed, where: byId })).toEqual(['exec', 'Exec', 'execute', 'exec', 'run']);
    expect(callees({ kind: 'create', model: Keyed, values: [{ column: 'id', param: 'id' }], returning: ['id'] })).toEqual(['query', 'QueryOne', 'query', 'queryOne', 'query_one']);
  });

  it('SQLite calls the synchronous functions of TypeScript', () => {
    const callee = (dialect: 'sqlite' | 'postgres' | 'mysql'): string | undefined => /callee: '(\w+)'/.exec(target(direct(dialect, { usersByIds: EMIT_ENDPOINTS.usersByIds }), 'typescript') ?? '')?.[1];
    expect(['sqlite', 'postgres', 'mysql'].map((d) => callee(d as 'sqlite'))).toEqual(['querySync', 'query', 'query']);
  });

  it('reads the rows of TypeScript by name, and receives those of Go and Rust one at a time', () => {
    const rowsOf = (endpoint: EndpointSet[string]): string[] => {
      const source = direct('postgres', { it: endpoint });
      return ['typescript', 'go', 'python', 'php', 'rust'].map((l) => /(rowAccess: 'name'|rows: 'each')/.exec(target(source, l) ?? '')?.[1] ?? '');
    };
    expect(rowsOf({ kind: 'read', model: Keyed })).toEqual(["rowAccess: 'name'", "rows: 'each'", '', '', "rows: 'each'"]);
    expect(rowsOf({ kind: 'read', model: Keyed, limit: 1 })).toEqual(["rowAccess: 'name'", '', '', '', "rows: 'each'"]);
    expect(rowsOf({ kind: 'delete', model: Keyed, where: [{ column: 'id', op: 'eq', param: 'id' }] })).toEqual(['', '', '', '', '']);
  });

  it('names the functions of PHP and Python that give a value of the column type back as it is', () => {
    const named = (dialect: 'sqlite' | 'postgres' | 'mysql'): string | undefined =>
      /^const phpIdentityReaders = \[(.*)\];$/m.exec(direct(dialect, { usersByIds: EMIT_ENDPOINTS.usersByIds }))?.[1].replaceAll("'", '');
    expect(named('postgres')).toBe('string, optString, int, optInt, pgFloat, optPgFloat, bool, optBool');
    expect(named('mysql')).toBe('string, optString, int, optInt, float, optFloat');
    expect(named('sqlite')).toBe('string, optString, int, optInt, float, optFloat, numeric, optNumeric');
    const read = direct('postgres', { usersByIds: EMIT_ENDPOINTS.usersByIds });
    expect(target(read, 'php')).toContain('optionalReaders: phpOptionalReaders, identityReaders: phpIdentityReaders');
    expect(target(read, 'python')).toContain('optionalReaders: pythonOptionalReaders, identityReaders: pythonIdentityReaders');
    expect(read).toContain("const pythonIdentityReaders = ['to_string', 'opt_string', 'to_int', 'opt_int', 'to_float', 'opt_float', 'to_bool', 'opt_bool', 'to_decimal', 'opt_decimal'];");
    expect(read.match(/identityReaders/g)).toHaveLength(2);
    // A write that returns no rows reads no column.
    expect(target(direct('postgres', { it: { kind: 'delete', model: Keyed, where: [{ column: 'id', op: 'eq', param: 'id' }] } }), 'php')).not.toContain('Readers');
  });

  it('a list is passed to Python and PHP in the form the statement expands', () => {
    const transforms = (dialect: 'sqlite' | 'postgres' | 'mysql', name: string, language: string): string | undefined =>
      /transforms: (\{.*?\})/.exec(target(direct(dialect, { [name]: EMIT_ENDPOINTS[name] }), language) ?? '')?.[1];
    expect(transforms('sqlite', 'usersByIds', 'python')).toBe("{ value0: 'json_array' }");
    expect(transforms('mysql', 'usersByIds', 'php')).toBe("{ value0: 'jsonArray' }");
    expect(transforms('postgres', 'usersByIds', 'python')).toBeUndefined();
    expect(transforms('postgres', 'usersByIds', 'php')).toBe("{ value0: 'pgArray' }");
    // The keys of a composite relation are tuples, which PostgreSQL expands from JSON too.
    const composite = direct('postgres', { tenantUsersWithPosts: EMIT_ENDPOINTS.tenantUsersWithPosts });
    expect(composite).toContain("transforms: { value0: 'json_array' }");
    expect(composite).toContain("transforms: { value0: 'jsonArray' }");
  });

  it('passes the limit of a relation as arguments, and whether a query writes and the database as keywords', () => {
    const args = (source: string): string[] => [...site(source).matchAll(/[ ,]arguments: (\[[^\]{]*\])/g)].map((m) => m[1]);
    const keywords = (source: string): string[] => [...site(source).matchAll(/keywords: (\{[^}]*\})/g)].map((m) => m[1]);
    setLimitConfig({ hasManyHardLimit: 5 });
    try {
      const limited = direct('postgres', { it: { kind: 'read', model: NamedUser, with: ['notes'] } });
      expect(args(limited)).toEqual(['[5, "keyed_named", "notes"]']);
      expect(keywords(limited)).toEqual([`{ db: "${NAMED_DB}" }`, `{ db: "${NAMED_DB}" }`]);
      const leaf = limited.slice(0, limited.indexOf('static async it_notes('));
      const notes = (language: string): string | undefined => target(leaf.slice(leaf.lastIndexOf('@leaf')), language);
      expect(notes('python')).toContain("many: 'check_limit'");
      expect(notes('python')).toContain("arguments: ['text', { role: 'pack', items: ['value0'] }, { role: 'fields' }, { role: 'options' }]");
      expect(notes('php')).toContain("callee: 'queryRelation'");
      expect(notes('php')).toContain("arguments: ['text', { role: 'pack', items: ['value0'] }, { role: 'fields' }, { role: 'constants' }, { role: 'options' }]");
      // The model's name is optional there
      expect(notes('rust')).toContain("callee: 'query_relation', arguments: ['text', { role: 'options', type: 'Options', base: 'READ', fields: ['write', 'db'] }, { role: 'fields' }, { role: 'pack', items: ['value0'] }, { role: 'constants', optional: [1] }]");
    } finally {
      resetLimitConfig();
    }
    const returning = direct('postgres', { it: { kind: 'create', model: Keyed, values: [{ column: 'id', param: 'id' }], returning: ['id'] } });
    expect([args(returning), keywords(returning)]).toEqual([[], ['{ write: true }']]);
    expect(keywords(direct('postgres', { usersOnB: NAMED_DB_ENDPOINTS.usersOnB }))).toEqual([`{ db: "${NAMED_DB}" }`]);
    // A write without rows is one by the function it calls
    expect(keywords(direct('postgres', { renameUserOnB: NAMED_DB_ENDPOINTS.renameUserOnB }))).toEqual([`{ db: "${NAMED_DB}" }`]);
    expect(keywords(direct('postgres', { renameUser: EMIT_ENDPOINTS.renameUser }))).toEqual([]);
  });

  it("Go's options say what a statement asks, and a statement that asks nothing has none", () => {
    const go = (source: string): string => target(source, 'go') ?? '';
    const plain = direct('postgres', { it: { kind: 'read', model: Keyed } });
    expect(go(plain)).toContain("arguments: [{ role: 'context' }, null, 'text', { role: 'fields' }]");
    const returning = direct('postgres', { it: { kind: 'create', model: Keyed, values: [{ column: 'id', param: 'id' }], returning: ['id'] } });
    expect(returning).toContain('options: { Write: boolean }');
    expect(returning).toContain('{ Write: true });');
    expect(go(returning)).toContain("arguments: [{ role: 'context' }, 'options', 'text', { role: 'fields' }, 'value0']");
    expect(direct('postgres', { usersOnB: NAMED_DB_ENDPOINTS.usersOnB })).toContain(`{ DB: "${NAMED_DB}" });`);
    // The records of a batch are written as JSON by the type of each column
    const records = direct('sqlite', { createComments: EMIT_ENDPOINTS.createComments });
    expect(target(records, 'go')).toContain("transforms: { value0: { callee: 'JSONRows', writerType: 'JSONRow', writers: { string: 'Text'");
    expect(target(records, 'rust')).toContain("transforms: { value0: { callee: 'json_rows', writers: { string: 'text'");
    expect(target(direct('postgres', { createComments: EMIT_ENDPOINTS.createComments }), 'go')).toContain("callee: 'Exec'");
  });

  it('optional predicates: every one is passed with whether this call skips it', () => {
    const source = direct('sqlite', { feed: EMIT_ENDPOINTS.feed });
    const frags = '[{ skipped: title === null, sql: "title LIKE ?", params: [title] }, { skipped: minId === null, sql: "id >= ?", params: [minId] }]';
    expect(source).toContain(`{ frags: ${frags}, lead: "AND", tail: " ORDER BY id ASC", tailParams: [] }, ${frags}, "AND", " ORDER BY id ASC", []`);
    expect(target(source, 'typescript')).toContain("callee: 'queryWhereSync', prepare: { callee: 'statement', inputs: ['text'] }, arguments: [{ role: 'prepared' }, 'params', 'where']");
    for (const language of ['python', 'php', 'rust']) expect(target(source, language)).toMatch(/ arguments: \[\{ role: 'assembled', part: 0 \}.*\{ role: 'assembled', part: 1 \}/);
    expect(target(source, 'python')).toContain("assemble: { callee: 'dynamic_where', arguments: ['text', 'params', 'frags', 'lead', 'tail', 'tailParams']");
    expect(target(source, 'php')).toContain("assemble: { callee: 'where', arguments: ['text', 'params', 'lead', 'frags', 'tail', 'tailParams']");
    expect(target(source, 'go')).toContain("'options.Where.Predicates': 'Predicate'");
    expect(target(source, 'rust')).toContain("assemble: { callee: 'dynamic_where', arguments: ['text', 'params', 'frags', 'lead', 'tail', 'tailParams']");
  });

  it('MySQL takes the fractions of a list as texts, and Python its wide integers, in the statements that bind some', () => {
    const forms = (dialect: 'sqlite' | 'postgres' | 'mysql', idType: string, endpoint: object): string[] => {
      const { source } = emitBehaviorModule({ behavior: 'Fractions', dialect, endpoints: { it: { model: Post, ...endpoint } } as unknown as EndpointSet, models: emitModels, columnOptions: { columnTypes: { id: idType } } });
      const encoders = ['python', 'php'].map((l) => /(?:transforms: \{ value0|listTransform): '(\w+)'/.exec(target(source, l) ?? '')?.[1] ?? '');
      return [...encoders, ...['go', 'rust'].map((l) => /writers: \{.*? float: '(\w+)'/.exec(target(source, l) ?? '')?.[1] ?? '')];
    };
    const write = { kind: 'createMany', columns: ['id', 'title'], param: 'rows' };
    expect(forms('mysql', 'DOUBLE', write)).toEqual(['json_array_numbers', 'jsonArrayFractions', 'FloatText', 'float_text']);
    expect(forms('mysql', 'INTEGER', write)).toEqual(['json_array_numbers', 'jsonArray', 'Float', 'float']);
    expect(forms('mysql', 'TEXT', write)).toEqual(['json_array', 'jsonArray', 'Float', 'float']);
    expect(forms('sqlite', 'DOUBLE', write)).toEqual(['json_array', 'jsonArray', 'Float', 'float']);
    for (const optional of [true, false]) {
      const read = { kind: 'read', where: [{ kind: 'in', column: 'id', param: 'ids', optional }] };
      expect(forms('mysql', 'DOUBLE', read)).toEqual(['json_array_numbers', 'jsonArrayFractions', '', '']);
      expect(forms('mysql', 'INTEGER', read)).toEqual(['json_array_numbers', 'jsonArray', '', '']);
      expect(forms('postgres', 'DOUBLE', read)).toEqual(['', 'pgArray', '', '']);
    }
  });

  it('names, for Python and PHP, how a list among the values of a read with optional predicates is encoded', () => {
    const read = (dialect: 'sqlite' | 'postgres', optional: boolean): string =>
      direct(dialect, { it: { kind: 'read', model: Post, where: [{ kind: 'in', column: 'id', param: 'ids', optional }, { column: 'title', op: 'eq', param: 'title', optional: true }] } } as unknown as EndpointSet);
    const encoder = (source: string, language: string): string | undefined => /listTransform: '(\w+)'/.exec(target(source, language) ?? '')?.[1];
    for (const optional of [true, false]) {
      expect([encoder(read('sqlite', optional), 'python'), encoder(read('sqlite', optional), 'php')]).toEqual(['json_array', 'jsonArray']);
      expect([encoder(read('postgres', optional), 'python'), encoder(read('postgres', optional), 'php')]).toEqual([undefined, 'pgArray']);
    }
    expect(encoder(direct('sqlite', { feed: EMIT_ENDPOINTS.feed }), 'python')).toBeUndefined();
  });

  it('imports the types it uses, and no other', () => {
    expect(direct('postgres', { removeUser: EMIT_ENDPOINTS.removeUser })).toContain("import { behavior, leaf, type Int } from 'behavior-contracts';");
  });

  it('names the Go runtime by the module path of go.mod', () => {
    const module = /^module (\S+)$/m.exec(readFileSync(new URL('../../go/go.mod', import.meta.url), 'utf8'))![1];
    expect(target(direct('sqlite', { usersByIds: EMIT_ENDPOINTS.usersByIds }), 'go')).toContain(`module: '${module}/litedbmodel_runtime'`);
  });
});
