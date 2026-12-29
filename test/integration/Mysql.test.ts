/**
 * MySQL Integration Tests
 *
 * Tests for MySQL driver functionality.
 * Requires Docker: docker-compose -f docker-compose.test.yml up -d mysql
 */

import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { DBModel, model, column, ColumnsOf, closeAllPools, Middleware } from '../../src';
import { MysqlDriver } from '../../src/drivers';
import { mysqlConfig } from '../helpers/setup';
import type { DBConfig } from '../../src';

// Define a model for all types testing (outside describe block for decorator support)
// MySQL doesn't have native arrays
@model('all_types_test')
class AllTypesModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.bigint() int_val?: bigint | null;
  @column.float() float_val?: number | null;
  @column.boolean() bool_val?: boolean | null;
  @column.text() text_val?: string | null;
  @column.text() varchar_val?: string | null;
  @column.datetime() timestamp_val?: string | null;
  @column.text() date_val?: string | null;
  @column.json<unknown>() json_val?: unknown;
  @column.json<unknown[]>() json_array_val?: unknown[] | null;
}
const AllTypes = AllTypesModel as typeof AllTypesModel & ColumnsOf<AllTypesModel>;

// ============================================
// Test Configuration
// ============================================

// From the ONE env-driven definition every other integration file uses (test/helpers/setup.ts). It was
// a local literal with `host: 'localhost', port: 3307` hardcoded, so TEST_MYSQL_HOST/TEST_MYSQL_PORT
// could not move this file: it connected to whatever was on 3307 no matter what the environment said.
// That made it impossible to re-run the live suite against an unreachable server — which is how
// scripts/check-ts-test-skips.mjs proves the live legs really dial one (#220 phase 2, #226).
const testConfig: DBConfig = mysqlConfig;

/**
 * Assert MySQL is REACHABLE, failing loudly if it is not (#230).
 *
 * This used to be `isMysqlAvailable(): Promise<boolean>` and every one of the 30 tests below opened
 * with `if (!mysqlAvailable) return;`. A `return` is a PASS: with no MySQL the file reported
 * `28 passed` having executed nothing, and the output is IDENTICAL to a run against a real server —
 * so nothing, including the skip budget in scripts/check-ts-test-skips.mjs, could tell them apart.
 * That is #219 (go's live legs skipping) in a worse form, because a skip at least shows up in a count.
 *
 * Fail-closed is this repository's established rule, not a new decision: rust's
 * `tests/common/mod.rs:require_live_db` PANICS, and the cross-language conformance runner's contract is
 * "NO mock, NO silent skip". To run the rest of the suite without MySQL, close the live-DB gates
 * explicitly (`livedb-gates.env`) — the run gate asserts they are OPEN before it starts, so a closed
 * gate is RED there and cannot be mistaken for coverage.
 */
const requireMysql = async (): Promise<void> => {
  DBModel.setConfig(testConfig);
  try {
    await DBModel.execute('SELECT 1');
  } catch (cause) {
    throw new Error(
      `this suite requires a real MySQL at ${testConfig.host}:${testConfig.port} and could not reach it. ` +
        `Bring the stack up (\`npm run docker:livedb:up\`) or point TEST_MYSQL_HOST/TEST_MYSQL_PORT at one. ` +
        `Returning early here would report PASS for tests that never ran (#230).`,
      { cause },
    );
  }
};

// ============================================
// Test Models
// ============================================

@model('users')
class User extends DBModel {
  @column.bigint() id?: bigint;
  @column.text() name?: string;
  @column.text() email?: string;
  @column.boolean() is_active?: boolean;
  @column.text() role?: string;
  @column.datetime() created_at?: string;
}

// Cast to include column properties
const UserModel = User as typeof User & ColumnsOf<User>;

@model('posts')
class Post extends DBModel {
  @column.bigint() id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() title?: string;
  @column.text() content?: string;
  @column.boolean() published?: boolean;
  @column.bigint() view_count?: bigint;
}

const PostModel = Post as typeof Post & ColumnsOf<Post>;

@model('tz_check')
class TzCheck extends DBModel {
  @column.bigint() id?: bigint;
  @column.datetime() ts?: string | null;
}

const TzCheckModel = TzCheck as typeof TzCheck & ColumnsOf<TzCheck>;

// ============================================
// Tests
// ============================================

// @verifies CRUD-1-01, CRUD-3, CRUD-5-01, COL-2-01, CONF-2-01, FR-007-01, COND-3-01
describe('MySQL Driver', () => {
  beforeAll(async () => {
    // Throws if MySQL is unreachable, which fails every test in this file. The `mysqlAvailable` flag
    // and the 30 `if (!mysqlAvailable) return;` guards it fed are GONE: each was a silent PASS (#230).
    await requireMysql();
  });

  afterAll(async () => {
    await closeAllPools();
  });

  beforeEach(async () => {
    // Clear test data (respect foreign key order)
    await DBModel.execute('DELETE FROM post_tags');
    await DBModel.execute('DELETE FROM posts');
    await DBModel.execute('DELETE FROM users');
    
    // Reset auto-increment
    await DBModel.execute('ALTER TABLE users AUTO_INCREMENT = 1');
    await DBModel.execute('ALTER TABLE posts AUTO_INCREMENT = 1');
  });

  describe('Basic CRUD Operations', () => {
    // @verifies FR-010-01
    it('should create a record', async () => {
      const result = await DBModel.transaction(async () => {
        return await UserModel.create([
          [UserModel.name, 'Alice'],
          [UserModel.email, 'alice_create@example.com'],
        ], { returning: true });
      });

      expect(result).not.toBeNull();
      const [user] = await UserModel.findById(result!);
      expect(user).toBeInstanceOf(User);
      expect(user.id).toBeDefined();
      expect(user.name).toBe('Alice');
      expect(user.email).toBe('alice_create@example.com');
    });

    it('a create that breaks a unique key fails with the error of the driver (code ER_DUP_ENTRY)', async () => {
      const email = 'create_duplicate@example.com';
      await DBModel.transaction(() => UserModel.create([[UserModel.name, 'First'], [UserModel.email, email]]));
      const failure = await DBModel.transaction(() => UserModel.create([[UserModel.name, 'Second'], [UserModel.email, email]])).catch((e: unknown) => e);
      expect(failure).toMatchObject({ code: 'ER_DUP_ENTRY', errno: 1062 });
      expect((failure as Error).message).toMatch(/^Duplicate entry/);
    });

    it('should find records', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'Bob'],
          [UserModel.email, 'bob_find@example.com'],
        ]);
        await UserModel.create([
          [UserModel.name, 'Charlie'],
          [UserModel.email, 'charlie_find@example.com'],
        ]);
      });

      const users = await UserModel.find([]);
      expect(users.length).toBe(2);
    });

    it('should find with conditions', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'David'],
          [UserModel.email, 'david_cond@example.com'],
          [UserModel.is_active, true],
        ]);
        await UserModel.create([
          [UserModel.name, 'Eve'],
          [UserModel.email, 'eve_cond@example.com'],
          [UserModel.is_active, false],
        ]);
      });

      const activeUsers = await UserModel.find([[UserModel.is_active, true]]);
      expect(activeUsers.length).toBe(1);
      expect(activeUsers[0].name).toBe('David');
    });

    it('should find one record', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'Frank'],
          [UserModel.email, 'frank_one@example.com'],
        ]);
      });

      const user = await UserModel.findOne([[UserModel.email, 'frank_one@example.com']]);
      expect(user).not.toBeNull();
      expect(user?.name).toBe('Frank');
    });

    it('should update a record', async () => {
      const result = await DBModel.transaction(async () => {
        return await UserModel.create([
          [UserModel.name, 'Grace'],
          [UserModel.email, 'grace_update@example.com'],
        ], { returning: true });
      });
      const [user] = await UserModel.findById(result!);

      await DBModel.transaction(async () => {
        await UserModel.update(
          [[UserModel.id, user.id]],
          [[UserModel.name, 'Grace Updated']]
        );
      });

      const updated = await UserModel.findOne([[UserModel.id, user.id]]);
      expect(updated?.name).toBe('Grace Updated');
    });

    it('should delete a record', async () => {
      const result = await DBModel.transaction(async () => {
        return await UserModel.create([
          [UserModel.name, 'Henry'],
          [UserModel.email, 'henry_delete@example.com'],
        ], { returning: true });
      });
      const [user] = await UserModel.findById(result!);

      await DBModel.transaction(async () => {
        await UserModel.delete([[UserModel.id, user.id]]);
      });

      const deleted = await UserModel.findOne([[UserModel.id, user.id]]);
      expect(deleted).toBeNull();
    });
  });

  describe('Instance Methods', () => {
    it('should create a new record using static create()', async () => {
      await DBModel.transaction(async () => {
        const result = await UserModel.create([
          [UserModel.name, 'Ivan'],
          [UserModel.email, 'ivan_save@example.com'],
        ], { returning: true });

        expect(result).not.toBeNull();
        expect(result!.values).toHaveLength(1);
      });

      const found = await UserModel.findOne([[UserModel.email, 'ivan_save@example.com']]);
      expect(found?.name).toBe('Ivan');
    });

    it('should update an existing record using static update()', async () => {
      const createResult = await DBModel.transaction(async () => {
        return await UserModel.create([
          [UserModel.name, 'Jane'],
          [UserModel.email, 'jane_update@example.com'],
        ], { returning: true });
      });

      const userId = createResult!.values[0][0] as bigint;

      await DBModel.transaction(async () => {
        await UserModel.update(
          [[UserModel.id, userId]],
          [[UserModel.name, 'Jane Updated']],
        );
      });

      const found = await UserModel.findOne([[UserModel.id, userId]]);
      expect(found?.name).toBe('Jane Updated');
    });

    it('should delete a record using static delete()', async () => {
      const createResult = await DBModel.transaction(async () => {
        return await UserModel.create([
          [UserModel.name, 'Kevin'],
          [UserModel.email, 'kevin_destroy@example.com'],
        ], { returning: true });
      });

      const userId = createResult!.values[0][0] as bigint;

      await DBModel.transaction(async () => {
        await UserModel.delete([[UserModel.id, userId]]);
      });

      const found = await UserModel.findOne([[UserModel.email, 'kevin_destroy@example.com']]);
      expect(found).toBeNull();
    });

    it('should reload a record', async () => {
      const createResult = await DBModel.transaction(async () => {
        return await UserModel.create([
          [UserModel.name, 'Lisa'],
          [UserModel.email, 'lisa_reload@example.com'],
        ], { returning: true });
      });

      const [user] = await UserModel.findById({ values: createResult!.values });

      // Update in database directly
      await DBModel.transaction(async () => {
        await UserModel.update(
          [[UserModel.id, user.id]],
          [[UserModel.name, 'Lisa Reloaded']]
        );
      });

      // Reload
      await user.reload();

      expect(user.name).toBe('Lisa Reloaded');
    });
  });

  describe('Relations', () => {
    it('should handle foreign key relationships', async () => {
      const { userId, postId } = await DBModel.transaction(async () => {
        const userResult = await UserModel.create([
          [UserModel.name, 'Author'],
          [UserModel.email, 'author_fk@example.com'],
        ], { returning: true });
        const uId = userResult!.values[0][0] as bigint;

        const postResult = await PostModel.create([
          [PostModel.user_id, uId],
          [PostModel.title, 'Test Post'],
          [PostModel.content, 'Content'],
        ], { returning: true });
        const pId = postResult!.values[0][0] as bigint;
        return { userId: uId, postId: pId };
      });

      expect(postId).toBeDefined();

      // Find posts by user
      const userPosts = await PostModel.find([[PostModel.user_id, userId]]);
      expect(userPosts.length).toBe(1);
      expect(userPosts[0].title).toBe('Test Post');
    });
  });

  describe('Count and Aggregation', () => {
    it('should count records', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'Count1'],
          [UserModel.email, 'count1@example.com'],
        ]);
        await UserModel.create([
          [UserModel.name, 'Count2'],
          [UserModel.email, 'count2@example.com'],
        ]);
        await UserModel.create([
          [UserModel.name, 'Count3'],
          [UserModel.email, 'count3@example.com'],
        ]);
      });

      const count = await UserModel.count([]);
      expect(count).toBe(3);
    });

    it('should count with conditions', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'Active1'],
          [UserModel.email, 'active1@example.com'],
          [UserModel.is_active, true],
        ]);
        await UserModel.create([
          [UserModel.name, 'Active2'],
          [UserModel.email, 'active2@example.com'],
          [UserModel.is_active, true],
        ]);
        await UserModel.create([
          [UserModel.name, 'Inactive'],
          [UserModel.email, 'inactive@example.com'],
          [UserModel.is_active, false],
        ]);
      });

      const activeCount = await UserModel.count([[UserModel.is_active, true]]);
      expect(activeCount).toBe(2);
    });
  });

  describe('Order and Limit', () => {
    it('should order results', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'Zeta'],
          [UserModel.email, 'zeta@example.com'],
        ]);
        await UserModel.create([
          [UserModel.name, 'Alpha'],
          [UserModel.email, 'alpha@example.com'],
        ]);
        await UserModel.create([
          [UserModel.name, 'Beta'],
          [UserModel.email, 'beta@example.com'],
        ]);
      });

      const users = await UserModel.find([], { order: 'name ASC' });
      expect(users[0].name).toBe('Alpha');
      expect(users[1].name).toBe('Beta');
      expect(users[2].name).toBe('Zeta');
    });

    it('should limit results', async () => {
      await DBModel.transaction(async () => {
        for (let i = 0; i < 5; i++) {
          await UserModel.create([
            [UserModel.name, `Limit${i}`],
            [UserModel.email, `limit${i}@example.com`],
          ]);
        }
      });

      const users = await UserModel.find([], { limit: 2 });
      expect(users.length).toBe(2);
    });

    it('should handle offset', async () => {
      await DBModel.transaction(async () => {
        for (let i = 0; i < 5; i++) {
          await UserModel.create([
            [UserModel.name, `Offset${i}`],
            [UserModel.email, `offset${i}@example.com`],
          ]);
        }
      });

      const users = await UserModel.find([], { order: 'email ASC', limit: 2, offset: 2 });
      expect(users.length).toBe(2);
      expect(users[0].email).toBe('offset2@example.com');
    });
  });

  describe('Transactions', () => {
    it('should commit transaction', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'TxCommit'],
          [UserModel.email, 'tx_commit@example.com'],
        ]);
      });

      const user = await UserModel.findOne([[UserModel.email, 'tx_commit@example.com']]);
      expect(user).not.toBeNull();
    });

    it('should rollback transaction on error', async () => {
      try {
        await DBModel.transaction(async () => {
          await UserModel.create([
            [UserModel.name, 'TxRollback'],
            [UserModel.email, 'tx_rollback@example.com'],
          ]);
          throw new Error('Rollback test');
        });
      } catch (e) {
        // Expected
      }

      const user = await UserModel.findOne([[UserModel.email, 'tx_rollback@example.com']]);
      expect(user).toBeNull();
    });
  });

  describe('updateMany returning with composite keyColumns (#375)', () => {
    it('returns only the PKs of the key tuples it updated, not the cross product of key values', async () => {
      const ids = await DBModel.transaction(async () => {
        const u = await UserModel.createMany(
          [
            [[UserModel.name, 'K1'], [UserModel.email, 'k1@example.com']],
            [[UserModel.name, 'K2'], [UserModel.email, 'k2@example.com']],
          ],
          { returning: true },
        );
        const [u1, u2] = u!.values.map((v) => v[0] as bigint);
        const p = await PostModel.createMany(
          [
            [[PostModel.user_id, u1], [PostModel.title, 'a'], [PostModel.content, '-']],
            [[PostModel.user_id, u1], [PostModel.title, 'b'], [PostModel.content, '-']],
            [[PostModel.user_id, u2], [PostModel.title, 'a'], [PostModel.content, '-']],
            [[PostModel.user_id, u2], [PostModel.title, 'b'], [PostModel.content, '-']],
          ],
          { returning: true },
        );
        return { u1, u2, posts: p!.values.map((v) => v[0] as bigint) };
      });

      const result = await DBModel.transaction(() =>
        PostModel.updateMany(
          [
            [[PostModel.user_id, ids.u1], [PostModel.title, 'a'], [PostModel.content, 'X']],
            [[PostModel.user_id, ids.u2], [PostModel.title, 'b'], [PostModel.content, 'Y']],
          ],
          { keyColumns: [PostModel.user_id, PostModel.title], returning: true },
        ),
      );

      const changed = (await PostModel.find([[PostModel.content, ['X', 'Y']]])).map((p) => p.id).sort();
      expect(changed).toEqual([ids.posts[0], ids.posts[3]]);
      expect(result!.values.map((v) => v[0] as bigint).sort()).toEqual(changed);
    });
  });

  describe('ON CONFLICT (UPSERT)', () => {
    it('should handle ON DUPLICATE KEY IGNORE', async () => {
      // Create initial user
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'Upsert1'],
          [UserModel.email, 'upsert_ignore@example.com'],
        ]);
      });

      // Try to insert duplicate - should be ignored
      await DBModel.transaction(async () => {
        await UserModel.create(
          [
            [UserModel.name, 'Upsert1 Updated'],
            [UserModel.email, 'upsert_ignore@example.com'],
          ],
          {
            onConflict: UserModel.email,
            onConflictIgnore: true,
          }
        );
      });

      const user = await UserModel.findOne([[UserModel.email, 'upsert_ignore@example.com']]);
      expect(user?.name).toBe('Upsert1'); // Name should not have changed
    });

    it('should handle ON DUPLICATE KEY UPDATE', async () => {
      // Create initial user
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'Upsert2'],
          [UserModel.email, 'upsert_update@example.com'],
          [UserModel.role, 'user'],
        ]);
      });

      // Try to insert duplicate - should update
      await DBModel.transaction(async () => {
        await UserModel.create(
          [
            [UserModel.name, 'Upsert2 Updated'],
            [UserModel.email, 'upsert_update@example.com'],
            [UserModel.role, 'admin'],
          ],
          {
            onConflict: UserModel.email,
            onConflictUpdate: [UserModel.name, UserModel.role],
          }
        );
      });

      const user = await UserModel.findOne([[UserModel.email, 'upsert_update@example.com']]);
      expect(user?.name).toBe('Upsert2 Updated');
      expect(user?.role).toBe('admin');
    });
  });

  describe('IN Conditions', () => {
    it('should handle IN conditions', async () => {
      await DBModel.transaction(async () => {
        await UserModel.create([
          [UserModel.name, 'In1'],
          [UserModel.email, 'in1@example.com'],
          [UserModel.role, 'admin'],
        ]);
        await UserModel.create([
          [UserModel.name, 'In2'],
          [UserModel.email, 'in2@example.com'],
          [UserModel.role, 'user'],
        ]);
        await UserModel.create([
          [UserModel.name, 'In3'],
          [UserModel.email, 'in3@example.com'],
          [UserModel.role, 'moderator'],
        ]);
      });

      // Import dbIn for IN conditions
      const { dbIn } = await import('../../src');
      
      const users = await UserModel.find([
        [UserModel.role, dbIn(['admin', 'moderator'])],
      ]);
      
      expect(users.length).toBe(2);
      expect(users.map(u => u.role).sort()).toEqual(['admin', 'moderator']);
    });
  });

  describe('Data Type Persistence', () => {
    beforeEach(async () => {
      await DBModel.execute('DELETE FROM all_types_test');
    });

    it('should persist and retrieve all basic types correctly via create/find', async () => {
      const testDate = new Date('2024-06-15T10:30:00.000Z');
      
      // Create via high-level API
      const result = await DBModel.transaction(async () => {
        return await AllTypes.create([
          [AllTypes.int_val, 42],
          [AllTypes.float_val, 3.14159],
          [AllTypes.bool_val, true],
          [AllTypes.text_val, 'long text content'],
          [AllTypes.varchar_val, 'short varchar'],
          [AllTypes.timestamp_val, testDate],
        ], { returning: true });
      });
      
      expect(result).not.toBeNull();
      const [created] = await AllTypes.findById(result!);
      expect(created.id).toBeDefined();
      expect(created.int_val).toBe(42n);
      expect(created.float_val).toBeCloseTo(3.14159, 4);
      expect(created.bool_val).toBe(true);
      expect(created.text_val).toBe('long text content');
      expect(created.varchar_val).toBe('short varchar');
      // v2 read contract (issue #9): datetime → TZ-attached string (not a JS Date); parse back to
      // compare the instant.
      expect(typeof created.timestamp_val).toBe('string');
      expect(new Date(created.timestamp_val as unknown as string).toISOString()).toBe(testDate.toISOString());

      // Find and verify values are preserved
      const found = await AllTypes.findOne([[AllTypes.id, created.id]]);
      expect(found).not.toBeNull();
      expect(found!.int_val).toBe(42n);
      expect(found!.float_val).toBeCloseTo(3.14159, 4);
      expect(found!.bool_val).toBe(true);
      expect(found!.text_val).toBe('long text content');
      expect(found!.varchar_val).toBe('short varchar');
      expect(typeof found!.timestamp_val).toBe('string');
      expect(new Date(found!.timestamp_val as unknown as string).toISOString()).toBe(testDate.toISOString());
    });

    it('should persist and retrieve JSON types correctly via create/find', async () => {
      const jsonObj = { name: 'test', count: 42, nested: { key: 'value' } };
      const jsonArray = [1, 'two', { three: 3 }];
      
      // Create with JSON types via high-level API
      const result = await DBModel.transaction(async () => {
        return await AllTypes.create([
          [AllTypes.json_val, jsonObj],
          [AllTypes.json_array_val, jsonArray],
        ], { returning: true });
      });
      
      const [created] = await AllTypes.findById(result!);
      expect(created.json_val).toEqual(jsonObj);
      expect(created.json_array_val).toEqual(jsonArray);

      // Find and verify
      const found = await AllTypes.findOne([[AllTypes.id, created.id]]);
      expect(found).not.toBeNull();
      expect(found!.json_val).toEqual(jsonObj);
      expect(found!.json_array_val).toEqual(jsonArray);
    });

    it('should persist and retrieve JSON scalar values unchanged via create/find', async () => {
      // A JSON value need not be an object or array. Strings that themselves look like JSON must come
      // back as the same strings, not decoded a second time.
      const scalars: unknown[] = ['abc', '{"a":1}', '42', 'true', 42, 1.5, true, false];
      for (const value of scalars) {
        const result = await DBModel.transaction(async () => {
          return await AllTypes.create([[AllTypes.json_val, value]], { returning: true });
        });
        const [created] = await AllTypes.findById(result!);
        const found = await AllTypes.findOne([[AllTypes.id, created.id]]);
        expect(found!.json_val).toStrictEqual(value);
      }
    });

    it('should persist and retrieve NULL values correctly via create/find', async () => {
      // Create with NULL values via high-level API
      const result = await DBModel.transaction(async () => {
        return await AllTypes.create([
          [AllTypes.int_val, null],
          [AllTypes.float_val, null],
          [AllTypes.bool_val, null],
          [AllTypes.text_val, null],
          [AllTypes.timestamp_val, null],
          [AllTypes.json_val, null],
        ], { returning: true });
      });
      
      const [created] = await AllTypes.findById(result!);
      // Note: Typed columns (boolean, datetime, json) return undefined for null values
      // due to decorator's type cast using `?? undefined`
      expect(created.int_val).toBeNull();
      expect(created.float_val).toBeNull();
      expect(created.bool_val).toBeNull();
      expect(created.text_val).toBeNull();
      expect(created.timestamp_val).toBeNull();
      expect(created.json_val).toBeNull();

      // Find and verify
      const found = await AllTypes.findOne([[AllTypes.id, created.id]]);
      expect(found).not.toBeNull();
      expect(found!.int_val).toBeNull();
      expect(found!.float_val).toBeNull();
      expect(found!.bool_val).toBeNull();
      expect(found!.text_val).toBeNull();
      expect(found!.timestamp_val).toBeNull();
      expect(found!.json_val).toBeNull();
    });

    it('should update and retrieve all types correctly via update/find', async () => {
      const initialDate = new Date('2024-01-01T00:00:00.000Z');
      const updatedDate = new Date('2024-12-31T23:59:59.000Z');
      
      // Create initial record via high-level API
      const result = await DBModel.transaction(async () => {
        return await AllTypes.create([
          [AllTypes.int_val, 10],
          [AllTypes.float_val, 1.5],
          [AllTypes.bool_val, false],
          [AllTypes.text_val, 'initial text'],
          [AllTypes.varchar_val, 'initial'],
          [AllTypes.timestamp_val, initialDate],
          [AllTypes.json_val, { key: 'initial' }],
        ], { returning: true });
      });
      const [created] = await AllTypes.findById(result!);

      // Update all values via high-level API
      await DBModel.transaction(async () => {
        await AllTypes.update(
          [[AllTypes.id, created.id]],
          [
            [AllTypes.int_val, 99],
            [AllTypes.float_val, 9.99],
            [AllTypes.bool_val, true],
            [AllTypes.text_val, 'updated text'],
            [AllTypes.varchar_val, 'updated'],
            [AllTypes.timestamp_val, updatedDate],
            [AllTypes.json_val, { key: 'updated' }],
          ]
        );
      });

      // Find and verify updated values
      const found = await AllTypes.findOne([[AllTypes.id, created.id]]);
      expect(found).not.toBeNull();
      expect(found!.int_val).toBe(99n);
      expect(found!.float_val).toBeCloseTo(9.99, 2);
      expect(found!.bool_val).toBe(true);
      expect(found!.text_val).toBe('updated text');
      expect(found!.varchar_val).toBe('updated');
      // v2 read contract (issue #9): datetime → TZ-attached string; parse back to compare instants.
      expect(typeof found!.timestamp_val).toBe('string');
      expect(new Date(found!.timestamp_val as unknown as string).toISOString()).toBe(updatedDate.toISOString());
      expect(found!.json_val).toEqual({ key: 'updated' });
    });

    it('should handle edge case values correctly via create/find', async () => {
      // Edge cases: zero, false, empty strings, empty JSON
      const result = await DBModel.transaction(async () => {
        return await AllTypes.create([
          [AllTypes.int_val, 0],
          [AllTypes.float_val, 0.0],
          [AllTypes.bool_val, false],
          [AllTypes.text_val, ''],
          [AllTypes.varchar_val, ''],
          [AllTypes.json_val, {}],
        ], { returning: true });
      });
      
      const [created] = await AllTypes.findById(result!);
      expect(created.int_val).toBe(0n);
      expect(created.float_val).toBe(0);
      expect(created.bool_val).toBe(false);
      expect(created.text_val).toBe('');
      expect(created.varchar_val).toBe('');
      expect(created.json_val).toEqual({});

      // Find and verify
      const found = await AllTypes.findOne([[AllTypes.id, created.id]]);
      expect(found).not.toBeNull();
      expect(found!.int_val).toBe(0n);
      expect(found!.float_val).toBe(0);
      expect(found!.bool_val).toBe(false);
      expect(found!.text_val).toBe('');
      expect(found!.varchar_val).toBe('');
      expect(found!.json_val).toEqual({});
    });

    it('should handle boolean edge cases correctly', async () => {
      // Test explicit true
      const trueResult = await DBModel.transaction(async () => {
        return await AllTypes.create([[AllTypes.bool_val, true]], { returning: true });
      });
      const trueId = trueResult!.values[0][0] as bigint;
      const foundTrue = await AllTypes.findOne([[AllTypes.id, trueId]]);
      expect(foundTrue!.bool_val).toBe(true);

      // Test explicit false
      const falseResult = await DBModel.transaction(async () => {
        return await AllTypes.create([[AllTypes.bool_val, false]], { returning: true });
      });
      const falseId = falseResult!.values[0][0] as bigint;
      const foundFalse = await AllTypes.findOne([[AllTypes.id, falseId]]);
      expect(foundFalse!.bool_val).toBe(false);

      // Test null (typed column preserves null)
      const nullResult = await DBModel.transaction(async () => {
        return await AllTypes.create([[AllTypes.bool_val, null]], { returning: true });
      });
      const nullId = nullResult!.values[0][0] as bigint;
      const foundNull = await AllTypes.findOne([[AllTypes.id, nullId]]);
      expect(foundNull!.bool_val).toBeNull();
    });

    it('should handle datetime edge cases correctly', async () => {
      // Test specific datetime
      const specificDate = new Date('2024-06-15T14:30:45.000Z'); // MySQL doesn't store ms
      const result1 = await DBModel.transaction(async () => {
        return await AllTypes.create([[AllTypes.timestamp_val, specificDate]], { returning: true });
      });
      const id1 = result1!.values[0][0] as bigint;
      const found1 = await AllTypes.findOne([[AllTypes.id, id1]]);
      // v2 read contract (issue #9): datetime → TZ-attached string; parse back and compare without
      // milliseconds for MySQL compatibility.
      expect(typeof found1!.timestamp_val).toBe('string');
      expect(new Date(found1!.timestamp_val as unknown as string).toISOString().slice(0, 19)).toBe(specificDate.toISOString().slice(0, 19));

      // Test null datetime (typed column preserves null)
      const result2 = await DBModel.transaction(async () => {
        return await AllTypes.create([[AllTypes.timestamp_val, null]], { returning: true });
      });
      const id2 = result2!.values[0][0] as bigint;
      const found2 = await AllTypes.findOne([[AllTypes.id, id2]]);
      expect(found2!.timestamp_val).toBeNull();
    });
  });

  describe('DBConfig.mysql2', () => {
    // The test server's certificate is self-signed.
    const tlsConfig: DBConfig = { ...testConfig, mysql2: { ssl: { rejectUnauthorized: false } } };
    const cipherSql = "SHOW SESSION STATUS LIKE 'Ssl_cipher'";

    it('connects DBModel over TLS with mysql2.ssl', async () => {
      const Tls = DBModel.createDBBase(tlsConfig);
      const { rows } = await Tls.execute(cipherSql);
      expect(rows[0].Value).not.toBe('');
      const plain = await DBModel.execute(cipherSql);
      expect(plain.rows[0].Value).toBe('');
    });

    it('connects the v1 driver over TLS with mysql2.ssl', async () => {
      const { rows } = await new MysqlDriver({ config: tlsConfig }).execute(cipherSql);
      expect(rows[0].Value).not.toBe('');
      const plain = await new MysqlDriver({ config: testConfig }).execute(cipherSql);
      expect(plain.rows[0].Value).toBe('');
    });
  });

  describe('Session time zone', () => {
    beforeAll(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS tz_check');
      await DBModel.execute('CREATE TABLE tz_check (id BIGINT PRIMARY KEY, ts TIMESTAMP NULL)');
    });

    afterAll(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS tz_check');
    });

    it('reads a TIMESTAMP as the session time zone gives it, and a new connection has the server time zone', async () => {
      // One request scope: every statement below runs on the request's one connection, whose session this test sets.
      const read = await Middleware.run(async () => {
        try {
          await DBModel.execute("SET time_zone = '+00:00'");
          await DBModel.transaction(() => DBModel.execute("INSERT INTO tz_check VALUES (1, '2026-01-02 03:04:05')"));
          await DBModel.execute("SET time_zone = '+09:00'");
          return (await TzCheckModel.find([[TzCheckModel.id, 1]]))[0].ts;
        } finally {
          await DBModel.execute('SET time_zone = DEFAULT'); // the connection goes back to the pool with the server time zone
        }
      });
      expect(read).toBe('2026-01-02 12:04:05');

      // A base of its own has pools of its own: its first statement opens a new connection.
      const Fresh = DBModel.createDBBase(testConfig);
      const { rows } = await Fresh.execute('SELECT @@session.time_zone = @@global.time_zone AS same');
      expect(Number(rows[0].same)).toBe(1);
    });
  });
});

// @verifies RAW-2
describe('DBModel.execute on MySQL', () => {
  const TABLE = `raw2_matched_${process.pid}`;

  beforeAll(async () => {
    await requireMysql();
    await DBModel.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await DBModel.execute(`CREATE TABLE ${TABLE} (id INT PRIMARY KEY, name VARCHAR(16))`);
    await DBModel.execute(`INSERT INTO ${TABLE} VALUES (1, 'same')`);
  });

  afterAll(async () => {
    await DBModel.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await closeAllPools();
  });

  it('gives an UPDATE that writes the value a row already holds the number of rows its WHERE matched', async () => {
    const result = await DBModel.execute(`UPDATE ${TABLE} SET name = ? WHERE id = ?`, ['same', 1]);
    expect(result.rowCount).toBe(1);
  });
});
