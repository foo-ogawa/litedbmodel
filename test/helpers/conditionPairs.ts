/**
 * The ten kinds of condition a column builds, on four columns with a type cast and one without, for the tests of
 * two different kinds written on one column.
 */
import 'reflect-metadata';
import { DBModel, column, model } from '../../src';
import type { Column, ColumnsOf, ConditionObject } from '../../src';

export type Dialect = 'postgres' | 'mysql' | 'sqlite';

export function defineCondModel(Base: typeof DBModel) {
  @model('cond_pair')
  class CondModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.bigint() n?: bigint;
    @column.uuid() u?: string;
    @column.date() d?: Date;
    @column.boolean() b?: boolean;
    @column() t?: string;
  }
  return CondModel as typeof CondModel & ColumnsOf<CondModel>;
}

type CondModel = ReturnType<typeof defineCondModel>;

/** Three values of each column in ascending order (a boolean has two), and the type PostgreSQL casts them to. */
export const columns = {
  n: { values: [10n, 20n, 30n], cast: 'bigint' },
  u: {
    values: [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ],
    cast: 'uuid',
  },
  d: { values: ['2024-01-01', '2024-06-15', '2024-12-31'], cast: 'date' },
  b: { values: [false, true, true], cast: 'boolean' },
  t: { values: ['a', 'b', 'c'], cast: undefined },
} as const;

export type ColumnName = keyof typeof columns;
export const columnNames = Object.keys(columns) as ColumnName[];

interface Kind {
  name: string;
  build: (col: Column<any, any>, v: readonly unknown[]) => ConditionObject;
  /** The predicate, `p` standing for one placeholder. */
  text: (name: string, p: string) => string;
  params: (v: readonly unknown[]) => unknown[];
  /** What SQL answers for a row holding `x`. */
  holds: (x: any, v: readonly any[]) => boolean;
}

const compare = (name: string, op: string, i: number, holds: (x: any, y: any) => boolean): Kind => ({
  name,
  build: (col, v) => (col as any)[name](v[i]),
  text: (c, p) => `${c} ${op} ${p}`,
  params: (v) => [v[i]],
  holds: (x, v) => x !== null && holds(x, v[i]),
});

export const kinds: Kind[] = [
  compare('eq', '=', 1, (x, y) => x === y),
  compare('ne', '!=', 0, (x, y) => x !== y),
  compare('gt', '>', 0, (x, y) => x > y),
  compare('gte', '>=', 1, (x, y) => x >= y),
  compare('lt', '<', 2, (x, y) => x < y),
  compare('lte', '<=', 1, (x, y) => x <= y),
  {
    name: 'in',
    build: (col, v) => col.in([v[0], v[1]]),
    text: (c, p) => `${c} IN (${p}, ${p})`,
    params: (v) => [v[0], v[1]],
    holds: (x, v) => x !== null && (x === v[0] || x === v[1]),
  },
  {
    name: 'notIn',
    build: (col, v) => col.notIn([v[2]]),
    text: (c, p) => `${c} NOT IN (${p})`,
    params: (v) => [v[2]],
    holds: (x, v) => x !== null && x !== v[2],
  },
  {
    name: 'isNull',
    build: (col) => col.isNull(),
    text: (c) => `${c} IS NULL`,
    params: () => [],
    holds: (x) => x === null,
  },
  {
    name: 'isNotNull',
    build: (col) => col.isNotNull(),
    text: (c) => `${c} IS NOT NULL`,
    params: () => [],
    holds: (x) => x !== null,
  },
];

/** Every two different kinds. */
export const kindPairs = kinds.flatMap((a, i) => kinds.slice(i + 1).map((b) => [a, b] as const));

/** The condition of `kind` on the column `name` of `M`. */
export function condition(M: CondModel, name: ColumnName, kind: Kind): ConditionObject {
  return kind.build(M[name] as Column<any, any>, columns[name].values);
}

/** The predicate of `kind` as `dialect` writes it, and the values it binds. */
export function predicate(name: ColumnName, kind: Kind, dialect: Dialect): { sql: string; params: unknown[] } {
  const { values, cast } = columns[name];
  const placeholder = dialect === 'postgres' && cast ? `?::${cast}` : '?';
  return { sql: kind.text(name, placeholder), params: kind.params(values) };
}

/** The rows of the table: row `i + 1` holds the `i`th value of every column, the last one NULL in each. */
export const rowCount = 4;
export function expectedIds(name: ColumnName, ...of: readonly Kind[]): number[] {
  const { values } = columns[name];
  return [...values, null]
    .map((x, i) => (of.every((kind) => kind.holds(x, values)) ? i + 1 : 0))
    .filter((id) => id > 0);
}

/** The statements that make and fill the table. */
export function tableStatements(dialect: Dialect): string[] {
  const types = {
    postgres: 'n bigint, u uuid, d date, b boolean, t text',
    mysql: 'n bigint, u char(36), d date, b boolean, t varchar(16)',
    sqlite: 'n integer, u text, d text, b integer, t text',
  }[dialect];
  const literal = (x: unknown) =>
    x === null ? 'NULL' : typeof x === 'string' ? `'${x}'` : String(x).toUpperCase();
  const rows = Array.from({ length: rowCount }, (_, i) =>
    `(${i + 1}, ${columnNames.map((name) => literal(columns[name].values[i] ?? null)).join(', ')})`,
  );
  return [
    'DROP TABLE IF EXISTS cond_pair',
    `CREATE TABLE cond_pair (id integer primary key, ${types})`,
    `INSERT INTO cond_pair (id, ${columnNames.join(', ')}) VALUES ${rows.join(', ')}`,
  ];
}
