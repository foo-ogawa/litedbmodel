/**
 * Phase F-1 (#104) — the decorator metadata ADAPTER: the column types and the relation targets the generator of code
 * reads from a model's decorators.
 *
 * Note: a column's SQL type comes from the `@column.*` family it declares — either through the family's
 * `sqlCast` (`@column.bigint()` → `BIGINT`), or through the token a cast-free family states
 * (`@column.text()` → `TEXT`, `@column.float()` → `DOUBLE`) — exactly the adapter's column-type mapping
 * under test.
 */

import { DBModel, type ColumnsOf } from '../../src';
import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { model, column, hasMany, belongsTo, hasOne } from '../../src/decorators';
import { createColumn } from '../../src/Column';
import { deriveModelColumns, columnSqlType, tableNameOf, relationDeclOf, modelColumnResolver, type ModelClassLike } from '../../src/scp/decorator-adapter';
import { getRelationMeta } from '../../src/decorators';

// ── Representative README models ─────────────────────────────────────────────────────────────────

@model('users')
class User extends DBModel {
  // `@column` installs a STATIC accessor per column at runtime; this names its TYPE so a
  // static reference (User.id) is CHECKED instead of resolving to an implicit any.
  declare static id: ColumnsOf<User>['id'];
  declare static is_active: ColumnsOf<User>['is_active'];
  declare static created_at: ColumnsOf<User>['created_at'];
  declare static big_id: ColumnsOf<User>['big_id'];
  declare static ext_id: ColumnsOf<User>['ext_id'];
  declare static metadata: ColumnsOf<User>['metadata'];
  declare static birth_date: ColumnsOf<User>['birth_date'];
  declare static tags: ColumnsOf<User>['tags'];
  @column.bigint() id?: bigint;
  @column.text() name?: string;
  @column.boolean() is_active?: boolean;
  @column.datetime() created_at?: string;
  @column.bigint() big_id?: bigint;
  @column.uuid() ext_id?: string;
  @column.json() metadata?: Record<string, unknown>;
  @column.date() birth_date?: string;
  @column.stringArray() tags?: string[];

  @hasMany(() => [User.id, Post.author_id], {
    order: () => Post.created_at.desc(),
    limit: 10,
    hardLimit: 500,
  })
  declare recentPosts: Promise<Post[]>;

  @hasOne(() => [User.id, Profile.user_id])
  declare profile: Promise<Profile | null>;
}

@model('posts')
class Post extends DBModel {
  static SELECT_COLUMN = '*';
  // `@column` installs a STATIC accessor per column at runtime; this names its TYPE so a
  // static reference (Post.id) is CHECKED instead of resolving to an implicit any.
  declare static id: ColumnsOf<Post>['id'];
  declare static author_id: ColumnsOf<Post>['author_id'];
  declare static title: ColumnsOf<Post>['title'];
  declare static created_at: ColumnsOf<Post>['created_at'];
  @column.bigint() id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
  @column.datetime() created_at?: string;

  @belongsTo(() => [Post.author_id, User.id])
  declare author: Promise<User | null>;
}

@model('profiles')
class Profile extends DBModel {
  static SELECT_COLUMN = '*';
  // `@column` installs a STATIC accessor per column at runtime; this names its TYPE so a
  // static reference (Profile.id) is CHECKED instead of resolving to an implicit any.
  declare static id: ColumnsOf<Profile>['id'];
  declare static user_id: ColumnsOf<Profile>['user_id'];
  declare static bio: ColumnsOf<Profile>['bio'];
  @column.bigint() id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() bio?: string;
}

const registry: Record<string, unknown> = { User, Post, Profile };
const resolve = (name: string) => registry[name] as never;
/** The relations of `model` as the generator of code reads them. */
const declsOf = (model: ModelClassLike, target: (name: string) => ModelClassLike) => getRelationMeta(model).map((rel) => relationDeclOf(rel, target).decl);

// ── 1. Column-type mapping (every README @column.* type family) ──────────────────────────────────

// @verifies COL-1, TYPE-1
describe('F1 columns — @column.* → SCP static columns SQL-type token', () => {
  it('maps each decorator type family to its SQL-type token (uuid/json/date/array pinned)', () => {
    const cols = deriveModelColumns(User as never);
    expect(cols).toEqual({
      users: {
        id: 'BIGINT',
        name: 'TEXT', // no sqlCast: the token the family states
        is_active: 'BOOLEAN',
        created_at: 'TIMESTAMP',
        big_id: 'BIGINT',
        ext_id: 'UUID',
        metadata: 'JSONB',
        birth_date: 'DATE',
        tags: 'TEXT[]',
      },
    });
  });

  it("columnSqlType takes the family's cast, else the token the family states, and refuses a column with neither", () => {
    expect(columnSqlType('x', { columnName: 'x', sqlCast: 'boolean' })).toBe('BOOLEAN');
    expect(columnSqlType('x', { columnName: 'x', baseSqlType: 'DOUBLE' })).toBe('DOUBLE');
    expect(() => columnSqlType('x', { columnName: 'x' })).toThrow(/the column 'x' states no SQL type/);
  });

  it('every produced token is accepted by coltype (fail-closed): a bogus family throws', () => {
    expect(() => columnSqlType('x', { columnName: 'x', sqlCast: 'geometry' })).toThrow(/the column 'x' states no SQL type \('geometry' is not one\)/);
  });

  it('tableNameOf uses TABLE_NAME, else the model name lowercased', () => {
    expect(tableNameOf(User as never)).toBe('users');
    expect(tableNameOf({ name: 'FooBar' })).toBe('foobar');
  });
});

// ── 2. Reads: column-type mapping surviving the retired read-AUTHORING generation ─────────────────
//
// F1's read tests proved "the adapter-generated READ bundle is byte-identical to the hand-written SCP
// behavior" — that comparison drove `findAuthoring`/`countAuthoring`/`compileReadContract`/`emitRead`/
// `compileEager` (the SCP recorder/programmatic-compile authoring surface), which behavior-contracts
// removed with NO replacement (bc 0.11.2 migration). There is no substitute read-bundle generator to
// drive instead, so every byte-identity-of-a-generated-READ-bundle test below is deleted (one-line
// comment naming the removed feature each). The adapter's OWN translation — `deriveModelColumns` /
// `columnSqlType` — is untouched by the removal and stays covered by the "F1 columns" describe above.

// @verifies COL-1, TYPE-1
describe('F1 reads — find/findOne/findById/count byte-identical to hand-written SCP', () => {
  // DELETED: 'find with a WHERE condition + order' — drove findAuthoring+emitRead+compileReadContract (removed read-authoring surface, no replacement).
  // DELETED: 'findById (identity WHERE) and findOne (identity WHERE) share the find authoring' — same (removed read-authoring surface).
  // DELETED: 'find with a SKIP-optional condition (when(ne(...), ...))' — same; also used the removed WHERE-sugar `when`/`ne`.
  // DELETED: 'find with limit + offset' — same (removed read-authoring surface).
  // DELETED: 'find with an IN-subquery condition (Phase E-1 sugar)' — same; also used the removed WHERE-sugar `inSubquery`/`col`/`parentRef`.
  // DELETED: 'count with a WHERE condition' — same (removed read-authoring surface).
  // DELETED: 'a QUERY view-model read (queryView → Select cte/cteParams) via the adapter' — same; also used the removed `queryView`.
  // DELETED: 'find with a GROUP BY port (group) — byte-identical' — same (removed read-authoring surface).

  it('deriveModelColumns maps the non-text[] array column families (int[] / numeric[] / boolean[]) for a find-shaped model', () => {
    // DELETED (renamed from 'projects the non-text[] array column families … — byte-identical, array
    // outType'): the byte-identity-of-a-generated-READ-bundle half drove `findAuthoring`+`emitRead`
    // (removed read-authoring surface, no replacement). The COLUMN-TYPE half survives directly against
    // `deriveModelColumns` (no read-bundle generation involved) — the same array-family mapping the
    // adjacent 'deriveModelColumns maps every array family' test proves generically, pinned here to the
    // SAME model shape (with a plain `id`) the retired read test used.
    @model('array_cols')
    class ArrayCols {
      @column.bigint() id?: bigint;
      @column.intArray() ints?: number[];
      @column.numericArray() nums?: number[];
      @column.booleanArray() flags?: boolean[];
      @column.stringArray() texts?: string[];
    }
    expect(deriveModelColumns(ArrayCols as never)).toEqual({
      array_cols: { id: 'BIGINT', ints: 'INT[]', nums: 'NUMERIC[]', flags: 'BOOLEAN[]', texts: 'TEXT[]' },
    });
  });

  it('deriveModelColumns maps every array family to its array token', () => {
    @model('arr2')
    class Arr2 {
      @column.intArray() a?: number[];
      @column.numericArray() b?: number[];
      @column.booleanArray() c?: boolean[];
      @column.stringArray() d?: string[];
    }
    expect(deriveModelColumns(Arr2 as never)).toEqual({ arr2: { a: 'INT[]', b: 'NUMERIC[]', c: 'BOOLEAN[]', d: 'TEXT[]' } });
  });
});

// ── 3. Relations: the target of a relation ─────────────────────────────────────────────────────

// @verifies CRUD-5, CRUD-6, SQL-2
describe('F1 relations — the target model of @hasMany', () => {
  it('a target is the model its key column belongs to, not another model of the same class name', () => {
    const other = { Post: Profile } as Record<string, unknown>;
    const decls = declsOf(User as never, (name) => other[name] as never);
    expect(decls.map((d) => d.targetTable).sort()).toEqual(['posts', 'profiles']);
  });

  it('a target key made with createColumn is resolved by class name', () => {
    @model('bare_owner')
    class BareOwner extends DBModel {
      declare static id: ColumnsOf<BareOwner>['id'];
      @column.bigint() id?: bigint;
      @hasMany(() => [BareOwner.id, createColumn('author_id', 'posts', 'Post')]) declare posts: Promise<Post[]>;
    }
    expect(declsOf(BareOwner as never, resolve)).toMatchObject([{ targetTable: 'posts', targetKey: 'author_id' }]);
  });
});

// ── RED proof: a WRONG column-type mapping diverges the resolved column type ───────────────────────

// @verifies COL-1, TYPE-1
describe('F1 RED proof — a wrong column-type mapping diverges from the correct one / fails closed', () => {
  it('declaring id with another family resolves a different SQL type for the column', () => {
    // The same column of the same table, declared as an integer and as a float: the types the two
    // declarations resolve to differ — the divergence a wrong declaration produces downstream (an
    // integer reads as a bigint, a float as a number).
    @model('users')
    class FloatIdUser {
      @column.float() id?: number;
    }
    const correct = modelColumnResolver(User as never)!;
    const wrong = modelColumnResolver(FloatIdUser as never)!;
    expect(correct('users', 'id')).toBe('BIGINT');
    expect(wrong('users', 'id')).toBe('DOUBLE');
    expect(correct('users', 'id')).not.toBe(wrong('users', 'id'));
  });

  it('a wrong SQL family for a column throws at derive (fail-closed, never a silent wrong bundle)', () => {
    expect(() => columnSqlType('c', { columnName: 'c', sqlCast: 'not-a-family' })).toThrow();
  });
});
