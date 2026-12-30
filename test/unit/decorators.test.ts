/**
 * Decorators Tests
 */

import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import {
  column,
  model,
  getColumnMeta,
  getSqlCastMap,
} from '../../src/decorators';
import { DBModel } from '../../src/DBModel';
import { DBCast } from '../../src/DBValues';
import { isColumn, type ColumnsOf } from '../../src/Column';
import * as litedbmodel from '../../src';

// @verifies COL-1, COL-2-01, COL-4-01, COL-5, MODEL-2-01, FR-023-01
describe('decorators', () => {
  describe('@column', () => {
    it('should register column with same name as property', () => {
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.text() name?: string;
      }

      const meta = getColumnMeta(TestModel);
      expect(meta).toBeDefined();
      expect(meta!.get('id')?.columnName).toBe('id');
      expect(meta!.get('name')?.columnName).toBe('name');
    });

    it('should register column with custom name', () => {
      class TestModel extends DBModel {
        @column.bigint('user_id') id?: bigint;
        @column.text('user_name') name?: string;
      }

      const meta = getColumnMeta(TestModel);
      expect(meta!.get('id')?.columnName).toBe('user_id');
      expect(meta!.get('name')?.columnName).toBe('user_name');
    });
  });

  describe('@column type conversions', () => {
    it('@column.boolean should convert to boolean', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.boolean() is_active?: boolean;
      }

      const instance = new TestModel();
      (instance as any).is_active = 't';
      instance.typeCastFromDB();
      expect(instance.is_active).toBe(true);
    });

    it('@column.float reads back as a JS number', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.float() amount?: number | null;
      }

      const instance = new TestModel();
      const read = (value: unknown) => {
        (instance as any).amount = value;
        instance.typeCastFromDB();
        return instance.amount;
      };
      expect(read(123.45)).toBe(123.45);
      expect(read(3n)).toBe(3); // SQLite returns a whole number of a REAL column as an integer
      expect(read(null)).toBeNull();
      expect(read(undefined)).toBeUndefined();
    });

    it('@column.float is fail-closed on a driver value that is not a number', () => {
      // A NUMERIC / DECIMAL arrives as its exact decimal text, which a JS number would round.
      @model('test')
      class TestModel extends DBModel {
        @column.float() amount?: number;
      }

      const instance = new TestModel();
      (instance as any).amount = '123.45';
      expect(() => instance.typeCastFromDB()).toThrow(/materialize float .*: driver returned string.*Use @column\.decimal\(\)/);
    });

    it("@column.bigint reads back as a JS bigint (behavior-contracts' `int` value model)", () => {
      // An integer column is bc's `int`, which on the TS plane IS a JS bigint (checked i64) — the same
      // value model the drivers are configured to produce. Whatever exact form a driver hands over
      // (decimal string, bigint), the materializer lands on that one type.
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() large_id?: bigint;
      }

      const instance = new TestModel();
      (instance as any).large_id = '9007199254740993'; // > 2^53: a JS number would round this
      instance.typeCastFromDB();
      expect(instance.large_id).toBe(9007199254740993n);
      // i64 max round-trips EXACTLY.
      (instance as any).large_id = '9223372036854775807';
      instance.typeCastFromDB();
      expect(instance.large_id).toBe(9223372036854775807n);
      // A bigint straight off the driver stays itself.
      (instance as any).large_id = 9007199254740993n;
      instance.typeCastFromDB();
      expect(instance.large_id).toBe(9007199254740993n);
    });

    it('@column.datetime should convert to a TZ-attached string (v2 read contract, issue #9)', () => {
      // v1 realigned to the v2 read type contract: the date/timestamp family → a TZ-attached STRING,
      // NOT a TZ-shifted JS Date. A driver already returning the native textual form passes through.
      @model('test')
      class TestModel extends DBModel {
        @column.datetime() created_at?: string;
      }

      const instance = new TestModel();
      (instance as any).created_at = '2024-01-01T12:00:00Z';
      instance.typeCastFromDB();
      expect(typeof instance.created_at).toBe('string');
      expect(instance.created_at as unknown).toBe('2024-01-01T12:00:00Z');
      // A stray JS Date (a driver not put in string mode) is rendered to a lossless ISO instant.
      (instance as any).created_at = new Date('2024-01-01T12:00:00Z');
      instance.typeCastFromDB();
      expect(typeof instance.created_at).toBe('string');
      expect(instance.created_at as unknown).toBe('2024-01-01T12:00:00.000Z');
    });

    it('@column.date should convert to YYYY-MM-DD string', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.date() birth_date?: string;
      }

      const instance = new TestModel();
      (instance as any).birth_date = '2024-01-15T15:30:00Z';
      instance.typeCastFromDB();
      expect(typeof instance.birth_date).toBe('string');
      expect(instance.birth_date).toBe('2024-01-15');
    });

    it('@column.date should extract date from Date object', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.date() birth_date?: string;
      }

      const instance = new TestModel();
      (instance as any).birth_date = new Date(2024, 0, 15, 15, 30, 0);
      instance.typeCastFromDB();
      expect(typeof instance.birth_date).toBe('string');
      expect(instance.birth_date).toBe('2024-01-15');
    });

    it('@column.date should return null for null/invalid', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.date() birth_date?: string | null;
      }

      const instance = new TestModel();
      (instance as any).birth_date = null;
      instance.typeCastFromDB();
      expect(instance.birth_date).toBeNull();

      (instance as any).birth_date = 'not-a-date';
      instance.typeCastFromDB();
      expect(instance.birth_date).toBeNull();
    });

    it('@column.stringArray should convert to string array', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.stringArray() tags?: string[];
      }

      const instance = new TestModel();
      (instance as any).tags = '{a,b,c}';
      instance.typeCastFromDB();
      expect(instance.tags).toEqual(['a', 'b', 'c']);
    });

    it('@column.intArray should convert to number array', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.intArray() scores?: number[];
      }

      const instance = new TestModel();
      (instance as any).scores = '{1,2,3}';
      instance.typeCastFromDB();
      expect(instance.scores).toEqual([1, 2, 3]);
    });

    it('@column.numericArray should convert to numeric array', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.numericArray() values?: (number | null)[];
      }

      const instance = new TestModel();
      (instance as any).values = '[1.5,2.5,null]';
      instance.typeCastFromDB();
      expect(instance.values).toEqual([1.5, 2.5, null]);
    });

    it('@column.booleanArray should convert to boolean array', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.booleanArray() flags?: (boolean | null)[];
      }

      const instance = new TestModel();
      (instance as any).flags = '[true,false,null]';
      instance.typeCastFromDB();
      expect(instance.flags).toEqual([true, false, null]);
    });

    it('@column.datetimeArray reads element-wise as the scalar datetime does — a string, not a Date', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.datetimeArray() dates?: (string | null)[];
      }

      const instance = new TestModel();
      (instance as any).dates = ['2024-01-01', '2024-01-02'];
      instance.typeCastFromDB();
      // The array family used to be the one place a TZ-shifted `Date` still came back, so
      // `JSON.stringify` of a row re-rendered those elements in UTC — the hazard #9 closed for the
      // scalar. Elements now carry the same TZ-attached string the scalar family returns.
      expect(instance.dates!.every((d) => typeof d === 'string')).toBe(true);
      expect(instance.dates![0]).not.toBeInstanceOf(Date);
      expect(String(instance.dates![0])).toMatch(/^2024-01-01/);
      expect(String(instance.dates![1])).toMatch(/^2024-01-02/);
    });

    it('@column.json should convert to object', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.json() metadata?: Record<string, unknown>;
      }

      const instance = new TestModel();
      (instance as any).metadata = '{"key":"value"}';
      instance.typeCastFromDB();
      expect(instance.metadata).toEqual({ key: 'value' });
    });
  });

  describe('the bare @column() is rejected (#286)', () => {
    // It declared no type: it read `design:type`, which needs legacy decorators AND
    // `emitDecoratorMetadata`. Where that was absent the column got NO cast and the raw driver value
    // reached the caller — an `integer` as a `bigint`, a `numeric` as a `string`. It now says so.

    it('throws, naming the families that replace it', () => {
      expect(() => column()).toThrow(/must state its type with a family/);
      expect(() => column()).toThrow(/@column\.text\(\)/);
    });

    it('throws before any column is registered, whatever argument it was given', () => {
      expect(() => column('db_name')).toThrow(/family/);
      expect(() => column({ primaryKey: true })).toThrow(/family/);
    });

    it('every family accepts what the bare form accepted (a name, or ColumnOptions)', () => {
      @model('opts')
      class OptsModel extends DBModel {
        @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
        @column.text('mail_addr') email?: string;
        @column.datetime({ columnName: 'ts' }) at?: string;
      }
      const meta = getColumnMeta(OptsModel)!;
      expect(meta.get('id')).toMatchObject({ primaryKey: true, autoIncrement: true });
      expect(meta.get('email')!.columnName).toBe('mail_addr');
      expect(meta.get('at')!.columnName).toBe('ts');
    });
  });

  describe('@column.number() is rejected', () => {
    it('throws, naming the families that state which numbers the column holds', () => {
      for (const declare of [() => column.number(), () => column.number('db_name'), () => column.number({ primaryKey: true })]) {
        expect(declare).toThrow(
          'litedbmodel: @column.number() does not say which numbers the column holds. Use @column.bigint() for an integer column, ' +
            '@column.float() for REAL / FLOAT / DOUBLE, @column.decimal() for NUMERIC / DECIMAL.',
        );
      }
    });
  });

  describe('@column family declarations', () => {
    // A column's type comes from the family it declares, on every toolchain — nothing is read back
    // from the compiler, so these hold under tsc, esbuild/tsx and standard decorators alike.

    it('@column.boolean() declares its sqlCast + cast', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.boolean() is_active?: boolean;
      }

      const instance = new TestModel();
      (instance as any).is_active = 't';
      instance.typeCastFromDB();
      expect(instance.is_active).toBe(true);
    });

    it('@column.bigint() declares its cast', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() count?: bigint;
      }

      const instance = new TestModel();
      (instance as any).count = '42';
      instance.typeCastFromDB();
      expect(instance.count).toBe(42n);
    });

    it('@column.datetime() declares its sqlCast + cast', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.datetime() created_at?: string;
      }

      const instance = new TestModel();
      (instance as any).created_at = '2024-01-01';
      instance.typeCastFromDB();
      // v2 read contract (issue #9): the native textual form passes through as a string, not a Date.
      expect(typeof instance.created_at).toBe('string');
      expect(instance.created_at as unknown).toBe('2024-01-01');
    });
  });

  describe('@column null/undefined handling', () => {
    it('should handle null values', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.boolean() flag?: boolean;
        @column.bigint() num?: bigint;
      }

      const instance = new TestModel();
      (instance as any).flag = null;
      (instance as any).num = null;
      instance.typeCastFromDB();
      // DB NULL is preserved as null
      expect(instance.flag).toBeNull();
      expect(instance.num).toBeNull();
    });

    it('should handle undefined values', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.datetime() dt?: string;
      }

      const instance = new TestModel();
      (instance as any).dt = undefined;
      instance.typeCastFromDB();
      // undefined stays undefined (value was never set in DB)
      expect(instance.dt).toBeUndefined();
    });

    it('@column.float is fail-closed on a driver value that is no number at all', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.float() num?: number;
      }

      const instance = new TestModel();
      (instance as any).num = 'not a number';
      expect(() => instance.typeCastFromDB()).toThrow(/materialize float/);
    });

    it('@column.bigint is fail-closed on a non-integer driver value', () => {
      // Aligned to v2: a BIGINT column whose driver cell is not an integer is a driver-contract
      // violation — a hard error, NOT a silently-nulled value (which would mask precision loss).
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() big?: bigint;
      }

      const instance = new TestModel();
      (instance as any).big = 'invalid';
      expect(() => instance.typeCastFromDB()).toThrow(/materialize int/);
    });
  });

  describe('@model', () => {
    it('should set TABLE_NAME', () => {
      @model('users')
      class User extends DBModel {
        @column.bigint() id?: bigint;
      }

      expect(User.getTableName()).toBe('users');
    });

    it('should work without table name argument', () => {
      @model
      class TestModelWithoutName extends DBModel {
        @column.bigint() id?: bigint;
      }

      const tableName = TestModelWithoutName.getTableName();
      expect(tableName === undefined || tableName === '').toBe(true);
    });

    it('should create static Column properties', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.text() name?: string;
      }

      // Check that static properties exist and are Column instances
      expect((TestModel as any).id).toBeDefined();
      expect((TestModel as any).name).toBeDefined();
      expect(isColumn((TestModel as any).id)).toBe(true);
      expect(isColumn((TestModel as any).name)).toBe(true);
    });

    it('should create callable Column properties', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.text('user_name') name?: string;
      }

      // Column should be callable and return column name
      expect((TestModel as any).id()).toBe('id');
      expect((TestModel as any).name()).toBe('user_name');
    });

    it('should create Column properties with condition builders', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.boolean() is_active?: boolean;
      }

      expect((TestModel as any).id.eq(1)).toEqual({ id: new DBCast(1, 'bigint', '=') });
      expect((TestModel as any).is_active.eq(true)).toEqual({ is_active: new DBCast(true, 'boolean', '=') });
      expect((TestModel as any).id.gt(10)).toEqual({ 'id > ?': new DBCast(10, 'bigint', '>') });
    });

    it('should preserve existing typeCastFromDB', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        customCalled = false;

        typeCastFromDB() {
          this.customCalled = true;
        }
      }

      const instance = new TestModel();
      instance.typeCastFromDB();
      expect(instance.customCalled).toBe(true);
    });

    it('should store _columnMeta', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.text('custom_name') custom?: string;
      }

      const meta = (TestModel as any)._columnMeta;
      expect(meta).toBeInstanceOf(Map);
      expect(meta.get('id')).toBeDefined();
      expect(meta.get('custom')).toBeDefined();
    });
  });

  describe('getColumnMeta', () => {
    it('should return column metadata map', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.boolean() flag?: boolean;
      }

      const meta = getColumnMeta(TestModel);
      expect(meta).toBeInstanceOf(Map);
      expect(meta!.size).toBe(2);
      expect(meta!.get('id')?.columnName).toBe('id');
      expect(meta!.get('flag')?.columnName).toBe('flag');
      expect(meta!.get('flag')?.typeCast).toBeDefined();
    });

    it('should return undefined for class without columns', () => {
      class EmptyModel extends DBModel {}
      const meta = getColumnMeta(EmptyModel);
      expect(meta).toBeUndefined();
    });
  });

  describe('Edge cases', () => {
    it('should handle empty string array', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.stringArray() tags?: string[];
      }

      const instance = new TestModel();
      (instance as any).tags = '{}';
      instance.typeCastFromDB();
      expect(instance.tags).toEqual([]);
    });

    it('should handle null in array conversion', () => {
      @model('test')
      class TestModel extends DBModel {
        @column.stringArray() tags?: string[];
      }

      const instance = new TestModel();
      (instance as any).tags = null;
      instance.typeCastFromDB();
      // Null values from DB are preserved as null
      expect(instance.tags).toBeNull();
    });
  });

  describe('@column({ primaryKey: true })', () => {
    it('should detect single primary key from decorator', () => {
      @model('single_pk_test')
      class SinglePkModel extends DBModel {
        @column.bigint({ primaryKey: true }) id?: bigint;
        @column.text() name?: string;
      }

      const meta = getColumnMeta(SinglePkModel);
      expect(meta!.get('id')?.primaryKey).toBe(true);
      expect(meta!.get('name')?.primaryKey).toBeUndefined();

      // Test getPkey works correctly
      const instance = new SinglePkModel();
      instance.id = 42n;
      instance.name = 'Test';
      const pkey = instance.getPkey();
      expect(pkey).toEqual({ id: 42n });
    });

    it('should detect composite primary key from decorators', () => {
      @model('composite_pk_test')
      class CompositePkModel extends DBModel {
        @column.bigint({ primaryKey: true }) post_id?: bigint;
        @column.bigint({ primaryKey: true }) tag_id?: bigint;
        @column.datetime() created_at?: string;
      }

      const meta = getColumnMeta(CompositePkModel);
      expect(meta!.get('post_id')?.primaryKey).toBe(true);
      expect(meta!.get('tag_id')?.primaryKey).toBe(true);
      expect(meta!.get('created_at')?.primaryKey).toBeUndefined();

      // Test getPkey works correctly
      const instance = new CompositePkModel();
      instance.post_id = 1n;
      instance.tag_id = 5n;
      const pkey = instance.getPkey();
      expect(pkey).toEqual({ post_id: 1n, tag_id: 5n });
    });

    it('should support primaryKey with custom column name', () => {
      @model('custom_name_pk_test')
      class CustomNamePkModel extends DBModel {
        @column.bigint({ primaryKey: true, columnName: 'user_id' }) id?: bigint;
        @column.text() name?: string;
      }

      const meta = getColumnMeta(CustomNamePkModel);
      expect(meta!.get('id')?.columnName).toBe('user_id');
      expect(meta!.get('id')?.primaryKey).toBe(true);

      // Test getPkey uses column name
      const instance = new CustomNamePkModel();
      instance.id = 99n;
      const pkey = instance.getPkey();
      expect(pkey).toEqual({ user_id: 99n });
    });

    it('should fall back to id when no primaryKey specified', () => {
      @model('no_pk_test')
      class NoPkModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.text() name?: string;
      }

      // No primaryKey specified, should use 'id' as default
      const instance = new NoPkModel();
      instance.id = 123n;
      instance.name = 'Test';
      const pkey = instance.getPkey();
      expect(pkey).toEqual({ id: 123n });
    });
  });

  describe('@model with options', () => {
    it('should set DEFAULT_ORDER from options.order', () => {
      @model('options_test')
      class OptionsModelClass extends DBModel {
        @column.bigint() id?: bigint;
        @column.datetime() created_at?: string;
      }
      const OptionsModel = OptionsModelClass as typeof OptionsModelClass & {
        id: import('../../src/Column').Column;
        created_at: import('../../src/Column').Column;
      };

      // Now define another model using the first one's column
      @model('options_test2', {
        order: () => OptionsModel.created_at.desc(),
      })
      class OptionsModel2Class extends DBModel {
        @column.bigint() id?: bigint;
        @column.datetime() created_at?: string;
      }

      const order = (OptionsModel2Class as unknown as { DEFAULT_ORDER: import('../../src/Column').OrderColumn }).DEFAULT_ORDER;
      expect(order).toBeDefined();
      expect(order.columnName).toBe('created_at');
      expect(order.direction).toBe('DESC');
    });

    it('should set FIND_FILTER from options.filter', () => {
      @model('filter_base')
      class FilterBaseClass extends DBModel {
        @column.bigint() id?: bigint;
        @column.boolean() is_deleted?: boolean;
      }
      const FilterBase = FilterBaseClass as typeof FilterBaseClass & {
        id: import('../../src/Column').Column;
        is_deleted: import('../../src/Column').Column;
      };

      @model('filter_test', {
        filter: () => [[FilterBase.is_deleted, false]],
      })
      class FilterModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.boolean() is_deleted?: boolean;
      }

      const filter = (FilterModel as unknown as { FIND_FILTER: import('../../src/Column').Conds }).FIND_FILTER;
      expect(filter).toBeDefined();
      expect(Array.isArray(filter)).toBe(true);
    });

    it('should set SELECT_COLUMN from options.select', () => {
      @model('select_test', {
        select: 'id, name',
      })
      class SelectModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.text() name?: string;
      }

      expect((SelectModel as unknown as { SELECT_COLUMN: string }).SELECT_COLUMN).toBe('id, name');
    });

    it('should set UPDATE_TABLE_NAME from options.updateTable', () => {
      @model('view_name', {
        updateTable: 'real_table',
      })
      class ViewBacked extends DBModel {
        @column.bigint() id?: bigint;
      }

      expect((ViewBacked as unknown as { UPDATE_TABLE_NAME: string }).UPDATE_TABLE_NAME).toBe('real_table');
    });

  });

  describe('sqlCast for typed columns', () => {
    it('@column.date() should have sqlCast: date', () => {
      @model('test_date_sqlcast')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.date() birth_date?: string;
      }

      const sqlCastMap = getSqlCastMap(TestModel);
      expect(sqlCastMap.get('birth_date')).toBe('date');
      expect(sqlCastMap.get('id')).toBe('bigint');
    });

    it('@column.datetime() should have sqlCast: timestamp', () => {
      @model('test_datetime_sqlcast')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.datetime() created_at?: string;
      }

      const sqlCastMap = getSqlCastMap(TestModel);
      expect(sqlCastMap.get('created_at')).toBe('timestamp');
      expect(sqlCastMap.get('id')).toBe('bigint');
    });

    it('@column.boolean() should have sqlCast: boolean', () => {
      @model('test_boolean_sqlcast')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.boolean() is_active?: boolean;
      }

      const sqlCastMap = getSqlCastMap(TestModel);
      expect(sqlCastMap.get('is_active')).toBe('boolean');
      expect(sqlCastMap.get('id')).toBe('bigint');
    });

    it('@column.bigint() should have sqlCast: bigint', () => {
      @model('test_bigint_sqlcast')
      class TestModel extends DBModel {
        @column.bigint() id?: bigint;
        @column.bigint() large_id?: bigint;
      }

      const sqlCastMap = getSqlCastMap(TestModel);
      expect(sqlCastMap.get('large_id')).toBe('bigint');
      expect(sqlCastMap.get('id')).toBe('bigint');
    });

  });

  // @verifies API-1
  describe('what the package gives of the columns of a model', () => {
    @model('users')
    class UserModel extends DBModel {
      @column.bigint() id?: bigint;
      @column.text('user_name') name?: string;
      @column.text() email?: string;
    }
    const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

    it('getModelColumnNames gives their names in the order they are declared, and none for a class that is no model', () => {
      expect(litedbmodel.getModelColumnNames(UserModel)).toEqual(['id', 'user_name', 'email']);
      expect(litedbmodel.getModelColumnNames(class {})).toEqual([]);
    });

    it('isColumn tells a column, and CondElementOf is the type of one condition', () => {
      const conditions: litedbmodel.CondElementOf<typeof User>[] = [[User.id, 1n], [`${User.name} LIKE ?`, 'a%'], litedbmodel.SKIP];
      expect(conditions.map((c) => Array.isArray(c) && litedbmodel.isColumn(c[0]))).toEqual([true, false, false]);
    });
  });
});
