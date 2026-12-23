/**
 * The DIRECT form of an emitted module: every statement is a leaf of its own, typed by the row it returns, and
 * declares the runtime function each language calls for it. `bc generate` (0.14 on) then writes the call, the
 * reading of each column and the assembly of the result into the generated module, where the transport form
 * ({@link import('../leaf-transport')}) hands every statement to one op-agnostic leaf.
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
}

/** The optional predicates of a read: the statement's text ends at its WHERE, and these finish it. */
export interface OptionalWhere {
  readonly frags: readonly { readonly param: string; readonly sql: string; readonly values: readonly BoundValue[] }[];
  readonly lead: string;
  readonly tail: string;
  readonly tailValues: readonly BoundValue[];
}

/** A statement, as every form of an emitted module carries it. */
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

const READERS = ['string', 'int', 'int64', 'float', 'bool', 'intBool', 'numericText', 'arr(string)', 'arr(int)', 'arr(float)', 'arr(bool)'] as const;

/** What a language's runtime is called with. */
interface Language {
  /** The functions that read a column, in the order of {@link READERS}. */
  readers(dialect: DialectName): readonly string[];
  /** The function that reads a nullable one. */
  optional(reader: string): string;
  /**
   * The call of a statement: every field of bc's declaration but the readers. `undefined` where the runtime
   * cannot be told what the statement asks; bc then refuses to generate the endpoint for this language.
   */
  target(statement: Statement, count: RowCount | undefined, ports: readonly Port[], dialect: DialectName): string | undefined;
}

type Port = BoundValue & { readonly name: string };

const quoted = (names: readonly string[]): string => names.map((n) => `'${n}'`).join(', ');
const isList = (port: Port): boolean => port.type.endsWith('[]');
const isRecords = (port: Port): boolean => /^\w+\[\]$/.test(port.type) && !/^(Int|Float|string|boolean|WireValue)\[/.test(port.type);

/** The list ports as the one text each language's driver takes: JSON, or an array of PostgreSQL's. */
function encoded(ports: readonly Port[], dialect: DialectName, json: string, array: string | undefined): string {
  const names = ports.filter(isList).flatMap((p) => {
    // A set of key tuples is expanded from JSON on every dialect.
    const encoder = dialect === 'postgres' && !p.type.endsWith('[][]') ? array : json;
    return encoder === undefined ? [] : [`${p.name}: '${encoder}'`];
  });
  return names.length === 0 ? '' : `transforms: { ${names.join(', ')} }, `;
}

const LANGUAGES: Readonly<Record<'typescript' | 'go' | 'python' | 'php', Language>> = {
  typescript: {
    readers: () => ['stringField', 'intField', 'int64Field', 'floatField', 'boolField', 'intBoolField', 'numericTextField', 'stringListField', 'intListField', 'floatListField', 'boolListField'],
    optional: (reader) => `opt${reader[0].toUpperCase()}${reader.slice(1, -'Field'.length)}`,
    target(statement, count, ports) {
      const callee = statement.where !== undefined ? 'queryWhere' : count === undefined ? 'run' : 'query';
      return (
        `module: 'litedbmodel/scp', receiver: 'SqlRuntime', asyncReceiver: 'AsyncSqlRuntime', callee: '${callee}', ` +
        `prepare: { callee: 'statement', port: 'text' }, arguments: [${quoted(ports.map((p) => p.name))}], pack: ${statement.where === undefined}, ` +
        `counts: { one: 'exactlyOneRow', optional: 'atMostOneRow' }`
      );
    },
  },
  go: {
    readers: () => ['Text', 'Int', 'Int', 'Float', 'Bool', 'BoolFromInt', 'NumberText', 'TextList', 'IntList', 'FloatList', 'BoolList'],
    optional: (reader) => `Opt${reader}`,
    target(statement, count, ports) {
      const { db, guard, where, write } = statement;
      if (db !== undefined || guard !== undefined || where !== undefined || write?.returning === true || ports.some(isRecords)) return undefined;
      const callee = count === undefined ? 'Exec' : { one: 'QueryOne', optional: 'QueryRow', many: 'Query' }[count];
      const args = [`{ role: 'context' }`, 'null', `'text'`, ...(count === undefined ? [] : [`{ role: 'fields' }`]), ...ports.map((p) => `'${p.name}'`)];
      return `module: '${GO_RUNTIME}', callee: '${callee}', arguments: [${args.join(', ')}]`;
    },
  },
  python: {
    readers: () => ['to_string', 'to_int', 'to_int', 'to_float', 'to_bool', 'to_flag', 'to_decimal', 'to_string_list', 'to_int_list', 'to_float_list', 'to_bool_list'],
    optional: (reader) => reader,
    target(statement, count, ports, dialect) {
      const { db, guard, where } = statement;
      if (where !== undefined || (guard !== undefined && db !== undefined)) return undefined;
      const counts = [`one: 'exactly_one'`, `optional: 'one_or_none'`, ...(guard !== undefined ? [`many: 'check_limit'`] : [])];
      return (
        `module: 'litedbmodel_runtime.rt', callee: '${count === undefined ? 'execute' : 'query'}', pack: true, ` +
        `${encoded(ports, dialect, 'json_array', undefined)}arguments: [${quoted(['text', ...ports.map((p) => p.name)])}], counts: { ${counts.join(', ')} }`
      );
    },
  },
  php: {
    readers: (dialect) => ['string', 'int', 'int', dialect === 'postgres' ? 'pgFloat' : 'float', 'bool', 'flag', 'numeric', 'stringList', 'intList', 'floatList', 'boolList'],
    optional: (reader) => `opt${reader[0].toUpperCase()}${reader.slice(1)}`,
    target(statement, count, ports, dialect) {
      if (statement.where !== undefined) return undefined;
      const callee = count === undefined ? 'exec' : statement.guard !== undefined ? 'queryRelation' : { one: 'queryOne', optional: 'queryOptional', many: 'query' }[count];
      return (
        `module: 'LiteDbModel\\\\Runtime', receiver: 'Rt', readerReceiver: 'Field', callee: '${callee}', pack: true, ` +
        `${encoded(ports, dialect, 'jsonArray', 'pgArray')}arguments: [${quoted(['text', ...ports.map((p) => p.name)])}]`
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
        const table = (names: readonly string[]): string => `{ ${READERS.map((r, i) => `${propertyName(r)}: '${names[i]}'`).join(', ')} }`;
        return [`const ${name}Readers = ${table(readers)};`, `const ${name}OptionalReaders = ${table(readers.map((r) => language.optional(r)))};`];
      }),
      `const takeKeys = { role: 'keys', parent: 'rows', key: 'columns' };`,
      `const TAKE_KEYS = ${roles('takeKeys')};`,
      `const attach = { role: 'attach', parent: 'parents', child: 'children', key: 'key', foreign: 'foreign', field: 'field', single: 'single' };`,
      `const ATTACH = ${roles('attach')};`,
    ];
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
    return this.statement(base, statement, type, undefined, []);
  }

  private statement(base: string, statement: Statement, type: string, count: RowCount | undefined, site: readonly string[]): { call: string; site: string } {
    const { where } = statement;
    const ports = where !== undefined ? whereValues(statement.values, where) : statement.values.map((v, i) => ({ ...v, name: `value${i}` }));
    const targets = Object.entries(LANGUAGES).flatMap(([name, language]) => {
      const target = language.target(statement, count, ports, this.dialect);
      if (target === undefined) return [];
      const result = count === undefined ? `result: 'complete'` : `result: 'rows', readers: ${name}Readers, optionalReaders: ${name}OptionalReaders`;
      return [`    ${name}: { ${target}, ${result} },`];
    });
    const name = this.declare(base, `{\n${targets.join('\n')}\n  }`, [`text: string`, ...ports.map((p) => `${p.name}: ${p.type}`)], type);
    return {
      call: `Statements.${name}(${[JSON.stringify(statement.sql), ...ports.map((p) => p.expr)].join(', ')})`,
      site: `{ ${[...site, ...asked(statement, count)].join(', ')} }`,
    };
  }

  /** The leaf that takes the keys of `rows` for the next statement. */
  keys(base: string, rows: { expr: string; type: string }, columns: readonly string[], keyType: string): string {
    const name = this.declare(base, 'TAKE_KEYS', [`rows: ${rows.type}`, 'columns: string[]'], `${keyType}[]`);
    return `Statements.${name}(${rows.expr}, ${JSON.stringify(columns)})`;
  }

  /** The leaf that gives each parent its children. */
  attach(base: string, a: { parents: { expr: string; type: string }; children: { expr: string; type: string }; key: readonly string[]; foreign: readonly string[]; field: string; single: boolean; type: string }): string {
    const ports = [`parents: ${a.parents.type}`, `children: ${a.children.type}`, 'key: string[]', 'foreign: string[]', 'field: string', 'single: boolean'];
    const name = this.declare(base, 'ATTACH', ports, a.type);
    return `Statements.${name}(${[a.parents.expr, a.children.expr, JSON.stringify(a.key), JSON.stringify(a.foreign), JSON.stringify(a.field), String(a.single)].join(', ')})`;
  }

  private declare(base: string, native: string, ports: readonly string[], type: string): string {
    let name = base;
    for (let i = 2; this.names.has(name); i++) name = `${base}${i}`;
    this.names.add(name);
    this.leaves.push(`  @leaf({ native: ${native} })\n  static ${name}(${ports.join(', ')}): ${type} { throw new Error('read by bc generate, never run'); }`);
    return name;
  }
}

/**
 * What a statement asks besides its values: `prepare` is TypeScript's options of the prepared statement, and
 * `arguments` what Python and PHP pass after them — the limit of a relation, whether a query writes, the database.
 */
function asked({ write, db, guard }: Statement, count: RowCount | undefined): string[] {
  const options = [
    ...(write !== undefined ? ['write: true'] : []),
    ...(db !== undefined ? [`db: ${JSON.stringify(db)}`] : []),
    ...(guard !== undefined ? [`guard: ${JSON.stringify(guard)}`] : []),
  ];
  const last = db === undefined ? [] : [db];
  const args = guard !== undefined ? [guard.limit, guard.model, guard.relation, ...last] : count !== undefined && (write !== undefined || db !== undefined) ? [write !== undefined, ...last] : last;
  return [
    ...(options.length > 0 ? [`prepare: { arguments: [{ ${options.join(', ')} }] }`] : []),
    ...(args.length > 0 ? [`arguments: [${args.map((a) => JSON.stringify(a)).join(', ')}]`] : []),
  ];
}

/** The arguments of a statement with optional predicates: its own values, and the plan that finishes it. */
function whereValues(values: readonly BoundValue[], where: OptionalWhere): Port[] {
  const list = (bound: readonly BoundValue[]): string => `[${bound.map((v) => v.expr).join(', ')}]`;
  const frags = where.frags.map((f) => `{ skipped: ${f.param} === null, sql: ${JSON.stringify(f.sql)}, params: ${list(f.values)} }`);
  return [
    { name: 'values', expr: list(values), type: '(WireValue | null)[]' },
    { name: 'where', expr: `{ frags: [${frags.join(', ')}], lead: ${JSON.stringify(where.lead)}, tail: ${JSON.stringify(where.tail)}, tailParams: ${list(where.tailValues)} }`, type: 'DynamicWherePlan' },
  ];
}

function propertyName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
}
