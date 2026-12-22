// The RUNTIME (imperative DBModel) mode of the TypeScript cell — DBModel, which builds its SQL at run time.
//
// The third real TypeScript execution path (#162). Where the codegen mode runs SQL that was fixed at
// generate time, runtime walks `DBConditions` / `_buildSelectSQL` on every call and loads relations through
// `LazyRelationContext`, which batches (one parent read + one batched child read per level) — so the
// N+1 invariant holds here too. TypeScript is the only language with this path, which is why the TS
// cell has three modes and the other languages have two.
//
// runtime's writes are transaction-only by policy (`WriteOutsideTransactionError`), so a single-row create
// here really is BEGIN + INSERT + COMMIT. `EXPECTED` below states that rather than relaxing the check.

import 'reflect-metadata';
import { DBModel, closeAllPools, column, model, hasMany, belongsTo, type ColumnsOf } from '../../../dist/index.cjs';
import { clearMiddlewares, createMiddleware, use } from '../../../dist/scp/index.mjs';

import { EXPECTED_STATEMENTS } from './expectations.js';
import type { Cell, Dialect } from './cell.js';
import { MYSQL_CONFIG, PG_CONFIG, SQLITE_CONFIG, resolveInput, setupFor } from './cell.js';

// The six benchmark models. Every relation property is `declare`: with `useDefineForClassFields` (the
// default at target ES2022) a plain `posts?: Promise<Post[]>` emits a class FIELD, which defines an own
// `undefined` on the instance and SHADOWS the prototype's lazy getter — `await u.posts` then resolves
// `undefined`, the relation issues no query, and the op silently reports an empty graph. That is what made
// this cell's `nestedRelations` read 173µs while a raw driver reading the same 11,100 rows took 10,305µs
// (#171). The library's own decorator docs spell it `declare` for exactly this reason.
//
// Decorators run at class definition, and the transform only accepts them at
// module top level, so the models are declared once against `DBModel` and the dialect is applied by
// `DBModel.setConfig` in `openRuntime` — correct here because the cell runs ONE dialect per process (the
// same shape benchmark/benchmark.ts uses). Schema and columns match `orm-domain.ts`, the fixture every
// other cell loads.
@model('benchmark_users')
class UserModel extends DBModel {
  @column.number() id?: number;
  @column.text() email?: string;
  @column.text() name?: string;
  @hasMany(() => [User.id, Post.author_id])
  declare posts: Promise<PostModel[]>;
}
const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

@model('benchmark_posts')
class PostModel extends DBModel {
  @column.number() id?: number;
  @column.text() title?: string;
  @column.text() content?: string;
  @column.number() published?: number;
  @column.number() author_id?: number;
  @column.text() created_at?: string;
  @belongsTo(() => [Post.author_id, User.id])
  declare author: Promise<UserModel | null>;
  @hasMany(() => [Post.id, Comment.post_id])
  declare comments: Promise<CommentModel[]>;
}
const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

@model('benchmark_comments')
class CommentModel extends DBModel {
  @column.number() id?: number;
  @column.text() body?: string;
  @column.number() post_id?: number;
  @belongsTo(() => [Comment.post_id, Post.id])
  declare post: Promise<PostModel | null>;
}
const Comment = CommentModel as typeof CommentModel & ColumnsOf<CommentModel>;

@model('benchmark_tenant_users')
class TenantUserModel extends DBModel {
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) user_id?: number;
  @column.text() name?: string;
  @hasMany(() => [
      [TenantUser.tenant_id, TenantPost.tenant_id],
      [TenantUser.user_id, TenantPost.user_id],
    ])
  declare posts: Promise<TenantPostModel[]>;
}
const TenantUser = TenantUserModel as typeof TenantUserModel & ColumnsOf<TenantUserModel>;

@model('benchmark_tenant_posts')
class TenantPostModel extends DBModel {
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) post_id?: number;
  @column.number() user_id?: number;
  @column.text() title?: string;
  @hasMany(() => [
      [TenantPost.tenant_id, TenantComment.tenant_id],
      [TenantPost.post_id, TenantComment.post_id],
    ])
  declare comments: Promise<TenantCommentModel[]>;
}
const TenantPost = TenantPostModel as typeof TenantPostModel & ColumnsOf<TenantPostModel>;

@model('benchmark_tenant_comments')
class TenantCommentModel extends DBModel {
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) comment_id?: number;
  @column.number() post_id?: number;
  @column.text() body?: string;
}
const TenantComment = TenantCommentModel as typeof TenantCommentModel & ColumnsOf<TenantCommentModel>;


/**
 * runtime's counts. The reads match every other mode; the writes carry the +2 of the mandatory
 * transaction, and the already-transactional ops are unchanged.
 */
const EXPECTED: Readonly<Record<string, number>> = {
  ...EXPECTED_STATEMENTS,
  create: 3,
  update: 3,
  upsert: 3,
  createMany: 3,
  upsertMany: 3,
  updateMany: 3,
};

/** Held so the engine cannot elide the relation materialization. */
let sink: unknown;

export async function openRuntime(dialect: Dialect): Promise<Cell> {
  const setup = setupFor(dialect);
  const mysqlConfig = { ...MYSQL_CONFIG, mysql2: { allowPublicKeyRetrieval: MYSQL_CONFIG.allowPublicKeyRetrieval } };
  const config = dialect === 'sqlite' ? SQLITE_CONFIG : dialect === 'postgres' ? PG_CONFIG : mysqlConfig;
  // Count at the SCP middleware seam, not the runtime driver's logger. Phase F-2 (#105) routes DBModel
  // through the SCP runtime whenever it is usable, so the driver logger sees only the statements that
  // fall back to runtime — on PostgreSQL that was ZERO, and the counter read 0 for a query that ran.
  let count = 0;
  // Rows are counted where this cell MATERIALIZES them, not at a seam. The SCP middleware sees the result
  // but does not fire on the sqlite in-proc path, and the driver logger carries SQL text only — so the op
  // arms below tally what they actually built. That is the guard #171 needed: a relation that silently
  // returns nothing keeps its statement count plausible (2 or 3) while moving zero rows, which is how the
  // shadowed lazy getter went unnoticed. Counting rows makes that impossible to miss.
  let rows = 0;
  clearMiddlewares();
  use(
    createMiddleware({
      execute(next: (s: string, p?: readonly unknown[]) => unknown, sql: string, params: readonly unknown[]) {
        count++;
        return next(sql, params);
      },
    }),
  );
  // …and at the runtime driver's logger as well: SQLite is NOT routed to the SCP runtime (it keeps the runtime
  // in-proc path), so on that dialect the middleware never fires. runtime has two execution paths and the
  // count is whichever one DBModel picked; a statement can only travel one of them, so summing is exact.
  DBModel.setConfig(
    { ...config, max: 4 },
    {
      logger: {
        debug: (message: string) => {
          if (message.startsWith('SQL: ')) count++;
        },
        info: () => {},
        warn: () => {},
        error: () => {},
      },
    },
  );

  const raw = async (sql: string): Promise<void> => {
    await DBModel.execute(sql);
  };
  for (const stmt of setup.schema) await raw(stmt);

  async function runOp(op: string, it: number): Promise<void> {
    const input = resolveInput(setup.inputs, op, it) as Record<string, never>;
    switch (op) {
      case 'findAll':
        rows += (await User.find([], { limit: 100, order: User.id.asc() })).length;
        return;
      case 'filterPaginateSort':
        rows += (
          await Post.find([[Post.published, input.published]], {
            order: Post.created_at.desc(),
            limit: 20,
            offset: 10,
          })
        ).length;
        return;
      case 'findFirst':
        rows += (await User.findOne([[`${User.name} LIKE ?`, input.name]])) === null ? 0 : 1;
        return;
      case 'findUnique':
        rows += (await User.findOne([[User.email, input.email]])) === null ? 0 : 1;
        return;
      case 'nestedFindAll':
      case 'nestedFindFirst':
      case 'nestedFindUnique': {
        const users =
          op === 'nestedFindAll'
            ? await User.find([], { limit: 100, order: User.id.asc() })
            : op === 'nestedFindFirst'
              ? await User.find([[`${User.name} LIKE ?`, input.name]], { limit: 1 })
              : await User.find([[User.email, input.email]], { limit: 1 });
        // The FIRST access batch-loads every user's posts through the shared LazyRelationContext.
        const graph = [];
        rows += users.length;
        for (const u of users) {
          const posts = await u.posts;
          rows += posts.length;
          graph.push({ user: u, posts });
        }
        sink = graph;
        return;
      }
      case 'nestedRelations': {
        const users = await User.find([], { limit: 100, order: User.id.asc() });
        const graph = [];
        rows += users.length;
        for (const u of users) {
          const posts = (await u.posts) ?? [];
          rows += posts.length;
          const withComments = [];
          for (const p of posts) {
            const comments = await p.comments;
            rows += comments.length;
            withComments.push({ post: p, comments });
          }
          graph.push({ user: u, posts: withComments });
        }
        sink = graph;
        return;
      }
      case 'compositeRelations': {
        // The native module's parent window: ordered by user_id and capped at 100 ACROSS tenants. A
        // single-tenant scan returns the same row count here but is a different query, and it does not
        // exercise the composite key this op exists for (post_id/comment_id RESTART per tenant).
        const tusers = await TenantUser.find([], { order: TenantUser.user_id.asc(), limit: 100 });
        const graph = [];
        rows += tusers.length;
        for (const u of tusers) {
          const posts = (await u.posts) ?? [];
          rows += posts.length;
          const withComments = [];
          for (const p of posts) {
            const comments = await p.comments;
            rows += comments.length;
            withComments.push({ post: p, comments });
          }
          graph.push({ user: u, posts: withComments });
        }
        sink = graph;
        return;
      }
      case 'create':
        await User.transaction(async () =>
          User.create([
            [User.email, input.email],
            [User.name, input.name],
          ]),
        );
        return;
      case 'update':
        await User.transaction(async () => User.update([[User.id, input.id]], [[User.name, input.name]]));
        return;
      case 'upsert':
        // `returning: true` is not decoration. The generated module's statement is
        // `… ON CONFLICT … DO UPDATE … RETURNING id`, so omitting it makes this cell run a DIFFERENT
        // statement and move one row fewer than every other cell — i.e. less work, in runtime's favour.
        await User.transaction(async () => {
          const upserted = await User.create(
            [
              [User.email, input.email],
              [User.name, input.name],
            ],
            { onConflict: User.email, onConflictUpdate: [User.name], returning: true },
          );
          rows += upserted === null ? 0 : upserted.values.length;
        });
        return;
      case 'createMany':
      case 'upsertMany': {
        // `records`, not `rows`: a local named `rows` here SHADOWS this cell's row accumulator, so an
        // arm that later needs to tally would silently count nothing.
        const records = (input.rows as { email: string; name: string }[]).map(
          (r) =>
            [
              [User.email, r.email],
              [User.name, r.name],
            ] as const,
        );
        await User.transaction(async () =>
          op === 'upsertMany'
            ? User.createMany(records, { onConflict: User.email, onConflictUpdate: [User.name] })
            : User.createMany(records),
        );
        return;
      }
      case 'updateMany': {
        const records = (input.rows as { id: bigint; name: string }[]).map(
          (r) =>
            [
              [User.id, r.id],
              [User.name, r.name],
            ] as const,
        );
        await User.transaction(async () => User.updateMany(records, { keyColumns: [User.id] }));
        return;
      }
      case 'nestedCreate':
        await User.transaction(async () => {
          const created = await User.create(
            [
              [User.email, input.email],
              [User.name, input.name],
            ],
            { returning: true },
          );
          rows += created!.values.length;
          await Post.create([
            [Post.author_id, created!.values[0][0] as number],
            [Post.title, input.title],
          ]);
        });
        return;
      case 'nestedUpsert':
        await User.transaction(async () => {
          const upserted = await User.create(
            [
              [User.email, input.email],
              [User.name, input.name],
            ],
            { onConflict: User.email, onConflictUpdate: [User.name], returning: true },
          );
          rows += upserted!.values.length;
          await Post.create([
            [Post.author_id, upserted!.values[0][0] as number],
            [Post.title, input.title],
          ]);
        });
        return;
      case 'nestedUpdate':
        await User.transaction(async () => {
          // The generated module's first statement is `UPDATE … SET name = ? WHERE id = ? RETURNING id`.
          // Same reason as `upsert`: without `returning` this arm runs a different statement.
          const updated = await User.update([[User.id, input.id]], [[User.name, input.name]], {
            returning: true,
          });
          rows += updated === null ? 0 : updated.values.length;
          await Post.update([[Post.author_id, input.id]], [[Post.title, input.title]]);
        });
        return;
      case 'delete':
        await User.transaction(async () => {
          const created = await User.create(
            [
              [User.email, input.email],
              [User.name, input.name],
            ],
            { returning: true },
          );
          rows += created!.values.length;
          await User.delete([[User.id, created!.values[0][0] as number]]);
        });
        return;
      default:
        throw new Error(`unknown op ${op}`);
    }
  }

  return {
    dialect,
    sync: false,
    expectedStatements: EXPECTED,
    seed: async () => {
      const before = count;
      for (const stmt of [...setup.delete, ...setup.insert]) await raw(stmt);
      count = before; // the fixture runs off the counted seam
    },
    run: runOp,
    close: async () => {
      clearMiddlewares();
      await closeAllPools();
    },
    statements: () => count,
    rows: () => rows,
    resetCounters: () => {
      count = 0;
      rows = 0;
    },
  };
}
