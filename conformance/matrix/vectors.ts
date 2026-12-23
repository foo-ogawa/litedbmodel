/** `conformance/vectors/exec.json` の入口を、SQLite でも 5 言語で流す（PostgreSQL・MySQL は `livedb-run.ts` が流す）。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA, type EncodedValue, type ExecVector } from '../harness';
import { call, query, sql, value, type Case, type Value } from './model';

const decode = (v: EncodedValue): Value => {
  if (Array.isArray(v)) return v.map(decode);
  if (v === null || typeof v !== 'object') return v;
  const big = (v as { $bigint?: string }).$bigint;
  return big !== undefined ? BigInt(big) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x as EncodedValue)]));
};
/** 引数の数は全部、整数の列に渡す物。 */
const whole = (v: Value): Value => {
  if (typeof v === 'number') return BigInt(v);
  if (Array.isArray(v)) return v.map(whole);
  return v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, whole(x as Value)])) : v;
};
/** 書き込みの要約の `lastInsertRowid` は DB ごとの値なので、期待から外す。 */
const result = (v: Value): Value => {
  if (Array.isArray(v)) return v.map(result);
  if (v === null || typeof v !== 'object' || !('changes' in v)) return v;
  return { changes: (v as { changes: Value }).changes };
};

const suite = JSON.parse(readFileSync(join(process.cwd(), 'conformance', 'vectors', 'exec.json'), 'utf8')) as { vectors: ExecVector[] };
/** 上限の設定を変えて生成する物は、別の生成コードが要るので入れない（TS の runner が流す）。 */
export const VECTORS: readonly Case[] = suite.vectors.filter((v) => v.dialect === 'sqlite' && v.config === undefined).map((v): Case => ({
  id: v.case, item: 1, detail: '宣言した入口の vectors', on: ['sqlite'],
  steps: () => [
    ...SCHEMA.map(sql),
    call(v.entry, whole(decode(v.input)) as Record<string, Value>, value(result(decode(v.expectedResult)))),
    ...(v.expectedDbState ?? []).map((s) => query(s.query, decode(s.rows))),
  ],
}));
