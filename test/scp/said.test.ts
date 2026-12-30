/** What a declaration says is asked at every call: the generated code gives the rows the method gives, whatever changed since. */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors, Middleware, type DBConfig } from '../../src';
import { lowerBehaviors } from '../../src/scp/emit';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';
import * as M from './said-models';

const ROOT = resolve(__dirname, '../..');
const source = resolve(__dirname, 'said-models.ts');
const leafImport = resolve(ROOT, 'src/scp/leaf-transport.js');
const LANGUAGES = ['go', 'python', 'php', 'rust'] as const;
const DIALECTS = ['sqlite', 'postgres', 'mysql'] as const;

const inFilter = (column: string): string => `take it out of the filter, and write [${column}, group] in the conditions of each find, count, update and delete, with 'group' an argument of the method; a relation to the model is then read without it: read its rows by a find with the condition`;
const find = "read its rows in a method that takes 'group': Post.find([[Post.group_id, group], [Post.author_id, ids]])";

/** Each method that is not generated, what it says that may change, and what is written instead. */
const REFUSED: Readonly<Record<string, readonly [string, string]>> = {
  bySetting: ["'UserModel.bySetting.where'", `take it out of the relation, and ${find}`],
  byTeam: ["'TeamModel.posts.where'", `take it out of the relation, and ${find}; or, where 'Team.group_id' of the parent has the value, write the column in the key of the relation (() => [[Team.group_id, Post.group_id], [Team.id, Post.author_id]])`],
  byStore: ["'UserModel.byStore.where'", 'take the condition out of the declaration, and write it where the method reads or writes, with an argument'],
  ordered: ["'UserModel.ordered.order'", "write a method for each 'order' there is"],
  owned: ["'OwnedModel.filter'", inFilter('Owned.group_id')],
  filtered: ["'OwnedModel.filter'", inFilter('Owned.group_id')],
  counted: ["'OwnedModel.filter'", inFilter('Owned.group_id')],
  stored: ["'StoredModel.filter'", inFilter('Stored.group_id')],
  byGetter: ["'GetterModel.filter'", inFilter('Getter.group_id')],
  inherited: ["'InheritingModel.filter'", inFilter('Owned.group_id')],
  sorted: ["'OrderedModel.order'", "write a method for each 'order' there is"],
  renamed: ["'OwnedModel.filter'", inFilter('Owned.group_id')],
  removed: ["'OwnedModel.filter'", inFilter('Owned.group_id')],
};

// @verifies(go) GEN-19-1, FR-014-03, FR-026-04, FR-030-09, FR-035-05
// @verifies(python) GEN-19-1, FR-014-03, FR-026-04, FR-030-09, FR-035-05
// @verifies(php) GEN-19-1, FR-014-03, FR-026-04, FR-030-09, FR-035-05
// @verifies(rust) GEN-19-1, FR-014-03, FR-026-04, FR-030-09, FR-035-05
describe.each(LANGUAGES)('%s: a declaration that reads what may change', (language) => {
  it.each(DIALECTS)('is refused on %s, with its place and what to write', async (dialect) => {
    const message = await lowerBehaviors({ source, behavior: 'Changing', dialect, language, leafImport }).then(() => '', (e: Error) => e.message);
    for (const [method, [said, instead]] of Object.entries(REFUSED)) {
      const why = new RegExp(`said-models\\.ts:\\d+:\\d+ Changing\\.${method} \\((.*?)\\): (.*)`).exec(message);
      expect(why?.[1], method).toBe(said);
      expect(why?.[2], method).toContain(` is not a literal, and the generated code would keep the value it has now: ${instead}, or declare it so that nothing can change it`);
    }
    for (const method of ['mine', 'inBody']) expect(message, method).toMatch(new RegExp(`Changing\\.${method}: 'current\\.group' is not a literal, .* pass it as an argument`));
  });

  it.each(DIALECTS)('is generated on %s where no method uses it', async (dialect) => {
    const { source: text } = await lowerBehaviors({ source, behavior: 'Steady', dialect, language, leafImport });
    expect(text).toContain('"live"');
    expect(text).toContain('ORDER BY id DESC');
  });
});

const DATABASES: readonly (readonly [(typeof DIALECTS)[number], DBConfig])[] = [
  ['sqlite', { driver: 'sqlite', database: ':memory:' }],
  ...(skipIntegrationTests ? [] : [['postgres', pgConfig], ['mysql', mysqlConfig]] as const),
];
/** Asked for at each read, in the generated code. */
const NOW: Record<string, readonly unknown[]> = { filtered: [], one: [1n], counted: ['live'], varying: ['none'], bySetting: [], byStore: [], owned: [] };

// @verifies(ts) GEN-19-1, GEN-8-01, FR-014-03, FR-026-04, FR-030-09
describe.each(DATABASES)('typescript on %s: the generated code, after what a declaration reads has changed', (dialect, config) => {
  type Method = (...args: unknown[]) => Promise<unknown>;
  const mixed = M.Mixed as unknown as Record<string, Method>;
  const names = [...Object.keys(NOW), 'live', 'sorted', 'renamed'];
  const written: Record<string, Method> = Object.fromEntries(names.map((name) => [name, mixed[name]]));
  const warned: string[] = [];
  /** The methods that ran as they are written. */
  const asWritten: string[] = [];
  /** The ids of what a method gives, with those of the relation it read. */
  const idsOf = async (name: string, method: Method, args = NOW[name]): Promise<unknown> => {
    const given = await M.store.run({ group: M.current.group }, () => method.apply(M.Mixed, [...args]));
    const ids = (rows: unknown): unknown => (Array.isArray(rows) ? rows.map((r: { id: bigint }) => r.id) : ((rows as { id: bigint } | null)?.id ?? null));
    return typeof given === 'number' ? given : ['live', 'bySetting', 'byStore', 'owned'].includes(name) ? Promise.all((given as Record<string, Promise<unknown>>[]).map(async (u) => ids(await u[name]))) : ids(given);
  };

  beforeAll(async () => {
    DBModel.setConfig(config);
    const warn = vi.spyOn(console, 'warn').mockImplementation((text: string) => void warned.push(text));
    const out = resolve(ROOT, `conformance/.generated/said/mixed-${dialect}.ts`);
    mkdirSync(dirname(out), { recursive: true });
    await generateBehaviors({ source, behavior: 'Mixed', dialect, lang: 'typescript', out, leafImport, runtimeImport: resolve(ROOT, 'src/index.js') });
    warn.mockRestore();
    for (const name of Object.keys(NOW)) mixed[name] = (...args) => (asWritten.push(name), written[name].apply(M.Mixed, args));
    // Another value than when it was generated: the start does not depend on it.
    M.current.group = 7n;
    await import(out);
    M.current.group = 1n;
    await Middleware.run(async () => {
      for (const table of ['said_users', 'said_posts']) await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
      await DBModel.execute('CREATE TABLE said_users (id BIGINT PRIMARY KEY)');
      await DBModel.execute('CREATE TABLE said_posts (id BIGINT PRIMARY KEY, author_id BIGINT, group_id BIGINT, status TEXT)');
      await DBModel.execute('INSERT INTO said_users VALUES (1)');
      await DBModel.execute("INSERT INTO said_posts VALUES (1, 1, 1, 'live'), (2, 1, 2, 'live'), (3, 1, 1, 'old'), (4, 1, 2, 'live')");
    });
  }, 60_000);
  afterEach(() => void Object.assign(M.current, { group: 1n, desc: false }));
  afterAll(async () => {
    Object.assign(M.Mixed, written);
    await closeAllPools();
  });

  it.each(Object.keys(NOW))('%s gives the rows of the call', async (name) => {
    const seen = new Set<string>();
    for (const [group, desc] of [[1n, false], [2n, false], [2n, true], [0n, false], [1n, false], [9n, false]] as const) {
      Object.assign(M.current, { group, desc });
      const got = await Middleware.run(() => idsOf(name, mixed[name]));
      expect(asWritten, 'it is the generated code that runs').toEqual([]);
      expect(got, `${group} ${desc}`).toEqual(await Middleware.run(() => idsOf(name, written[name])));
      seen.add(JSON.stringify(got, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)));
    }
    expect(seen.size).toBeGreaterThan(1); // the value matters
  });

  it('a condition of the call stays with it, in its place', async () => {
    M.current.group = 2n;
    expect(await Middleware.run(() => idsOf('filtered', mixed.filtered, ['live']))).toEqual([2n, 4n]);
    expect(await Middleware.run(() => idsOf('filtered', mixed.filtered, ['old']))).toEqual([]);
  });

  it('asks a model once for each statement', async () => {
    let asked = 0;
    const real = M.current;
    const group = Object.getOwnPropertyDescriptor(real, 'group')!;
    Object.defineProperty(real, 'group', { configurable: true, get: () => (asked++, 1n) });
    try {
      await Middleware.run(() => mixed.filtered());
    } finally {
      Object.defineProperty(real, 'group', group);
    }
    expect(asked).toBe(1);
  });

  it('leaves a method that orders by it, or writes, as it is, and says why', async () => {
    expect(warned.map((w) => /^generateBehaviors: (Mixed\.\w+) is not generated, and runs as it is: .*said-models\.ts:\d+:\d+ \1 \('(.*?)'\)/.exec(w)?.slice(1))).toEqual([['Mixed.sorted', 'OrderedModel.order'], ['Mixed.renamed', 'OwnedModel.filter']]);
    expect([mixed.sorted, mixed.renamed]).toEqual([written.sorted, written.renamed]);
  });

  it('generates the methods that take nothing of it', async () => {
    expect(mixed.live).not.toBe(written.live);
    expect(await Middleware.run(() => idsOf('live', mixed.live, []))).toEqual([[1n, 2n, 4n]]);
  });
});

// REL-8: a row of another language reads its relations when they are used, whatever the method is
it('python on sqlite: a relation that cannot be generated has no method, and is named', async () => {
  const warned: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((text: string) => void warned.push(text));
  await generateBehaviors({ source, behavior: 'Steady', dialect: 'sqlite', lang: 'python', out: resolve(ROOT, 'conformance/.generated/said/steady.py'), leafImport });
  warn.mockRestore();
  expect(warned.map((w) => /^generateBehaviors: Steady: a row has no method for the relation UserModel\.(\w+): ./.exec(w)?.[1])).toEqual(['bySetting', 'byStore', 'ordered', 'owned']);
  const rows = readFileSync(resolve(ROOT, 'conformance/.generated/said/_steady_rows.py'), 'utf8');
  expect([...rows.matchAll(/^    def (\w+)\(self\)/gm)].map((m) => m[1])).toEqual(['live']);
}, 60_000);
