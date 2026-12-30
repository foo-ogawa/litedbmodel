/**
 * A list of a condition written as a text finds, changes and removes the rows of its values by the generated code as by `DBModel`, also
 * where the text names more than the column: a value of many digits is not one that is near it.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { Middleware } from '../../src';
import { boundAndDirect } from '../helpers/bound';
import { NamedListsRepo } from './authored/named-lists-repo';

const NEAR = '12345678901234567890';
const PRICES = [[[`${NEAR}.0000000001`, '1']], [[`${NEAR}.0000000001`]], [['1', '1.5']], [[]], [[`${NEAR}.0000000003`, '7']]];
const WHOLES = [[['9007199254740993', '1']], [['9007199254740993']], [[]]];
const TIMES = [[[new Date(2026, 5, 1, 12), new Date(2026, 5, 2, 12)]], [[new Date(2026, 5, 1, 12)]], [[]]];

// @verifies SQL-2, COL-3, COND-3, COND-10
describe.each(['postgres', 'mysql'] as const)('a list of a text that names more than its column (%s)', (dialect) => {
  const at = dialect === 'mysql' ? 'DATETIME(3)' : 'TIMESTAMPTZ';
  const { methods, seed } = boundAndDirect({
    source: 'test/integration/authored/named-lists-repo.ts',
    behavior: 'NamedListsRepo',
    target: NamedListsRepo,
    tables: ['nl_rows', 'nl_others'],
    schema: () => [
      'DROP TABLE IF EXISTS nl_rows',
      `CREATE TABLE nl_rows (id BIGINT PRIMARY KEY, code VARCHAR(20), price DECIMAL(40,10), n BIGINT, at ${at})`,
      `INSERT INTO nl_rows VALUES (1, 'a', 0, 0, NULL), (2, 'b', 1, 1, '2026-06-01 12:00:00'), (3, 'c', NULL, NULL, '2026-06-02 12:00:00'), (4, 'd', ${NEAR}.0000000001, 9007199254740993, '2026-06-01 12:00:00.4'), (5, 'e', ${NEAR}.0000000002, 9007199254740992, NULL), (6, 'f', ${NEAR}, 9007199254740994, NULL)`,
      'DROP TABLE IF EXISTS nl_others',
      `CREATE TABLE nl_others AS SELECT id, CAST(1 AS ${dialect === 'mysql' ? 'SIGNED' : 'BIGINT'}) AS row_id, price FROM nl_rows`,
    ],
    calls: {
      findAfter: PRICES,
      renameAfter: PRICES,
      removeAfter: PRICES,
      findAfterNot: PRICES,
      renameAfterNot: PRICES,
      removeAfterNot: PRICES,
      findAny: PRICES,
      renameAny: PRICES,
      removeAny: PRICES,
      findAnyNot: PRICES,
      renameAnyNot: PRICES,
      removeAnyNot: PRICES,
      findAnyAfter: PRICES,
      renameAnyAfter: PRICES,
      removeAnyAfter: PRICES,
      findUpper: PRICES,
      renameUpper: PRICES,
      removeUpper: PRICES,
      findUpperAfter: PRICES,
      renameUpperAfter: PRICES,
      removeUpperAfter: PRICES,
      findAnyUpper: PRICES,
      renameAnyUpper: PRICES,
      removeAnyUpper: PRICES,
      findAlone: PRICES,
      renameAlone: PRICES,
      removeAlone: PRICES,
      findBefore: PRICES,
      renameBefore: PRICES,
      removeBefore: PRICES,
      findTagged: PRICES,
      renameTagged: PRICES,
      removeTagged: PRICES,
      findTaggedNot: PRICES,
      renameTaggedNot: PRICES,
      removeTaggedNot: PRICES,
      findTaggedOther: PRICES,
      renameTaggedOther: PRICES,
      removeTaggedOther: PRICES,
      findTaggedColumn: PRICES,
      renameTaggedColumn: PRICES,
      removeTaggedColumn: PRICES,
      findAnyTagged: PRICES,
      renameAnyTagged: PRICES,
      removeAnyTagged: PRICES,
      findWhole: WHOLES,
      renameWhole: WHOLES,
      removeWhole: WHOLES,
      findAnyWhole: WHOLES,
      renameAnyWhole: WHOLES,
      removeAnyWhole: WHOLES,
      findAnyWholeNot: WHOLES,
      renameAnyWholeNot: WHOLES,
      removeAnyWholeNot: WHOLES,
      findAloneWhole: WHOLES,
      renameAloneWhole: WHOLES,
      removeAloneWhole: WHOLES,
      findTaggedWhole: WHOLES,
      renameTaggedWhole: WHOLES,
      removeTaggedWhole: WHOLES,
      findTime: TIMES,
      renameTime: TIMES,
      removeTime: TIMES,
      findAnyTime: TIMES,
      renameAnyTime: TIMES,
      removeAnyTime: TIMES,
      findTaggedTime: TIMES,
      renameTaggedTime: TIMES,
      removeTaggedTime: TIMES,
      findWithin: PRICES,
      renameWithin: PRICES,
      removeWithin: PRICES,
      findExists: PRICES,
      renameExists: PRICES,
      removeExists: PRICES,
      findAlias: PRICES,
      findAliasNot: PRICES,
      findJoined: PRICES,
      related: [[[1n]], [[1n, 2n, 3n]]],
    },
  }, dialect);

  it('is no value near it', () => Middleware.run(async () => {
    await seed();
    const ids = async (name: string, list: unknown[]): Promise<unknown[]> => ((await methods[name](list)) as { id: unknown }[]).map((row) => row.id);
    const [far, near] = [[`${NEAR}.0000000001`, '1'], ['9007199254740993', '1']];
    for (const name of ['After', 'Any', 'AnyAfter', 'Upper', 'UpperAfter', 'AnyUpper', 'Alone', 'Before', 'Tagged', 'TaggedOther', 'TaggedColumn', 'AnyTagged', 'Within', 'Exists', 'Joined', 'Alias']) expect(await ids(`find${name}`, far), name).toEqual([2n, 4n]);
    for (const name of ['AfterNot', 'AnyNot', 'TaggedNot', 'AliasNot']) expect(await ids(`find${name}`, far), name).toEqual([1n, 5n, 6n]);
    for (const name of ['Whole', 'AnyWhole', 'AloneWhole', 'TaggedWhole']) expect(await ids(`find${name}`, near), name).toEqual([2n, 4n]);
    expect(await ids('findAnyWholeNot', near)).toEqual([1n, 5n, 6n]);
    const [found, others, exact] = [[2n, 4n], [1n, 5n, 6n], [4n]];
    for (const parents of [[1n], [1n, 2n, 3n]]) expect(((await methods.related(parents)) as unknown[])[0]).toEqual({ id: 1n, byColumn: found, byText: found, byLater: found, byUpper: found, byOne: exact, byNeither: others, byEither: found, byLimited: found });
  }));
});
