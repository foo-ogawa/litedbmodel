/**
 * What a declaration gives (`where` and `order` of a relation, `filter` of a model) goes into the emitted statement with
 * its values: each value is written in the declaration, and any other is rejected by name.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { column, createMiddleware, DBModel, dbNotNull, dbTupleIn, hasMany, model, parentRef, SKIP, sql, type Conds } from '../../src';
import { createColumn } from '../../src/Column';
import { emitBehaviorModule, type EndpointSet, type ModelClassLike } from '../../src/scp';

const outside: { org: string; list: string[]; on: boolean; col: string; fn: string } = { org: 'acme', list: ['a'], on: false, col: 'status', fn: 'exists' };
const STATUS = { live: 'live' };
@model('wc_tag')
class TagModel extends DBModel {
  @column.number() note_ref?: number;
  @column.text('tag_kind') kind?: string;
}
const Tag = TagModel as any;
const scoped = (N: any, conds: [unknown, unknown][]): never => N.exists(conds.map(([c]) => [c, outside.org]));
const Config: { OrgId?: string } = {};
const SortColumn = createColumn('id', 'wc_note', 'NoteModel');

const org = (): string => outside.org;
const held = { by: createColumn('id', 'wc_note', 'NoteModel') };

/** The source of a read of the parents with their children, whose relation declares `where` and whose model `filter`. */
function emitted(declared: { where?: (N: any) => Conds; order?: (N: any) => any; filter?: (N: any) => Conds }, endpoints?: (P: ModelClassLike, N: ModelClassLike) => EndpointSet, dialect: 'sqlite' | 'postgres' | 'mysql' = 'sqlite'): string {
  const { where, order, filter } = declared;
  const N: any = {};
  // The functions name the columns through `Note`, as a declaration does; their text is what the emitter reads.
  const bind = (f: ((N: any) => any) | undefined): (() => any) | undefined => {
    if (f === undefined) return undefined;
    const g = (): any => f(N.is);
    g.toString = () => f.toString().replace(/^\(?\w+\)?\s*=>/, '() =>');
    return g;
  };
  @model('wc_note', { ...(filter === undefined ? {} : { filter: bind(filter)! }) })
  class NoteModel extends DBModel {
    @column.number({ primaryKey: true }) id?: number;
    @column.number() owner_id?: number;
    @column.text() org?: string;
    @column.text() status?: string;
    @column.json() doc?: { a: unknown };
  }
  N.is = NoteModel;
  @model('wc_owner')
  class OwnerModel extends DBModel {
    @column.number({ primaryKey: true }) id?: number;
    @hasMany(() => [(OwnerModel as any).id, (NoteModel as any).owner_id], { where: bind(where), order: bind(order) })
    declare notes: Promise<NoteModel[]>;
  }
  const [P, C] = [OwnerModel, NoteModel] as unknown as ModelClassLike[];
  return emitBehaviorModule({
    behavior: 'Notes',
    dialect,
    leafImport: 'litedbmodel/scp',
    models: () => C,
    endpoints: endpoints?.(P, C) ?? { owners: { kind: 'read', model: P, with: ['notes'] } as never },
  }).source;
}

describe('a condition of a declaration, in the emitted code', () => {
  it.each<[string, (N: any) => Conds, string]>([
    ['a text', (N) => [[N.status, 'live']], '"live"'],
    ['a number', (N) => [[N.owner_id, -1]], '-1'],
    ['a list', (N) => [[N.status, ['live', 'new']]], 'live'],
    ['null', (N) => [[N.status, null]], 'status IS NULL'],
    ['a helper', (N) => [[N.status, dbNotNull()]], 'status IS NOT NULL'],
    ['a text of columns', (N) => [[`${N.owner_id} > ?`, 3]], 'owner_id > ?'],
    ['a sql tag', (N) => [sql`${N.status} = ${'live'}`], 'status = ?'],
    ['or', (N) => [DBModel.or([[N.status, 'live']], [[N.owner_id, 2]]) as never], ' OR '],
    ['a condition that is left out', (N) => [SKIP, [N.status, 'live']], '"live"'],
    ['a sum of texts', (N) => [[N.status, 'li' + 'ge']], '"lige"'],
    ['a document', (N) => [[N.doc, { a: 1 }]], 'doc'],
    ['a raw text', (N) => [sql`${N.owner_id} > ${sql.raw('now()')}`], 'owner_id > now()'],
    ['a column with its table', (N) => [sql`${sql.ref(N.owner_id)} > ${3}`], 'wc_note.owner_id > ?'],
    ['the columns and the table of another model', (N) => [sql`${N.id} IN (SELECT ${Tag.note_ref} FROM ${Tag} WHERE ${Tag.note_ref} > ${1})`], 'SELECT note_ref FROM wc_tag'],
    ['a list of tuples', () => [['__tuple__', dbTupleIn(['id'], [[1]])]], 'id'],
    ['a subquery', (N) => [N.inSubquery([N.id, Tag.note_ref], [[Tag.kind, 'x']])], 'IN (SELECT wc_tag.note_ref FROM wc_tag WHERE wc_tag.tag_kind = ?)'],
    ['a subquery of two keys', (N) => [N.notInSubquery([[N.id, Tag.note_ref], [N.status, Tag.kind]])], 'NOT IN (SELECT wc_tag.note_ref, wc_tag.tag_kind FROM wc_tag)'],
    ['exists', (N) => [N.exists([[Tag.note_ref, parentRef(N.id)], [Tag.kind, 'x']])], 'EXISTS (SELECT 1 FROM wc_tag WHERE wc_tag.note_ref = wc_note.id AND wc_tag.tag_kind = ?)'],
    ['a condition of a subquery that is left out', (N) => [N.exists([[Tag.note_ref, parentRef(N.id)], [Tag.kind, SKIP]])], 'EXISTS (SELECT 1 FROM wc_tag WHERE wc_tag.note_ref = wc_note.id)'],
    ['a function with a return', (N) => { return [[N.status, 'live']]; }, '"live"'],
  ])('%s is written', (_name, conds, text) => {
    expect(emitted({ where: conds })).toContain(text);
    expect(emitted({ filter: conds })).toContain(text);
  });

  it.each<[string, (N: any) => Conds, string]>([
    ['a property', (N) => [[N.org, outside.org]], 'outside.org'],
    ['a member of a constant', (N) => [[N.status, STATUS.live]], 'STATUS.live'],
    ['a call', (N) => [[N.org, org()]], 'org()'],
    ['one of a list', (N) => [[N.org, ['acme', outside.org]]], 'outside.org'],
    ['a value in a text', (N) => [[`${N.org} = '${outside.org}'`]], 'outside.org'],
    ['a value in a sql tag', (N) => [sql`${N.org} = ${outside.org}`], 'outside.org'],
    ['a value in or', (N) => [DBModel.or([[N.status, 'live']], [[N.org, outside.org]]) as never], 'outside.org'],
    ['a choice', (N) => [outside.on ? [N.org, 'a'] : [N.org, 'b']], 'outside.on'],
    ['a time', (N) => [[N.org, String(Date.now())]], 'String(Date.now())'],
    ['a column by its text', (N) => [[`${outside.col} = ?`, N.id && 'x']], 'outside.col'],
    ['a text that is the name of a column now', () => [[`${outside.col} = ?`, 'x']], 'outside.col'],
    ['a value of a document', (N) => [[N.doc, { a: outside.org }]], 'outside.org'],
    ['a value in a subquery', (N) => [N.inSubquery([N.id, Tag.note_ref], [[Tag.kind, outside.org]])], 'outside.org'],
    ['a value in exists', (N) => [N.exists([[Tag.note_ref, parentRef(N.id)], [Tag.kind, outside.org]])], 'outside.org'],
    ['a subquery by a name that is held', (N) => [N[outside.fn]([[Tag.kind, 'x']])], 'outside.fn'],
    ['a function that gives a subquery', (N) => [scoped(N, [[Tag.kind, 'x']])], 'scoped(N'],
    ['a null in a sql tag', (N) => [sql`${N.org} = ${Config.OrgId}`], 'Config.OrgId'],
    ['a column in a sql tag, held by a name like a class', () => [sql`${SortColumn} = ${1}`], 'SortColumn'],
    ['a condition that may not be there', (N) => (outside.on ? [[N.org, outside.org]] : undefined) as never, 'outside.on'],
    ['a function with more than a return', (N) => { const at = outside.org; return [[N.org, at]]; }, `a function that is not one 'return'`],
  ])('%s that is not written there is rejected, with its place and what to write', (_name, conds, text) => {
    for (const declared of [{ where: conds }, { filter: conds }]) {
      const message = ((): string => { try { emitted(declared); return ''; } catch (e) { return (e as Error).message; } })();
      expect(message).toContain(text);
      expect(message).toContain('where' in declared ? `the 'where' of relation 'notes'` : `the 'filter' of model 'NoteModel'`);
      expect(message).toContain('Write the value itself');
      expect(message).toContain('where' in declared ? 'read NoteModel by an endpoint of its own' : 'give it to each endpoint of NoteModel');
    }
  });

  it.each<[string, (N: any) => unknown, string]>([
    ['a column', (N) => N.id.desc(), 'ORDER BY id DESC'],
    ['a list', (N) => [N.status.asc(), N.id.descNullsLast()], 'ORDER BY status ASC, id DESC NULLS LAST'],
  ])('the order of a relation: %s is written', (_name, order, text) => {
    expect(emitted({ order })).toContain(text);
  });

  it.each<[string, (N: any) => unknown, string]>([
    ['a choice', (N) => (outside.on ? N.id.desc() : N.id.asc()), 'outside.on'],
    ['a column that is held by another name', () => held.by.asc(), 'held.by.asc()'],
    ['a list with one', (N) => [N.id.asc(), held.by.desc()], 'held.by.desc()'],
  ])('the order of a relation: %s is rejected', (_name, order, text) => {
    expect(() => emitted({ order })).toThrow(new RegExp(`the 'order' of relation 'notes': '.*${text.replace(/[.()]/g, '\\$&')}.* is not written in the declaration itself, .* Write the order itself there`));
  });

  const id = [{ column: 'id', op: 'eq', param: 'id' }];
  const ENDPOINTS: readonly [string, (model: unknown) => object][] = [
    ['find', (model) => ({ kind: 'read', model, where: id })],
    ['update', (model) => ({ kind: 'update', model, set: [{ column: 'status', param: 'status' }], where: id })],
    ['delete', (model) => ({ kind: 'delete', model, where: id })],
    ['updateMany', (model) => ({ kind: 'updateMany', model, param: 'rows', keyColumns: ['id'], columns: ['status'] })],
    ['delete', (model) => ({ kind: 'deleteMany', model, param: 'ids', keyColumn: 'id' })],
  ];

  it('the order of a relation: a text that is the name of a column now is rejected', () => {
    expect(() => emitted({ order: () => `${outside.col} DESC` })).toThrow(/outside\.col/);
    expect(emitted({ order: (N) => `${N.status} DESC` })).toContain('ORDER BY status DESC');
  });

  it('a hook of count is of no endpoint', () => {
    const remove = DBModel.use(createMiddleware({ count: async (_model: unknown, next: (...a: unknown[]) => unknown, ...args: unknown[]) => next(...args) } as never) as never);
    try {
      expect(emitted({})).toContain('wc_note');
    } finally {
      remove();
    }
  });

  it('a filter is asked by every endpoint that takes it, and a relation only where it is read', () => {
    const outer = (N: any): Conds => [[N.org, outside.org]];
    for (const [, endpoint] of ENDPOINTS) {
      for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
        expect(() => emitted({ filter: outer }, (_P, N) => ({ one: endpoint(N) as never }), dialect)).toThrow(/the 'filter' of model 'NoteModel': 'outside\.org' is not written/);
      }
    }
    expect(emitted({ where: outer, filter: outer }, (P) => ({ one: { kind: 'read', model: P, where: id } as never }))).toContain('wc_owner');
    expect(emitted({ filter: outer }, (_P, model) => ({ one: { kind: 'create', model, values: [{ column: 'org', param: 'org' }] } as never }))).toContain('INSERT INTO wc_note');
  });

  it('a read of a model that has an order gives its own', () => {
    @model('wc_ordered', { order: () => (outside.on ? (OrderedModel as any).id.desc() : undefined) })
    class OrderedModel extends DBModel {
      @column.number({ primaryKey: true }) id?: number;
    }
    class StaticModel extends DBModel {
      static TABLE_NAME = 'wc_static';
      protected static DEFAULT_ORDER = 'id DESC' as never;
    }
    column.number({ primaryKey: true })(StaticModel.prototype as never, 'id');
    const emit = (endpoint: object): string => emitted({}, () => ({ one: endpoint as never }));
    for (const model of [OrderedModel, StaticModel]) {
      expect(() => emit({ kind: 'read', model, limit: 10 })).toThrow(new RegExp(`endpoint 'one': model '${model.name}' has an 'order', which the generated code would not use: give the endpoint its 'order'`));
      expect(emit({ kind: 'read', model, order: 'id DESC', limit: 10 })).toContain('ORDER BY id DESC LIMIT 10');
      expect(emit({ kind: 'delete', model, where: id })).toContain('DELETE FROM');
    }
    // A relation does not take the order of the model it reads, in DBModel either.
    @model('wc_of_ordered')
    class ParentModel extends DBModel {
      @column.number({ primaryKey: true }) id?: number;
      @hasMany(() => [(ParentModel as any).id, (OrderedModel as any).id])
      declare all: Promise<OrderedModel[]>;
    }
    expect(emit({ kind: 'read', model: ParentModel, with: ['all'] })).toContain('wc_ordered');
  });

  it('a filter that a static getter gives names the columns through the class itself', () => {
    const of = (value: () => unknown): string => {
      class GetterModel extends DBModel {
        static TABLE_NAME = 'wc_getter';
        static get FIND_FILTER(): any { return value(); }
      }
      column.text()(GetterModel.prototype as never, 'status');
      return emitted({}, () => ({ one: { kind: 'read', model: GetterModel } as never }));
    };
    expect(() => of(() => [])).toThrow(/'value\(\)' is not written/);
    class OwnModel extends DBModel {
      static TABLE_NAME = 'wc_getter';
      static get FIND_FILTER(): any { return [[(this as any).status, 'live']]; }
    }
    column.text()(OwnModel.prototype as never, 'status');
    (OwnModel as any).status = createColumn('status', 'wc_getter', 'OwnModel');
    expect(emitted({}, () => ({ one: { kind: 'read', model: OwnModel } as never }))).toContain('status = ?');
  });

  it('a model that is a query is read by the view of an endpoint, and not without one', () => {
    @model('wc_view')
    class ViewModel extends DBModel {
      @column.number({ primaryKey: true }) id?: number;
      @column.text() status?: string;
      static QUERY = "SELECT id, status FROM wc_note WHERE status = 'live'";
    }
    const view = { query: ViewModel.QUERY, alias: 'wc_view' };
    const emit = (endpoint: object): string => emitted({}, () => ({ one: endpoint as never }));
    for (const [, endpoint] of ENDPOINTS) expect(() => emit(endpoint(ViewModel))).toThrow(/endpoint 'one': model 'ViewModel' is defined by its QUERY, which the generated code would not run/);
    expect(() => emit({ kind: 'read', model: ViewModel.withQuery(sql`SELECT id, status FROM wc_note WHERE id = ${1}`) })).toThrow(/defined by its QUERY/);
    expect(emit({ kind: 'read', model: ViewModel, view })).toContain("WITH wc_view AS (SELECT id, status FROM wc_note WHERE status = 'live')");

    @model('wc_reader')
    class ReaderModel extends DBModel {
      @column.number({ primaryKey: true }) id?: number;
      @hasMany(() => [(ReaderModel as any).id, (ViewModel as any).id])
      declare views: Promise<ViewModel[]>;
    }
    expect(() => emit({ kind: 'read', model: ReaderModel, with: ['views'] })).toThrow(/relation 'views': model 'ViewModel' is defined by its QUERY/);
  });

  it('a method hook of a registered middleware is not left out without a word', () => {
    for (const [hook, endpoint] of ENDPOINTS) {
      const Hooked = createMiddleware({ [hook]: async (_model: unknown, next: (...a: unknown[]) => unknown, ...args: unknown[]) => next(...args) } as never);
      const emit = (): string => emitted({}, (_P, N) => ({ one: endpoint(N) as never }));
      const remove = DBModel.use(Hooked as never);
      try {
        expect(emit).toThrow(new RegExp(`endpoint 'one': middleware '\\w+' has a '${hook}' hook, which the generated code would not run`));
        // A hook of another method, and of the statements, is of no endpoint here.
        expect(emitted({}, (_P, model) => ({ one: { kind: 'create', model, values: [{ column: 'org', param: 'org' }] } as never }))).toContain('INSERT');
      } finally {
        remove();
      }
      expect(emit()).toContain('wc_note');
    }
    const remove = DBModel.use(createMiddleware({ execute: async (next: (...a: unknown[]) => unknown, ...args: unknown[]) => next(...args) } as never) as never);
    try {
      expect(emitted({})).toContain('wc_note');
    } finally {
      remove();
    }
  });
});
