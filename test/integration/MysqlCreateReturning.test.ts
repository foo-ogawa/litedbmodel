/** MySQL: `create` / `createMany` with `returning` report the primary keys of the rows they wrote. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, model } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

const Base = DBModel.createDBBase(mysqlConfig);

@model('mcr_numbered')
class NumberedModel extends Base {
  @column.number({ primaryKey: true }) uid?: number;
  @column() code?: string;
}
const Numbered = NumberedModel as typeof NumberedModel & ColumnsOf<NumberedModel>;

@model('mcr_named')
class NamedModel extends Base {
  @column({ primaryKey: true }) code?: string;
  @column() label?: string;
}
const Named = NamedModel as typeof NamedModel & ColumnsOf<NamedModel>;

@model('mcr_line')
class LineModel extends Base {
  @column.number({ primaryKey: true }) shop?: number;
  @column.number({ primaryKey: true }) line?: number;
  @column() code?: string;
}
const Line = LineModel as typeof LineModel & ColumnsOf<LineModel>;

describe.skipIf(skipIntegrationTests)('MySQL create returning', () => {
  const tables = ['mcr_numbered', 'mcr_named', 'mcr_line'];
  const drop = async () => { for (const t of tables) await Base.execute(`DROP TABLE IF EXISTS ${t}`); };
  beforeAll(async () => {
    await drop();
    await Base.execute('CREATE TABLE mcr_numbered (uid INT AUTO_INCREMENT PRIMARY KEY, code VARCHAR(20) UNIQUE)');
    await Base.execute('CREATE TABLE mcr_named (code VARCHAR(20) PRIMARY KEY, label VARCHAR(20))');
    await Base.execute('CREATE TABLE mcr_line (shop INT, line INT AUTO_INCREMENT, code VARCHAR(20), PRIMARY KEY (shop, line), KEY (line))');
  });
  beforeEach(async () => { for (const t of tables) await Base.execute(`TRUNCATE ${t}`); });
  afterAll(async () => { await drop(); await closeAllPools(); });
  const pks = (r: { values: unknown[][] } | null) => r!.values.map((v) => v.map((x) => (typeof x === 'string' ? x : Number(x))));

  it('an AUTO_INCREMENT key that is not named id', async () => {
    await Base.transaction(async () => {
      expect(pks(await Numbered.create([[Numbered.code, 'a']], { returning: true }))).toEqual([[1]]);
      expect(pks(await Numbered.createMany(['b', 'c'].map((c) => [[Numbered.code, c]]), { returning: true }))).toEqual([[2], [3]]);
    });
  });

  it('a key the caller chooses', async () => {
    await Base.transaction(async () => {
      expect(pks(await Numbered.create([[Numbered.uid, 7], [Numbered.code, 'a']], { returning: true }))).toEqual([[7]]);
      expect(pks(await Named.create([[Named.code, 'x']], { returning: true }))).toEqual([['x']]);
      expect(pks(await Named.createMany(['y', 'z'].map((c) => [[Named.code, c]]), { returning: true }))).toEqual([['y'], ['z']]);
    });
  });

  it('a composite key with a generated part', async () => {
    const result = await Base.transaction(() => Line.createMany(['a', 'b'].map((c) => [[Line.shop, 5], [Line.code, c]]), { returning: true }));
    expect(pks(result)).toEqual([[5, 1], [5, 2]]);
  });

  it('with onConflictIgnore, the rows that were not skipped', async () => {
    await Base.transaction(async () => {
      await Named.create([[Named.code, 'x'], [Named.label, 'old']]);
      const named = await Named.createMany(['w', 'x', 'y'].map((c) => [[Named.code, c], [Named.label, 'new']]), { onConflict: Named.code, onConflictIgnore: true, returning: true });
      expect(pks(named)).toEqual([['w'], ['y']]);
      await Numbered.create([[Numbered.code, 'x']]);
      const numbered = await Numbered.createMany(['w', 'x', 'y'].map((c) => [[Numbered.code, c]]), { onConflict: Numbered.code, onConflictIgnore: true, returning: true });
      const written = await Numbered.find([[Numbered.code, ['w', 'y']]], { order: 'uid' });
      expect(pks(numbered)).toEqual(written.map((r) => [r.uid]));
    });
    expect((await Named.findOne([[Named.code, 'x']]))!.label).toBe('old');
  });

  it('a RETURNING written by hand still reads the id range', async () => {
    await Base.execute('ALTER TABLE mcr_numbered RENAME COLUMN uid TO id');
    try {
      const { rows } = await Base.execute("INSERT INTO mcr_numbered (code) VALUES ('a'), ('b') RETURNING code");
      expect(rows.map((r) => r.code)).toEqual(['a', 'b']);
    } finally {
      await Base.execute('ALTER TABLE mcr_numbered RENAME COLUMN id TO uid');
    }
  });
});
