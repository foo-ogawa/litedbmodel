/**
 * The leaves of an emitted module: every statement is a leaf of its own, typed by the row it returns, and
 * declares the runtime function each language calls for it. `bc generate` writes the call, the reading of each
 * column and the assembly of the result into the generated module.
 *
 * This file only spells the declarations. What a statement is — its text, its values, what it may return — is
 * the emitter's.
 */

import type { BcScalar } from '../coltype';
import { arrayElementType, normalizeSqlTypeToken, sqlTypeToBcScalar } from '../coltype';
import type { DialectName } from '../dialect';
import type { RelationGuard } from '../limit-config';

/** One value a statement binds: the expression, and its type in the emitted source. */
export interface BoundValue {
  readonly expr: string;
  readonly type: string;
  /** What a list holds that its type does not say: a list of records with a fraction, or else an integer; one of constants of several types. */
  readonly numbers?: 'fractions' | 'integers';
}

/** The optional predicates of a read: the statement's text ends at its WHERE, and these finish it. */
export interface OptionalWhere {
  readonly frags: readonly { readonly param: string; readonly sql: string; readonly values: readonly BoundValue[] }[];
  readonly lead: string;
  readonly tail: string;
  readonly tailValues: readonly BoundValue[];
}

/** A statement. */
export interface Statement {
  readonly sql: string;
  readonly values: readonly BoundValue[];
  readonly db?: string;
  /** The statement writes, and whether it returns rows. */
  readonly write?: { readonly returning: boolean };
  readonly where?: OptionalWhere;
  readonly guard?: RelationGuard & { readonly model: string };
}

/** How many rows a statement gives. */
export type RowCount = 'one' | 'optional' | 'many';

/** The rows of a statement: the interface they are declared as, how many, and the selected columns in order. */
export interface RowsOf {
  readonly type: string;
  readonly count: RowCount;
  readonly columns: readonly { readonly name: string; readonly sqlType: string }[];
}

/** The TS type of a statement's result. */
export function resultType(type: string, count: RowCount): string {
  return count === 'many' ? `${type}[]` : count === 'optional' ? `${type} | null` : type;
}

/**
 * How a column is read, by a name every language maps to a function of its own ({@link LANGUAGES}): `undefined` is
 * the one of the column's bc type (an array's is written `arr(…)`). What a driver gives for a type decides the
 * rest — MySQL and SQLite store a boolean as an integer, SQLite a decimal and a numeric JSON as a number, and a
 * BIGINT UNSIGNED of MySQL can pass bc's `int`.
 */
export function readerOf(dialect: DialectName, sqlType: string): string | undefined {
  if (arrayElementType(sqlType) !== null) return undefined;
  const scalar: BcScalar = sqlTypeToBcScalar(sqlType);
  if (scalar === 'bool' && dialect !== 'postgres') return 'intBool';
  if (scalar === 'int' && dialect === 'mysql') return 'int64';
  if (dialect === 'sqlite' && ['DECIMAL', 'NUMERIC', 'MONEY', 'JSON', 'JSONB'].includes(normalizeSqlTypeToken(sqlType))) return 'numericText';
  return undefined;
}

const SCALARS = ['string', 'int', 'int64', 'float', 'bool', 'intBool', 'numericText'] as const;
const READERS: readonly string[] = [...SCALARS, 'arr(string)', 'arr(int)', 'arr(float)', 'arr(bool)'];

/** What a language's runtime is called with. */
interface Language {
  /** What {@link readers} read, when it is not {@link READERS}. */
  readonly reads?: readonly string[];
  /** The functions that read a column, in the order of {@link reads}. */
  readers(dialect: DialectName): readonly string[];
  /** The function that reads a nullable one. */
  optional(reader: string): string;
  /**
   * Those of {@link readers} that give a value of the declared type back as it is, among the ones this dialect uses; so do
   * their nullable ones, `null` too. The generated code calls them only for another value.
   */
  identityReaders?(dialect: DialectName): readonly string[];
  /**
   * The call of a statement: every field of bc's declaration but the readers. `values` are the ports of its values;
   * a statement with optional predicates has the ones of {@link whereValues} besides.
   */
  target(statement: Statement, count: RowCount | undefined, ports: readonly Port[], dialect: DialectName): string;
}

type Port = BoundValue & { readonly name: string };

const quoted = (names: readonly string[]): string => names.map((n) => `'${n}'`).join(', ');
const isList = (port: BoundValue): boolean => /\[\]( \| null)?$/.test(port.type);
const isRecords = (port: Port): boolean => /^\w+\[\]$/.test(port.type) && !/^(Int|Float|string|boolean|WireValue)\[/.test(port.type);
const names = (ports: readonly Port[]): string[] => ports.map((p) => p.name);

/** Whether a list goes to MySQL with its fractions as texts: MySQL rounds one it reads out of JSON as a number. */
const fractionsAsText = (list: BoundValue, dialect: DialectName): boolean => dialect === 'mysql' && (list.numbers === 'fractions' || /\bFloat\b/.test(list.type));
/** The same of its integers too, where a language has some of more than 64 bits: MySQL reads one as another. */
const numbersAsText = (list: BoundValue, dialect: DialectName): boolean => dialect === 'mysql' && (list.numbers !== undefined || /\b(Float|Int)\b/.test(list.type));

/** What writes a field of a record as JSON in Go, by the bc type of the column; `float` is the writer of a fraction. */
const goWriters = (float: string): string =>
  `writers: { string: 'Text', int: 'Int', float: '${float}', bool: 'Bool' }, optionalWriters: { string: 'OptText', int: 'OptInt', float: 'Opt${float}', bool: 'OptBool' }`;
/** The same of Rust. */
const rustWriters = (float: string): string =>
  `writers: { string: 'text', int: 'int', float: '${float}', bool: 'bool' }, optionalWriters: { string: 'opt_text', int: 'opt_int', float: 'opt_${float}', bool: 'opt_bool' }`;

/** The functions that write a list as the one text a driver takes: as JSON, as JSON with the numbers `texts` names as texts, and as an array of PostgreSQL's. */
interface ListEncoders {
  readonly json: string;
  readonly numbers: string;
  readonly texts: (list: BoundValue, dialect: DialectName) => boolean;
  readonly array?: string;
}

/** The one function for the lists. */
function encoderOf(lists: readonly BoundValue[], dialect: DialectName, encoders: ListEncoders): string | undefined {
  // A set of key tuples is expanded from JSON on every dialect.
  if (dialect === 'postgres' && !lists.some((l) => l.type.endsWith('[][]'))) return encoders.array;
  return lists.some((l) => encoders.texts(l, dialect)) ? encoders.numbers : encoders.json;
}

/** The list ports as the one text each language's driver takes. */
function encoded(ports: readonly Port[], dialect: DialectName, encoders: ListEncoders): string {
  const names = ports.filter(isList).flatMap((p) => {
    const encoder = encoderOf([p], dialect, encoders);
    return encoder === undefined ? [] : [`${p.name}: '${encoder}'`];
  });
  return names.length === 0 ? '' : `transforms: { ${names.join(', ')} }, `;
}

/** The values of a statement as the one list a runtime takes. */
const pack = (ports: readonly Port[]): string => `{ role: 'pack', items: [${quoted(names(ports))}] }`;

/** A statement's text and its values: the ones declared, or with optional predicates the two {@link assembly} gives. */
function textAndValues({ where }: Statement, ports: readonly Port[]): [string, string] {
  return where === undefined ? [`'text'`, pack(ports)] : [`{ role: 'assembled', part: 0 }`, `{ role: 'assembled', part: 1 }`];
}

/** The function that finishes the text and the values of a read with optional predicates. `encoder` is of the lists among them. */
function assembly(callee: string, ports: readonly string[], encoder: string | undefined): string {
  const lists = encoder === undefined ? '' : `, listTransform: '${encoder}'`;
  return `assemble: { callee: '${callee}', arguments: [${quoted(ports)}], tupleFields: ['skipped', 'sql', 'params']${lists} }, `;
}

/** The lists a read with optional predicates binds. */
function whereLists({ values, where }: Statement): BoundValue[] {
  return [...values, ...(where?.frags.flatMap((f) => f.values) ?? []), ...(where?.tailValues ?? [])].filter(isList);
}

/** The one function that encodes them. */
function whereEncoder(statement: Statement, dialect: DialectName, encoders: ListEncoders): string | undefined {
  const lists = whereLists(statement);
  return lists.length === 0 ? undefined : encoderOf(lists, dialect, encoders);
}

/** What encodes the lists of a Python or PHP statement, and assembles one with optional predicates. */
function listsOf(statement: Statement, ports: readonly Port[], dialect: DialectName, encoders: ListEncoders, callee: string, parts: readonly string[]): string {
  return statement.where === undefined ? encoded(ports, dialect, encoders) : assembly(callee, parts, whereEncoder(statement, dialect, encoders));
}

/** The names of the columns, for a statement that gives rows. */
const fieldsOf = (count: RowCount | undefined): string[] => (count === undefined ? [] : [`{ role: 'fields' }`]);

const PYTHON_LISTS: ListEncoders = { json: 'json_array', numbers: 'json_array_numbers', texts: numbersAsText };
const PHP_LISTS: ListEncoders = { json: 'jsonArray', numbers: 'jsonArrayFractions', texts: fractionsAsText, array: 'pgArray' };

/** Go's `*Options` of a statement, and the struct of each part of it. A read of the default database has none. */
function goOptions({ db, guard, where, write }: Statement): (Port & { readonly records: readonly string[] }) | undefined {
  const parts = [
    ...(db !== undefined ? [{ expr: `DB: ${JSON.stringify(db)}`, type: 'DB: string', records: [] }] : []),
    ...(write?.returning === true ? [{ expr: 'Write: true', type: 'Write: boolean', records: [] }] : []),
    ...(guard !== undefined
      ? [{
          expr: `Limit: { Limit: ${guard.limit} as Int, Model: ${JSON.stringify(guard.model)}, Relation: ${JSON.stringify(guard.relation)} }`,
          type: 'Limit: GoLimit', records: [`'options.Limit': '*RelationCap'`],
        }]
      : []),
    ...(where !== undefined
      ? [{
          expr:
            `Where: { Predicates: [${where.frags.map((f) => `{ Skip: ${f.param} === null, SQL: ${JSON.stringify(f.sql)}, Args: ${list(f.values)} }`).join(', ')}], ` +
            `Lead: ${JSON.stringify(where.lead)}, Tail: ${JSON.stringify(where.tail)}, TailArgs: ${list(where.tailValues)} }`,
          type: 'Where: GoWhere', records: [`'options.Where': '*DynamicWhere'`, `'options.Where.Predicates': 'Predicate'`, `'options.Where.Predicates.Args': 'any'`, `'options.Where.TailArgs': 'any'`],
        }]
      : []),
  ];
  if (parts.length === 0) return undefined;
  return {
    name: 'options', expr: `{ ${parts.map((p) => p.expr).join(', ')} }`, type: `{ ${parts.map((p) => p.type).join('; ')} }`,
    records: [`options: '*Options'`, ...parts.flatMap((p) => p.records)],
  };
}

const LANGUAGES: Readonly<Record<'typescript' | 'go' | 'python' | 'php' | 'rust', Language>> = {
  typescript: {
    // A row is read by name: an array comes as it is, and its elements are read one by one
    reads: [...SCALARS, 'arr'],
    readers: () => ['stringField', 'intField', 'int64Field', 'floatField', 'boolField', 'intBoolField', 'numericTextField', 'listField'],
    optional: (reader) => `opt${reader[0].toUpperCase()}${reader.slice(1, -'Field'.length)}`,
    target(statement, count, ports, dialect) {
      const callee = statement.where !== undefined ? 'queryWhere' : count === undefined ? 'exec' : 'query';
      const args = [`{ role: 'prepared' }`, ...(statement.where === undefined ? [pack(ports)] : [`'params'`, `'where'`])];
      return (
        // better-sqlite3 is synchronous, and so is what runs inside its own `db.transaction()`
        `module: 'litedbmodel/scp', callee: '${callee}${dialect === 'sqlite' ? 'Sync' : ''}', ` +
        `prepare: { callee: 'statement', inputs: ['text'] }, arguments: [${args.join(', ')}], ` +
        `counts: { one: 'exactlyOneRow', optional: 'atMostOneRow' }${count === undefined ? '' : `, rowAccess: 'name'`}` +
        (dialect === 'sqlite' ? `, sync: true` : '')
      );
    },
  },
  go: {
    readers: () => ['Text', 'Int', 'Int', 'Float', 'Bool', 'BoolFromInt', 'NumberText', 'TextList', 'IntList', 'FloatList', 'BoolList'],
    optional: (reader) => `Opt${reader}`,
    target(statement, count, ports, dialect) {
      const callee = count === undefined ? 'Exec' : { one: 'QueryOne', optional: 'QueryRow', many: 'Query' }[count];
      const options = goOptions(statement);
      const args = [`{ role: 'context' }`, options === undefined ? 'null' : `'options'`, `'text'`, ...(count === undefined ? [] : [`{ role: 'fields' }`]), ...ports.map((p) => `'${p.name}'`)];
      const records = ports.filter(isRecords).map((p) => `${p.name}: { callee: 'JSONRows', writerType: 'JSONRow', ${goWriters(fractionsAsText(p, dialect) ? 'FloatText' : 'Float')} }`);
      return (
        `module: '${GO_RUNTIME}', callee: '${callee}', ${records.length === 0 ? '' : `transforms: { ${records.join(', ')} }, `}arguments: [${args.join(', ')}]` +
        (options === undefined ? '' : `, records: { ${options.records.join(', ')} }`) +
        // `Query` gives the rows one at a time, the others the one row
        (count === 'many' ? `, rows: 'each'` : '')
      );
    },
  },
  python: {
    readers: () => ['to_string', 'to_int', 'to_int', 'to_float', 'to_bool', 'to_flag', 'to_decimal', 'to_string_list', 'to_int_list', 'to_float_list', 'to_bool_list'],
    optional: (reader) => `opt_${reader.slice('to_'.length)}`,
    // An integer beyond 64 bits arrives as another class (driver.py), so the function reads it
    identityReaders: () => ['to_string', 'to_int', 'to_float', 'to_bool', 'to_decimal'],
    target(statement, count, ports, dialect) {
      const { guard } = statement;
      // The limit of a relation goes to `check_limit`, not to the statement
      const counts = [`one: 'exactly_one'`, `optional: 'one_or_none'`, ...(guard !== undefined ? [`many: 'check_limit'`] : [])];
      return (
        `module: 'litedbmodel_runtime.rt', callee: '${count === undefined ? 'execute' : 'query'}', ` +
        listsOf(statement, ports, dialect, PYTHON_LISTS, 'dynamic_where', ['text', 'params', 'frags', 'lead', 'tail', 'tailParams']) +
        `arguments: [${[...textAndValues(statement, ports), ...fieldsOf(count), `{ role: 'options' }`].join(', ')}], counts: { ${counts.join(', ')} }`
      );
    },
  },
  php: {
    readers: (dialect) => ['string', 'int', 'int', dialect === 'postgres' ? 'pgFloat' : 'float', 'bool', 'flag', 'numeric', 'stringList', 'intList', 'floatList', 'boolList'],
    optional: (reader) => `opt${reader[0].toUpperCase()}${reader.slice(1)}`,
    identityReaders: (dialect) => ['string', 'int', ...{ postgres: ['pgFloat', 'bool'], mysql: ['float'], sqlite: ['float', 'numeric'] }[dialect]],
    target(statement, count, ports, dialect) {
      const callee = count === undefined ? 'exec' : statement.guard !== undefined ? 'queryRelation' : { one: 'queryOne', optional: 'queryOptional', many: 'query' }[count];
      return (
        `module: 'LiteDbModel\\\\Runtime', receiver: 'Rt', readerReceiver: 'Field', callee: '${callee}', ` +
        listsOf(statement, ports, dialect, PHP_LISTS, 'where', ['text', 'params', 'lead', 'frags', 'tail', 'tailParams']) +
        `arguments: [${[...textAndValues(statement, ports), ...fieldsOf(count), ...(statement.guard === undefined ? [] : [`{ role: 'constants' }`]), `{ role: 'options' }`].join(', ')}]`
      );
    },
  },
  rust: {
    readers: () => ['string', 'int', 'int', 'float', 'bool', 'bool_from_int', 'number_text', 'string_list', 'int_list', 'float_list', 'bool_list'],
    optional: (reader) => `opt_${reader}`,
    target(statement, count, ports, dialect) {
      const { guard, where, write } = statement;
      const callee = count === undefined ? 'run' : guard !== undefined ? 'query_relation' : { one: 'query_one', optional: 'query_opt', many: 'query' }[count];
      const records = ports.filter(isRecords).map((p) => `${p.name}: { callee: 'json_rows', ${rustWriters(fractionsAsText(p, dialect) ? 'float_text' : 'float')} }`);
      const [text, values] = textAndValues(statement, ports);
      const args = [
        text, `{ role: 'options', type: 'Options', base: '${write === undefined ? 'READ' : 'WRITE'}', fields: ['write', 'db'] }`, ...fieldsOf(count), values,
        ...(guard === undefined ? [] : [`{ role: 'constants', optional: [1] }`]),
      ];
      return (
        `module: 'litedbmodel_runtime::rt', callee: '${callee}', ` +
        `${records.length === 0 ? '' : `transforms: { ${records.join(', ')} }, `}` +
        (where === undefined ? '' : assembly('dynamic_where', ['text', 'params', 'frags', 'lead', 'tail', 'tailParams'], undefined)) +
        `arguments: [${args.join(', ')}]${count === undefined ? '' : `, rows: 'each'`}`
      );
    },
  },
};

/** The import path of the Go runtime. Its major version is the one of `go/go.mod`. */
const GO_RUNTIME = 'github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime';

/** Collects the leaves of one module, and the call sites of the method being emitted. */
export class DirectLeaves {
  private readonly leaves: string[] = [];
  private readonly names = new Set<string>();

  constructor(private readonly dialect: DialectName) {}

  /** The module constants the leaves refer to. */
  constants(): string[] {
    const languages = Object.entries(LANGUAGES);
    const roles = (role: string): string => `{ ${languages.map(([name]) => `${name}: ${role}`).join(', ')} }`;
    return [
      ...languages.flatMap(([name, language]) => {
        const readers = language.readers(this.dialect);
        const table = (names: readonly string[]): string => `{ ${(language.reads ?? READERS).map((r, i) => `${propertyName(r)}: '${names[i]}'`).join(', ')} }`;
        const identity = language.identityReaders?.(this.dialect);
        return [
          `const ${name}Readers = ${table(readers)};`,
          `const ${name}OptionalReaders = ${table(readers.map((r) => language.optional(r)))};`,
          ...(identity === undefined ? [] : [`const ${name}IdentityReaders = [${quoted([...new Set(identity.flatMap((r) => [r, language.optional(r)]))])}];`]),
        ];
      }),
      `const takeKeys = { role: 'keys', parent: 'rows', key: 'columns' } as const;`,
      `const TAKE_KEYS = ${roles('takeKeys')} as const;`,
      `const attach = { role: 'attach', parent: 'parents', child: 'children', key: 'key', foreign: 'foreign', field: 'field', single: 'single' } as const;`,
      `const ATTACH = ${roles('attach')} as const;`,
      ...ARGUMENT_TYPES.filter((type) => this.uses(/^interface (\w+)/.exec(type)![1])),
    ];
  }

  /** Whether a leaf, or a type a leaf uses, names the type. */
  private uses(type: string): boolean {
    const name = new RegExp(`\\b${type}\\b`);
    return this.leaves.some((leaf) => name.test(leaf)) || ARGUMENT_TYPES.some((t) => { const [, user] = /^interface (\w+)/.exec(t)!; return user !== type && name.test(t) && this.uses(user); });
  }

  /** The class the leaves live in. */
  render(): string {
    return `class Statements {\n${this.leaves.join('\n\n')}\n}`;
  }

  /** Declare the leaf of a statement that gives rows, and return its call. */
  rows(base: string, statement: Statement, rows: RowsOf): { call: string; site: string } {
    const fields = rows.columns.map(({ name, sqlType }, index) => {
      const reader = readerOf(this.dialect, sqlType);
      return `${propertyName(name)}: { index: ${index}${reader === undefined ? '' : `, reader: '${reader}'`} }`;
    });
    return this.statement(base, statement, resultType(rows.type, rows.count), rows.count, [`count: '${rows.count}'`, `fields: { ${fields.join(', ')} }`]);
  }

  /** Declare the leaf of a write that gives its summary, and return its call. */
  summary(base: string, statement: Statement, type: string): { call: string; site: string } {
    return this.statement(base, statement, type, undefined, ['fields: { lastInsertRowid: { source: \'last_insert_rowid\' } }']);
  }

  private statement(base: string, statement: Statement, type: string, count: RowCount | undefined, site: readonly string[]): { call: string; site: string } {
    const { where } = statement;
    const values = statement.values.map((v, i) => ({ ...v, name: `value${i}` }));
    const options = goOptions(statement);
    const ports = [...values, ...(where === undefined ? [] : whereValues(statement.values, where)), ...(options === undefined ? [] : [options])];
    const targets = Object.entries(LANGUAGES).map(([name, language]) => {
      const identity = language.identityReaders === undefined ? '' : `, identityReaders: ${name}IdentityReaders`;
      const result = count === undefined ? `result: 'complete'` : `result: 'rows', readers: ${name}Readers, optionalReaders: ${name}OptionalReaders${identity}`;
      return `    ${name}: { ${language.target(statement, count, values, this.dialect)}, ${result} },`;
    });
    const name = this.declare(base, `{\n${targets.join('\n')}\n  }`, [`text: string`, ...ports.map((p) => `${p.name}: ${p.type}`)], `Promise<${type}>`, 'async ');
    return {
      call: `await Statements.${name}(${[JSON.stringify(statement.sql), ...ports.map((p) => p.expr)].join(', ')})`,
      site: `{ ${[...site, ...asked(statement, count, this.dialect)].join(', ')} }`,
    };
  }

  /** The leaf that takes the keys of `rows` for the next statement. */
  // @implements FR-105
  keys(base: string, rows: { expr: string; type: string }, columns: readonly string[], keyType: string): string {
    const name = this.declare(base, 'TAKE_KEYS', [`rows: ${rows.type}`, 'columns: string[]'], `${keyType}[]`);
    return `Statements.${name}(${rows.expr}, ${JSON.stringify(columns)})`;
  }

  /** The leaf that gives each parent its children. */
  // @implements FR-106, CR-002
  attach(base: string, a: { parents: { expr: string; type: string }; children: { expr: string; type: string }; key: readonly string[]; foreign: readonly string[]; field: string; single: boolean; type: string }): string {
    const ports = [`parents: ${a.parents.type}`, `children: ${a.children.type}`, 'key: string[]', 'foreign: string[]', 'field: string', 'single: boolean'];
    const name = this.declare(base, 'ATTACH', ports, a.type);
    return `Statements.${name}(${[a.parents.expr, a.children.expr, JSON.stringify(a.key), JSON.stringify(a.foreign), JSON.stringify(a.field), String(a.single)].join(', ')})`;
  }

  private declare(base: string, native: string, ports: readonly string[], type: string, modifier = ''): string {
    let name = base;
    for (let i = 2; this.names.has(name); i++) name = `${base}${i}`;
    this.names.add(name);
    this.leaves.push(`  @leaf({ native: ${native} })\n  static ${modifier}${name}(${ports.join(', ')}): ${type} { throw new Error('read by bc generate, never run'); }`);
    return name;
  }
}

/**
 * What a statement asks besides its values: `prepare` is TypeScript's options of the prepared statement, and
 * `arguments` the limit of a relation, and `keywords` whether a query writes and the database, for the other languages.
 */
function asked({ write, db, guard }: Statement, count: RowCount | undefined, dialect: DialectName): string[] {
  const options = [
    `dialect: '${dialect}'`,
    ...(write !== undefined ? ['write: true'] : []),
    ...(db !== undefined ? [`db: ${JSON.stringify(db)}`] : []),
    ...(guard !== undefined ? [`guard: ${JSON.stringify(guard)}`] : []),
  ];
  const args = guard === undefined ? [] : [guard.limit, guard.model, guard.relation];
  const keywords = [...(count !== undefined && write !== undefined ? ['write: true'] : []), ...(db !== undefined ? [`db: ${JSON.stringify(db)}`] : [])];
  return [
    `prepare: { arguments: [{ ${options.join(', ')} }] }`,
    ...(args.length > 0 ? [`arguments: [${args.map((a) => JSON.stringify(a)).join(', ')}]`] : []),
    ...(keywords.length > 0 ? [`keywords: { ${keywords.join(', ')} }`] : []),
  ];
}

const list = (bound: readonly BoundValue[]): string => `[${bound.map((v) => v.expr).join(', ')}]`;

/** The arguments that finish a statement with optional predicates: TypeScript's as one plan, the others' apart. */
function whereValues(values: readonly BoundValue[], where: OptionalWhere): Port[] {
  const frags = `[${where.frags.map((f) => `{ skipped: ${f.param} === null, sql: ${JSON.stringify(f.sql)}, params: ${list(f.values)} }`).join(', ')}]`;
  const [lead, tail, tailParams] = [JSON.stringify(where.lead), JSON.stringify(where.tail), list(where.tailValues)];
  return [
    { name: 'params', expr: list(values), type: '(WireValue | null)[]' },
    { name: 'where', expr: `{ frags: ${frags}, lead: ${lead}, tail: ${tail}, tailParams: ${tailParams} }`, type: 'Where' },
    { name: 'frags', expr: frags, type: 'Fragment[]' },
    { name: 'lead', expr: lead, type: 'string' },
    { name: 'tail', expr: tail, type: 'string' },
    { name: 'tailParams', expr: tailParams, type: '(WireValue | null)[]' },
  ];
}

/** The types of the arguments above and of {@link goOptions}, for the module that uses them. */
const ARGUMENT_TYPES: readonly string[] = [
  'interface Fragment { skipped: boolean; sql: string; params: (WireValue | null)[] }',
  'interface Where { frags: Fragment[]; lead: string; tail: string; tailParams: (WireValue | null)[] }',
  'interface GoPredicate { Skip: boolean; SQL: string; Args: (WireValue | null)[] }',
  'interface GoWhere { Predicates: GoPredicate[]; Lead: string; Tail: string; TailArgs: (WireValue | null)[] }',
  'interface GoLimit { Limit: Int; Model: string; Relation: string }',
];

/** An object-literal property name: bare when it is an identifier, quoted otherwise. */
export function propertyName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
}
