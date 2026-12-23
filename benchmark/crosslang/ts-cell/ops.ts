// The 19 ops over the generated modules, by op id and with the inputs `contract.ts` declares.
//
// 15 ops are one entry of the module. The other four make two calls, the second by the id the first returned
// (`native-model.ts`). Every op that writes runs inside the transaction its caller opened.

import type { bindAsync as bindMysql } from './behaviors_mysql.js';
import type { bindAsync as bindPostgres } from './behaviors_postgres.js';

type Mysql = ReturnType<typeof bindMysql>;
type Postgres = ReturnType<typeof bindPostgres>;
type Input = Record<string, unknown>;
export type Ops = Record<string, (input: Input) => Promise<unknown>>;

interface NewUser { email: string; name: string }
interface WithPost extends NewUser { title: string }
interface UserPatch { id: bigint; name: string }

/** The ops that write twice, which every dialect's module declares alike. */
function writeTwice(db: Mysql | Postgres) {
  return {
    nestedCreate: async ({ email, name, title }: WithPost) => {
      const user = await db.createUser({ email, name });
      return db.createPost({ authorId: user.id, title });
    },
    nestedUpsert: async ({ email, name, title }: WithPost) => {
      const user = await db.upsertUser({ email, name });
      return db.createPost({ authorId: user.id, title });
    },
    nestedUpdate: async ({ id, name, title }: UserPatch & { title: string }) => {
      const user = await db.updateUser({ id, name });
      return user === null ? null : db.retitlePosts({ authorId: user.id, title });
    },
    delete: async ({ email, name }: NewUser) => {
      const user = await db.createUser({ email, name });
      return db.removeUser({ id: user.id });
    },
  };
}

export const mysqlOps = (db: Mysql): Ops => ({ ...db, ...writeTwice(db) }) as unknown as Ops;

/** PostgreSQL's batch writes take one list per column. */
export function postgresOps(db: Postgres): Ops {
  const users = (rows: readonly NewUser[]) => ({ rows_email: rows.map((r) => r.email), rows_name: rows.map((r) => r.name) });
  return {
    ...db,
    ...writeTwice(db),
    createMany: ({ rows }: { rows: NewUser[] }) => db.createMany(users(rows)),
    upsertMany: ({ rows }: { rows: NewUser[] }) => db.upsertMany(users(rows)),
    updateMany: ({ rows }: { rows: UserPatch[] }) => db.updateMany({ rows_id: rows.map((r) => r.id), rows_name: rows.map((r) => r.name) }),
  } as unknown as Ops;
}
