/**
 * 表の宣言: DB ごとの宣言のソース（モデルと `@behavior` のメソッド）と DDL。SQL は、生成器が宣言から作る（ここに書く SQL は DDL と seed だけ）。
 */
import { entriesOf, type Entry } from './entries';
import { KEY_TYPES, typesOf, type TypeRow } from './values';
import type { Dialect as DialectName } from './model';

/** 生成する class の名前。 */
export const behaviorOf = (d: DialectName): string => `Matrix${d[0].toUpperCase()}${d.slice(1)}`;

const column = (family: string, name: string, ts: string, options = ''): string => `  @column.${family}(${options}) ${name}?: ${ts};`;
const PK = '{ primaryKey: true }';
const model = (name: string, table: string, body: readonly string[]): string =>
  `@model('${table}')\nclass ${name}Model extends DBModel {\n${body.join('\n')}\n}\nexport const ${name} = ${name}Model as typeof ${name}Model & ColumnsOf<${name}Model>;\n`;


function models(d: DialectName): string {
  const many = (prop: string, from: string, fk: string, to: string): string =>
    `  @hasMany(() => [${from}, ${fk}], { order: () => ${to}.id.asc() })\n  declare ${prop}: Promise<${to}Model[]>;`;
  const keys = KEY_TYPES[d].flatMap((k) => {
    const t = typesOf(d).find((x: TypeRow) => x.name === k)!;
    const cols = [column('bigint', 'id', 'bigint', PK), column(t.column, k, t.ts)];
    return [
      model(`MxKeyChild_${k}`, `confm_kc_${k}`, cols),
      model(`MxKeyParent_${k}`, `confm_kp_${k}`, [...cols, many('children', `MxKeyParent_${k}.${k}`, `MxKeyChild_${k}.${k}`, `MxKeyChild_${k}`)]),
    ];
  });
  return [
    model('MxBytes', 'confm_bytes', [column('bigint', 'id', 'bigint', PK), '  @column.passthrough() v?: unknown;', '  @column.passthrough() n?: unknown;']),
    model('MxValue', 'confm_values', [column('bigint', 'id', 'bigint', PK), column('bigint', 'k', 'bigint'), ...typesOf(d).map((t) => column(t.column, t.name, t.ts))]),
    ...keys,
  ].join('\n');
}

const signature = (params: Entry['params']): string => params.map(([name, type]) => `${name}: ${type}`).join(', ');

/** 宣言のソース。`lib` と `bc` は、試す相手の src と behavior-contracts の path。 */
export function declarationSource(d: DialectName, lib: string, bc: string): string {
  const methods = entriesOf(d).map((e) => `  @behavior static async ${e.name}(${signature(e.params)}) {\n    ${e.body}\n  }`).join('\n\n');
  return [
    "import 'reflect-metadata';",
    `import { behavior, type Int, type Float } from ${JSON.stringify(bc)};`,
    `import { column, DBModel, hasMany, model, type ColumnsOf } from ${JSON.stringify(lib)};`,
    '',
    models(d),
    `export class ${behaviorOf(d)} {`,
    methods,
    '}',
    '',
  ].join('\n');
}

/** 表を消す文と、作る文。どの表も `confm_` で始まる。 */
export function drop(dialect: DialectName): string[] {
  const names = ['confm_bytes', 'confm_values', ...KEY_TYPES[dialect].flatMap((k) => [`confm_kc_${k}`, `confm_kp_${k}`])];
  return names.map((t) => `DROP TABLE IF EXISTS ${t}`);
}

export function ddl(dialect: DialectName): string[] {
  const types = typesOf(dialect);
  const most = Math.max(...types.map((t) => t.samples.length));
  const keys = KEY_TYPES[dialect];
  const typeOf = (name: string): TypeRow => types.find((t) => t.name === name)!;

  return [
    ...drop(dialect),
    `CREATE TABLE confm_bytes (id INT PRIMARY KEY, v ${{ postgres: 'BYTEA', mysql: 'VARBINARY(16)', sqlite: 'BLOB' }[dialect]}, n BIGINT)`,
    `INSERT INTO confm_bytes (id, v, n) VALUES (1, ${dialect === 'postgres' ? "'\\x00ff6162'::bytea" : "X'00FF6162'"}, 5), (2, ${dialect === 'postgres' ? "'\\x6869'::bytea" : "X'6869'"}, 9007199254740993), (3, NULL, NULL)`,
    `CREATE TABLE confm_values (id INT PRIMARY KEY, k INT, ${types.map((t) => `${t.name} ${t.ddl}`).join(', ')})`,
    'INSERT INTO confm_values (id, k) VALUES (0, 0)',
    ...Array.from({ length: most }, (_, i) => {
      const has = types.filter((t) => t.samples[i] !== undefined);
      return `INSERT INTO confm_values (id, k, ${has.map((t) => t.name).join(', ')}) VALUES (${i + 1}, ${i + 1}, ${has.map((t) => t.samples[i].lit).join(', ')})`;
    }),
    ...keys.flatMap((k) => {
      const t = typeOf(k);
      return ['kp', 'kc'].flatMap((p) => [
        `CREATE TABLE confm_${p}_${k} (id INT PRIMARY KEY, ${k} ${t.ddl})`,
        ...t.samples.slice(0, 2).map((s, i) => `INSERT INTO confm_${p}_${k} (id, ${k}) VALUES (${i + 1}, ${s.lit})`),
      ]);
    }),
  ];
}

/** 値の表を、決めた行に戻す文。 */
export const RESET: readonly string[] = [
  'DELETE FROM confm_values WHERE id = 0 OR id >= 100', 'INSERT INTO confm_values (id, k) VALUES (0, 0)',
];
