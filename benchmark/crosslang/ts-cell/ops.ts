// The 19 ops over the generated modules, by op id and with the inputs `contract.ts` declares.
//
// 15 ops are one function of the module. The other four make two calls, the second by the id the first returned
// (`native-model.ts`). Every op runs inside `withAmbientContext`, and one that writes inside the transaction its
// caller opened.

type Mysql = typeof import('./behaviors_mysql.js');
type Postgres = typeof import('./behaviors_postgres.js');
type Input = Record<string, unknown>;
export type Ops = Record<string, (input: Input) => Promise<unknown>>;

interface NewUser { email: string; name: string }
interface WithPost extends NewUser { title: string }
interface UserPatch { id: bigint; name: string }

/** The ops every dialect's module declares alike. */
function opsOf(db: Mysql | Postgres) {
  return {
    findAll: () => db.findAll(),
    filterPaginateSort: ({ published }: { published: bigint }) => db.filterPaginateSort(published),
    findFirst: ({ name }: { name: string }) => db.findFirst(name),
    findUnique: ({ email }: { email: string }) => db.findUnique(email),
    nestedFindAll: () => db.nestedFindAll(),
    nestedFindFirst: ({ name }: { name: string }) => db.nestedFindFirst(name),
    nestedFindUnique: ({ email }: { email: string }) => db.nestedFindUnique(email),
    nestedRelations: () => db.nestedRelations(),
    compositeRelations: () => db.compositeRelations(),
    create: ({ email, name }: NewUser) => db.create(email, name),
    update: ({ id, name }: UserPatch) => db.update(name, id),
    upsert: ({ email, name }: NewUser) => db.upsert(email, name),
    nestedCreate: async ({ email, name, title }: WithPost) => {
      const user = await db.createUser(email, name);
      return db.createPost(user.id, title);
    },
    nestedUpsert: async ({ email, name, title }: WithPost) => {
      const user = await db.upsertUser(email, name);
      return db.createPost(user.id, title);
    },
    nestedUpdate: async ({ id, name, title }: UserPatch & { title: string }) => {
      const user = await db.updateUser(name, id);
      return user === null ? null : db.retitlePosts(title, user.id);
    },
    delete: async ({ email, name }: NewUser) => {
      const user = await db.createUser(email, name);
      return db.removeUser(user.id);
    },
  };
}

export const mysqlOps = (db: Mysql): Ops =>
  ({
    ...opsOf(db),
    createMany: ({ rows }: { rows: NewUser[] }) => db.createMany(rows),
    upsertMany: ({ rows }: { rows: NewUser[] }) => db.upsertMany(rows),
    updateMany: ({ rows }: { rows: UserPatch[] }) => db.updateMany(rows),
  }) as unknown as Ops;

/** PostgreSQL's batch writes take one list per column. */
export const postgresOps = (db: Postgres): Ops =>
  ({
    ...opsOf(db),
    createMany: ({ rows }: { rows: NewUser[] }) => db.createMany(rows.map((r) => r.email), rows.map((r) => r.name)),
    upsertMany: ({ rows }: { rows: NewUser[] }) => db.upsertMany(rows.map((r) => r.email), rows.map((r) => r.name)),
    updateMany: ({ rows }: { rows: UserPatch[] }) => db.updateMany(rows.map((r) => r.id), rows.map((r) => r.name)),
  }) as unknown as Ops;
