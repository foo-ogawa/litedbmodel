/**
 * The constants a declaration carries — a relation's `where`, a model's `filter`, the params of a view — in the module
 * `bc generate` writes: each is bound as the value it is, whatever its type.
 */
import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ColumnsOf } from '../../src';
import { column, hasMany, model } from '../../src/decorators';
import { SqlRuntime, contextForDriver, emitBehaviorModule, type DialectName, type EndpointSet } from '../../src/scp';
import type { ModelClassLike } from '../../src/scp/decorator-adapter';

const ROOT = resolve(__dirname, '../..');
const AT = new Date('2026-01-02T03:04:05.678Z');

@model('const_events', { filter: () => [[Event.at, AT], [Event.kind, ['x', 'y']]] })
class Event {
  declare static at: ColumnsOf<Event>['at'];
  declare static kind: ColumnsOf<Event>['kind'];
  declare static owner_id: ColumnsOf<Event>['owner_id'];
  @column.number({ primaryKey: true }) id?: number;
  @column.number() owner_id?: number;
  @column.datetime() at?: string;
  @column.text() kind?: string;
}

@model('const_owners')
class Owner {
  declare static id: ColumnsOf<Owner>['id'];
  @column.number({ primaryKey: true }) id?: number;
  @hasMany(() => [Owner.id, Event.owner_id], { where: () => [[Event.at, AT], [Event.kind, ['x']]] })
  declare events: Promise<Event[]>;
}

@model('derived')
class View {
  @column.text() a?: string;
}

const view = (sql: string, ...params: unknown[]): EndpointSet[string] => ({ kind: 'read', model: View, view: { query: { sql, params } } });
const COMMON: EndpointSet = {
  filtered: { kind: 'read', model: Event },
  related: { kind: 'read', model: Owner, with: ['events'] },
  viewed: view('SELECT ? AS a', AT),
  viewedJson: view('SELECT ? AS a', { n: 1 }),
};
const LISTS: EndpointSet = {
  anyText: view("SELECT 'found' AS a WHERE 'b' = ANY(?)", ['a', 'b']),
  anyInt: view("SELECT 'found' AS a WHERE 2 = ANY(?)", [1, 2n]),
  anyFraction: view("SELECT 'found' AS a WHERE 1.5 = ANY(?)", [1, 1.5]),
  none: view("SELECT 'found' AS a WHERE 2 = ANY(?)", []),
  anyTime: view("SELECT 'found' AS a WHERE '2026-01-02' = ANY(?)", [AT]),
};

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(ROOT, '.emit-constants-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function generate(dialect: DialectName, endpoints: EndpointSet): string {
  const [authored, out] = [join(dir, `${dialect}.authored.ts`), join(dir, `${dialect}.generated.ts`)];
  const models = (name: string): ModelClassLike => ({ Event, Owner, View })[name] as unknown as ModelClassLike;
  writeFileSync(authored, emitBehaviorModule({ behavior: 'Constants', dialect, endpoints, models }).source);
  execFileSync(
    join(ROOT, 'node_modules/.bin/bc'),
    ['generate', '--lang', 'typescript-typed', '--runtime-import', 'behavior-contracts/runtime', '--from', authored, '--behavior', 'Constants', '--out', out],
    { cwd: ROOT, stdio: 'pipe' },
  );
  return out;
}

it('sqlite: finds the rows a constant date and a constant list name', async () => {
  const { bind } = (await import(generate('sqlite', COMMON))) as { bind(rt: SqlRuntime): Record<string, () => Record<string, unknown>[]> };
  const db = new Database(':memory:');
  db.exec('CREATE TABLE const_owners (id INTEGER PRIMARY KEY); INSERT INTO const_owners VALUES (1)');
  db.exec('CREATE TABLE const_events (id INTEGER PRIMARY KEY, owner_id INTEGER, at TEXT, kind TEXT)');
  db.exec(`INSERT INTO const_events VALUES (1, 1, '${AT.toISOString()}', 'x'), (2, 1, '${AT.toISOString()}', 'y'), (3, 1, '${AT.toISOString()}', 'z'), (4, 1, '2026-01-01', 'x')`);
  const read = bind(new SqlRuntime({ exec: contextForDriver(db), dialect: 'sqlite' }));
  expect(read.filtered().map((row) => row.id)).toEqual([1n, 2n]);
  expect((read.related()[0].events as { id: bigint }[]).map((row) => row.id)).toEqual([1n]);
  expect(read.viewed()).toEqual([{ a: AT.toISOString() }]);
  expect(read.viewedJson()).toEqual([{ a: '{"n":1}' }]);
  db.close();
});

it.each(['postgres', 'mysql'] as const)('%s: a constant date and a constant list are bound', (dialect) => {
  const source = readFileSync(generate(dialect, { ...COMMON, ...(dialect === 'postgres' ? LISTS : {}) }), 'utf8');
  expect(source).toContain(`["${AT.toISOString()}"]`);
  if (dialect === 'postgres') {
    for (const list of ['["a", "b"]', '[1n, 2n]', '[1n, 1.5]', '[]', `["${AT.toISOString()}"]`]) expect(source).toContain(`[${list}]`);
  }
});
