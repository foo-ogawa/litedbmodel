/**
 * A generated method of a query model and DBModel give the same rows: the vectors hold the rows of the generated
 * modules, and the declared method called as it is written runs on DBModel.
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, type DBConfig } from '../../src';
import { Conformance } from '../../conformance/declarations';
import { encodeValue, OWN_SCHEMA, SCHEMA, type EncodedValue } from '../../conformance/harness';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const ENTRIES = ['authorReport', 'messageStats', 'messageStatsOf', 'readStats', 'messageBounds', 'queryOfAuthor', 'authorTotals'];
type Vector = { name: string; dialect: string; entry: string; input: EncodedValue; config?: unknown; expectedResult: EncodedValue };
const VECTORS = (JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: Vector[] }).vectors;

const decode = (v: EncodedValue): unknown => {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decode);
  return '$bigint' in v ? BigInt(v.$bigint as string) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
};

/** The columns the vector has, of a row of DBModel. */
const columns = (given: unknown, expected: EncodedValue): EncodedValue => {
  if (!Array.isArray(expected)) return encodeValue(given);
  return (given as Record<string, unknown>[]).map((row, i) => encodeValue(Object.fromEntries(Object.keys((expected[i] ?? {}) as object).map((k) => [k, row[k]]))));
};

// @verifies QM-1-02
describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('a generated method of a query model and DBModel on %s', (kind) => {
  const config = { sqlite: { driver: 'sqlite', database: ':memory:' }, postgres: pgConfig, mysql: mysqlConfig }[kind] as DBConfig;
  const vectors = VECTORS.filter((v) => v.dialect === kind && ENTRIES.includes(v.entry) && v.config === undefined);

  beforeAll(async () => {
    DBModel.setConfig(config);
    for (const statement of [...SCHEMA, ...OWN_SCHEMA[kind]]) await DBModel.execute(statement);
  });
  afterAll(async () => { await closeAllPools(); });

  it('give the same rows', async () => {
    expect(new Set(vectors.map((v) => v.entry))).toEqual(new Set(ENTRIES));
    const declared = Conformance as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const v of vectors) {
      const given = await declared[v.entry](...Object.values(decode(v.input) as object));
      expect(columns(given, v.expectedResult), v.name).toEqual(v.expectedResult);
    }
  });
});
