/**
 * The declarations that are run as they are written and with the code generated of them.
 *
 * Does: writes the text of a class of `@behavior` methods, in which every two options of the parts below meet at least once.
 * Does not: say what is right (the method as it is written is), or meet three options at once.
 * Takes as given: the options below can be written together, but for those `readable` and `writable` take out.
 */
import { pairwise, type Case } from './pairs';

export const READ = {
  /** The table beside the declaration: the same, with a column more, with a declared column less. */
  table: ['same', 'more', 'less'],
  read: ['find', 'findOne', 'findById', 'count', 'query', 'QUERY'],
  cond: ['none', 'const', 'arg', 'null', 'undefined', 'skip', 'list', 'op', 'or', 'orSkip', 'exists', 'existsSkip', 'sql', 'orUndefined', 'opUndefined'],
  select: ['none', 'call', 'model', 'star', 'alias', 'expression', 'join'],
  filter: ['none', 'const'],
  order: ['none', 'call', 'model'],
  page: ['none', 'limit', 'arg'],
  relation: ['none', 'hasMany', 'belongsTo', 'hasOne'],
  related: ['none', 'where', 'order', 'limit', 'select'],
  around: ['none', 'execute', 'find', 'transaction'],
} as const;
export const WRITE = {
  table: ['same', 'more', 'less'],
  write: ['create', 'createMany', 'update', 'updateMany', 'delete', 'upsert'],
  value: ['const', 'arg', 'null', 'undefined', 'skip', 'sql', 'more', 'document'],
  cond: ['const', 'arg', 'null', 'undefined', 'skip', 'list', 'or', 'orSkip', 'exists', 'existsSkip', 'sql', 'orUndefined', 'opUndefined'],
  filter: ['none', 'const'],
  returning: ['no', 'yes'],
  around: ['none', 'execute', 'method', 'outside'],
} as const;
/** Options with a value that may change after the code is generated: such a method runs as it is written, so that they are not among the pairs. */
export type Read = Omit<Case<typeof READ>, 'filter' | 'related' | 'order'> & { filter: string; related: string; order: string; query?: string };
export type Write = Omit<Case<typeof WRITE>, 'filter'> & { filter: string };
const LATER_READS: readonly (Partial<Case<typeof READ>> & Record<string, string>)[] = [
  { filter: 'now' }, { filter: 'now', read: 'count' }, { filter: 'now', read: 'findOne', cond: 'arg' }, { relation: 'hasMany', related: 'whereNow' }, { relation: 'belongsTo', related: 'whereNow' }, { cond: 'tupleUndefined' },
  { order: 'modelNow' }, { order: 'modelNow', cond: 'arg' }, { read: 'QUERY', query: 'now' }, { read: 'QUERY', query: 'now', cond: 'arg' },
] as never;
const LATER_WRITES = [{ filter: 'now', write: 'update', cond: 'arg' }, { filter: 'now', write: 'delete', cond: 'const' }, { filter: 'now', write: 'updateMany' }] as const;

export interface Made { readonly name: string; /** The names of the arguments of a call. */ readonly takes: readonly string[]; readonly parts: Readonly<Record<string, string>>; readonly calls: readonly (readonly unknown[])[]; readonly relation?: string; /** The method without the condition that a call of `undefined` leaves out. */ readonly twin?: string }

const has = (c: Record<string, string | undefined>, of: Record<string, readonly string[]>): boolean => Object.entries(of).every(([k, v]) => c[k] !== undefined && v.includes(c[k]!));
/** What cannot be written together. */
export const readable = (c: Partial<Case<typeof READ>>): boolean => ![
  { read: ['count'], select: ['call', 'star', 'alias', 'expression', 'join'] },
  { read: ['count'], order: ['call'] }, { read: ['count'], page: ['limit', 'arg'] }, { read: ['count'], relation: ['hasMany', 'belongsTo', 'hasOne'] },
  { read: ['findById', 'query'], cond: READ.cond.slice(1) }, { read: ['query'], select: ['call', 'star', 'alias', 'expression', 'join'] },
  { read: ['query'], order: ['call'] }, { read: ['query', 'findById', 'findOne'], page: ['limit', 'arg'] },
  { read: ['QUERY'], select: ['join'] },
  { relation: ['none'], related: READ.related.slice(1) }, { relation: ['belongsTo', 'hasOne'], related: ['limit'] },
].some((no) => has(c, no as never));

const CONDS: Record<string, { readonly text: (m: string, p: string) => string; readonly arg: string; readonly calls: readonly unknown[]; /** The same without what is left out. */ readonly omitted?: (m: string, p: string) => string }> = {
  none: { text: () => '', arg: '', calls: [] },
  const: { text: (m) => `[${m}.status, 'a']`, arg: '', calls: [] },
  arg: { text: (m) => `[${m}.status, v]`, arg: 'v: string', calls: ['a', 'zz'] },
  null: { text: (m) => `[${m}.status, v]`, arg: 'v: string | null', calls: ['a', null] },
  undefined: { text: (m) => `[${m}.status, v]`, arg: 'v?: string', calls: ['a', undefined] },
  skip: { text: (m) => `[${m}.status, v ?? SKIP]`, arg: 'v?: string', calls: ['a', undefined], omitted: () => '' },
  list: { text: (m) => `[${m}.id, v]`, arg: 'v: bigint[]', calls: [[1n, 3n], []] },
  op: { text: (m) => `{ ...${m}.n.gt(v) }`, arg: 'v: bigint', calls: [1n] },
  or: { text: (m) => `${m}.or([[${m}.status, 'b']], [[${m}.n, v]])`, arg: 'v: bigint', calls: [1n] },
  orSkip: { text: (m) => `${m}.or([[${m}.status, 'b']], [[${m}.n, v ?? SKIP]])`, arg: 'v?: bigint', calls: [1n, undefined], omitted: (m) => `${m}.or([[${m}.status, 'b']])` },
  exists: { text: (m, p) => `${m}.exists([[${p}.user_id, parentRef(${m}.id)], [${p}.title, v]])`, arg: 'v: string', calls: ['p1', 'zz'] },
  existsSkip: { text: (m, p) => `${m}.notExists([[${p}.user_id, parentRef(${m}.id)], [${p}.title, v ?? SKIP]])`, arg: 'v?: string', calls: ['p1', undefined], omitted: (m, p) => `${m}.notExists([[${p}.user_id, parentRef(${m}.id)]])` },
  sql: { text: () => 'sql`n + ${v} > 2`', arg: 'v: bigint', calls: [1n] },
  tupleUndefined: { text: (m) => `[[${m}.id, ${m}.n], [[1n, v], [2n, 2n]]]`, arg: 'v?: bigint', calls: [1n, undefined] },
  orUndefined: { text: (m) => `${m}.or([[${m}.status, 'b']], [[${m}.n, v]])`, arg: 'v?: bigint', calls: [1n, undefined] },
  opUndefined: { text: (m) => `{ ...${m}.status.eq(v) }`, arg: 'v?: string', calls: ['a', undefined] },
};

/** The names in a list of declared arguments. */
const namesOf = (args: readonly string[]): string[] => args.map((a) => /^\w+/.exec(a)![0]);
/** The conditions of a call: a list, or the object of the operators. */
const list = (c: string): string => (c.startsWith("{") ? c : `[${c}]`);
/** The columns of a model over a table that also has `note`, and never `gone`. */
const columns = (table: string, more: string): string => `  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
${more}${table === 'more' ? '' : '  @column.text() note?: string | null;\n'}${table === 'less' ? '  @column.text() gone?: string | null;\n' : ''}`;
const USER = '  @column.json<Doc>() doc?: Doc | null;\n  @column.text() name?: string | null;\n  @column.text() status?: string | null;\n  @column.bigint() n?: bigint | null;\n';
const POST = '  @column.bigint() user_id?: bigint;\n  @column.text() title?: string | null;\n';
const model = (name: string, table: string, options: readonly string[], body: string): string =>
  `@model('${table}'${options.length === 0 ? '' : `, { ${options.join(', ')} }`})\nclass ${name}Model extends DBModel {\n${body}}\nexport const ${name} = ${name}Model as typeof ${name}Model & ColumnsOf<${name}Model>;\n`;
const FILTER: Record<string, (m: string) => string[]> = {
  none: () => [], const: (m) => [`filter: () => [[${m}.n, [1n, 2n, 3n]]]`], now: (m) => [`filter: () => [[${m}.name, state.names]]`],
};

function readCase(c: Read, i: number): { text: string; method: string; made: Made } {
  const [u, p, name] = [`U${i}`, `P${i}`, `r${i}`];
  const cond = CONDS[c.cond];
  const related = { none: '', where: `where: () => [[${p}.title, ['p1', 'p2']]]`, whereNow: `where: () => [[${p}.title, state.titles]]`, order: `order: () => ${p}.id.desc()`, limit: `order: () => ${p}.id.asc(), limit: 1`, select: '' }[c.related]!;
  const ends = `${c.relation === 'belongsTo' ? `${u}.n` : `${u}.id`}, ${c.relation === 'belongsTo' ? `${p}.id` : `${p}.user_id`}`;
  const relation = c.relation === 'none' ? '' : `  @${c.relation}(() => [${ends}]${related === '' ? '' : `, { ${related} }`})\n  declare rel: Promise<${c.relation === 'hasMany' ? `${p}Model[]` : `${p}Model | null`}>;\n`;
  const query = c.read === 'QUERY' ? "  static QUERY = sql`SELECT * FROM sm_users WHERE n < ${9}`;\n" : '';
  const queryNow = '  static get QUERY() { return sql`SELECT * FROM sm_users WHERE n < ${state.top}`; }\n';
  const text = model(p, 'sm_posts', c.related === 'select' ? ["select: 'id, user_id, title'"] : [], columns(c.table, POST))
    + model(u, c.read === 'QUERY' ? `sm_q${i}` : 'sm_users', [
      ...FILTER[c.filter](u), ...(c.select === 'model' ? ["select: 'id, name, status, n'"] : []), ...(c.order === 'model' ? [`order: () => ${u}.id.desc()`] : []), ...(c.order === 'modelNow' ? [`order: () => (state.down ? ${u}.id.desc() : ${u}.id.asc())`] : []),
    ], columns(c.table, USER) + relation + (c.query === 'now' ? queryNow : query));
  const options = [
    ...({ none: [], call: ["select: 'id, name, n'"], model: [], star: ["select: '*'"], alias: ["select: 'id, n, name AS label'"], expression: ["select: 'id, n, UPPER(name) AS name'"], join: ["join: 'JOIN sm_posts ON sm_posts.user_id = sm_users.id'"] }[c.select]),
    ...(c.order === 'call' ? [`order: ${u}.id.desc()`] : []),
    ...({ none: [], limit: ['limit: 2'], arg: ['limit'] }[c.page]),
  ];
  const args = [cond.arg, ...(c.page === 'arg' ? ['limit?: Int'] : [])].filter((a) => a !== '');
  const opts = options.length === 0 ? '' : `, { ${options.join(', ')} }`;
  const body = (condText: string): string => {
  const call = c.read === 'query' ? `${u}.query('SELECT * FROM sm_users ORDER BY id')` : c.read === 'findById' ? `${u}.findById({ values: [[1n], [3n]] }${opts})` : `${u}.${c.read === 'QUERY' ? 'find' : c.read}(${list(condText)}${opts})`;
  const load = c.relation === 'none' ? '' : c.read === 'findOne' ? '    await rows?.rel;\n' : '    for (const row of rows) await row.rel;\n';
  return `    const rows = await ${call};\n${load}    return rows;\n  }\n`;
  };
  const signed = (n: string, a: readonly string[], t: string): string => `  @behavior static async ${n}(${a.join(', ')}) {\n${body(t)}`;
  const given = cond.arg === '' ? [[]] : cond.calls.map((v) => [v]);
  return {
    text, method: signed(name, args, cond.text(u, p)) + (cond.omitted === undefined ? '' : signed(`${name}t`, args.slice(1), cond.omitted(u, p))),
    made: { name, takes: namesOf(args), parts: c, calls: c.page === 'arg' ? given.flatMap((g) => [[...g, 1], g]) : given, ...(cond.omitted === undefined ? {} : { twin: `${name}t` }), ...(c.relation === 'none' ? {} : { relation: 'rel' }) },
  };
}

function writeCase(c: Write, i: number): { text: string; method: string; made: Made } {
  const [u, p, name] = [`W${i}`, `V${i}`, `w${i}`];
  const text = model(p, 'sm_posts', [], columns(c.table, POST)) + model(u, 'sm_users', FILTER[c.filter](u), columns(c.table, USER));
  const cond = CONDS[c.cond];
  const VALUES: Record<string, { readonly arg: string; readonly text: string; readonly calls: readonly unknown[] }> = {
    const: { arg: '', text: "'z'", calls: [] }, arg: { arg: 'x: string', text: 'x', calls: ['z'] }, null: { arg: 'x: string | null', text: 'x', calls: ['z', null] },
    undefined: { arg: 'x?: string', text: 'x', calls: ['z', undefined] }, skip: { arg: 'x?: string', text: 'x ?? SKIP', calls: ['z', undefined] }, sql: { arg: '', text: "dbRaw(\"'raw'\")", calls: [] },
    document: { arg: 'x: Doc', text: 'x', calls: [{ a: 1 }, { a: 1, more: 'kept' }] },
    more: { arg: 'x: { name: string }', text: 'x.name', calls: [{ name: 'z', status: 'more' }] },
  };
  const value = VALUES[c.value];
  // A document goes to a column of its own; it may have a field its type has not.
  const column = c.value === 'document' ? 'doc' : 'name';
  const many = c.write === 'createMany' || c.write === 'updateMany';
  const takes = c.write === 'update' || c.write === 'delete';
  const returning = c.returning === 'yes' ? 'returning: true' : '';
  const opts = (...o: string[]): string => { const all = [...o, returning].filter((x) => x !== ''); return all.length === 0 ? '' : `, { ${all.join(', ')} }`; };
  const type = value.arg.replace('x', column).replace(/^name: \{ name: string \}$/, 'name: string');
  const each = { const: "'z'", arg: 'r.name', null: 'r.name', undefined: 'r.name', skip: 'r.name ?? SKIP', sql: "dbRaw(\"'raw'\")", more: 'r.name', document: 'r.doc' }[c.value];
  const call = (condText: string): string => ({
    create: `${u}.create([[${u}.status, 'c'], [${u}.${column}, ${value.text}]]${opts()})`,
    createMany: `${u}.createMany(rows.map((r) => [[${u}.n, r.id], [${u}.${column}, ${each}]] as const)${opts()})`,
    update: `${u}.update(${list(condText)}, [[${u}.${column}, ${value.text}]]${opts()})`,
    updateMany: `${u}.updateMany(rows.map((r) => [[${u}.id, r.id], [${u}.${column}, ${each}]] as const), { ${['keyColumns: ' + `${u}.id`, returning].filter((x) => x !== '').join(', ')} })`,
    delete: `${u}.delete(${list(condText)}${opts()})`,
    upsert: `${u}.create([[${u}.id, 1n], [${u}.${column}, ${value.text}]]${opts(`onConflict: ${u}.id`, "onConflictUpdate: 'all'")})`,
  }[c.write]);
  const args = many ? [`rows: { id: bigint${type === '' ? '' : `; ${type}`} }[]`] : [takes ? cond.arg : '', c.write === 'delete' ? '' : value.arg].filter((a) => a !== '');
  // A required argument does not follow one that may be left out.
  const required = args.map((a) => (args.length > 1 && a.includes('?:') && a !== args[args.length - 1] ? a.replace('?:', ':').replace(/$/, ' | undefined') : a));
  const rows = (v: unknown): unknown[][] => [[[1n, 2n].map((id) => (value.arg === '' ? { id } : c.value === 'more' ? { id, ...(v as object) } : v === undefined ? { id } : { id, [column]: v }))]];
  const calls = many ? [...(value.calls.length === 0 ? [undefined] : value.calls).flatMap(rows), [[]]]
    : (takes && cond.arg !== '' ? cond.calls.map((v) => [v]) : [[]]).flatMap((g) => (c.write === 'delete' || value.arg === '' ? [g] : value.calls.map((x) => [...g, x])));
  const signed = (n: string, a: readonly string[], t: string): string => `  @behavior static async ${n}(${a.join(', ')}) {\n    return await ${call(t)};\n  }\n`;
  const twin = takes && cond.omitted !== undefined;
  return { text, method: signed(name, required, cond.text(u, p)) + (twin ? signed(`${name}t`, required.slice(1), cond.omitted!(u, p)) : ''), made: { name, takes: namesOf(required), parts: c, calls, ...(twin ? { twin: `${name}t` } : {}) } };
}
export const writable = (c: Partial<Case<typeof WRITE>>): boolean => ![
  { write: ['create', 'createMany', 'updateMany', 'upsert'], cond: WRITE.cond.slice(1) }, { write: ['delete'], value: WRITE.value.slice(1) },
  // A write whose only condition may be left out is refused, both ways.
  { write: ['update', 'delete'], cond: ['skip'] },
].some((no) => has(c, no as never));

/** The text of the class, and what to call; `keep` says which of the methods are in it. */
export function source(root: string, keep: (parts: Made['parts']) => boolean = () => true): { readonly text: string; readonly made: readonly Made[] } {
  const none = <P extends Record<string, readonly string[]>>(parts: P): Record<string, string> => Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, v[0]]));
  const reads = [...pairwise(READ, readable), ...LATER_READS.map((c) => ({ ...none(READ), ...c }))] as Read[];
  const writes = [...pairwise(WRITE, writable), ...LATER_WRITES.map((c) => ({ ...none(WRITE), ...c }))] as Write[];
  const all = [...reads.map(readCase), ...writes.map(writeCase)].filter((a) => keep(a.made.parts));
  return {
    made: all.map((a) => a.made),
    text: `import { behavior, type Float, type Int } from 'behavior-contracts';
import { belongsTo, column, DBModel, dbRaw, hasMany, hasOne, model, parentRef, SKIP, sql, type ColumnsOf } from '${root}';
/** What a declaration reads when it is used: it changes after the code is generated. */
type Doc = { a: Float };
export const state = { names: ['Ada', 'Bob', 'Cy'], titles: ['p1'], down: false, top: 9n };
${all.map((a) => a.text).join('')}export class Matrix {
${all.map((a) => a.method).join('')}}
`,
  };
}
