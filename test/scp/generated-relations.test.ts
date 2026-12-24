/**
 * The module `bc generate` writes for a declared read with relations, run on SQLite: which statements it sends when the
 * parents have no keys, how it is called, and what it takes from the runtime.
 */
import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  contextForDriver, createMiddleware, emitBehaviorModule, use, withAmbientContext, withMiddlewareScope, type EndpointSet,
} from '../../src/scp';
import { EMIT_COLUMN_OPTIONS, Post, User, emitModels } from './emit-models';

const ROOT = resolve(__dirname, '../..');
const ENDPOINTS: EndpointSet = {
  postsWithAuthor: { kind: 'read', model: Post, order: 'id ASC', with: ['author'] },
  usersWithPosts: { kind: 'read', model: User, order: 'id ASC', with: [{ name: 'posts', with: ['comments'] }] },
};

interface Generated {
  postsWithAuthor(): { id: bigint; author: unknown }[];
}

let dir: string;
let source: string;
let generated: Generated;

beforeAll(async () => {
  dir = mkdtempSync(join(ROOT, '.emit-relations-'));
  const authored = join(dir, 'authored.ts');
  const out = join(dir, 'generated.ts');
  writeFileSync(authored, emitBehaviorModule({ behavior: 'Relations', dialect: 'sqlite', endpoints: ENDPOINTS, models: emitModels, columnOptions: EMIT_COLUMN_OPTIONS }).source);
  execFileSync(
    join(ROOT, 'node_modules/.bin/bc'),
    ['generate', '--lang', 'typescript-typed', '--runtime-import', 'behavior-contracts/runtime', '--from', authored, '--behavior', 'Relations', '--out', out],
    { cwd: ROOT, stdio: 'pipe' },
  );
  source = readFileSync(out, 'utf8');
  generated = (await import(out)) as Generated;
}, 120_000);

afterAll(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

describe('generated relation reads', () => {
  // @verifies FR-105, FR-504
  it('parents whose keys are all NULL send only their own statement, from a synchronous call on SQLite', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE e2e_users (id INTEGER PRIMARY KEY, name TEXT)');
    db.exec('CREATE TABLE e2e_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT)');
    db.exec("INSERT INTO e2e_posts VALUES (10, NULL, 'a'), (11, NULL, 'b')");
    const ctx = contextForDriver(db);
    const sent: string[] = [];
    const read = () => withMiddlewareScope(() => {
      use(createMiddleware({ execute: function (next, sql, params) { sent.push(sql); return next(sql, params); } }));
      return withAmbientContext(ctx, () => generated.postsWithAuthor());
    });

    const rows = read();
    expect(rows).not.toBeInstanceOf(Promise);
    expect(rows.map((r) => r.author)).toEqual([null, null]);
    expect(sent).toHaveLength(1);

    // The control: with a key, the statement of the relation is sent too.
    db.exec("INSERT INTO e2e_users VALUES (1, 'Ada'); UPDATE e2e_posts SET author_id = 1 WHERE id = 11");
    sent.length = 0;
    expect(read().map((r) => r.author !== null)).toEqual([false, true]);
    expect(sent).toHaveLength(2);
    db.close();
  });

  // @verifies CR-002
  it('groups the children and builds the typed rows itself, taking only statements and value readers from the runtime', () => {
    const lib = /import \* as (\w+) from ['"]litedbmodel\/scp['"]/.exec(source)![1];
    const used = [...new Set([...source.matchAll(new RegExp(`\\b${lib}\\.(\\w+)\\b`, 'g'))].map((m) => m[1]))];
    expect(used).toEqual(expect.arrayContaining(['statement', 'querySync']));
    for (const name of used) expect(name).toMatch(/^(statement|querySync|(opt)?([Ii]nt|[Ss]tring|[Ff]loat|[Bb]ool)\w*)$/);
    expect(source).toMatch(/new Map</);
    expect(source).toMatch(/\.posts\.push\(/);
  });
});
