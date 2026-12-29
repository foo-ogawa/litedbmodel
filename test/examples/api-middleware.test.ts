// The `#region <symbol>` blocks are shown on the API page of that symbol (`npm run docs:check`).
import { beforeAll, expect, it } from 'vitest';
import { DBModel, Middleware, model, column, createMiddleware, hasMany, type NextExecute } from 'litedbmodel';

@model('docs')
class DocModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() tenant_id?: bigint;
  @column.text() title?: string;
}
const Doc = DocModel.asModel();

DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });

beforeAll(async () => {
  await DBModel.execute('CREATE TABLE docs (id INTEGER PRIMARY KEY, tenant_id INTEGER, title TEXT)');
  await DBModel.execute("INSERT INTO docs VALUES (1, 1, 'mine'), (2, 2, 'theirs')");
});

// #region Middleware
class SqlLogger extends Middleware {
  statements: string[] = [];

  async execute(next: NextExecute, sql: string, params?: unknown[]) {
    this.statements.push(sql);
    return next(sql, params);
  }
}
DBModel.use(SqlLogger);
// #endregion

// #region createMiddleware DBModel.createMiddleware
// One copy of `state` per request
const Tenant = createMiddleware({
  state: { tenantId: 0n },
  async find(model, next, conditions, options) {
    if (model.getTableName() !== 'docs') return next(conditions, options);
    return next([[Doc.tenant_id, this.tenantId], ...conditions], options);
  },
});
DBModel.use(Tenant);
// #endregion

// @verifies MW-1-01, FR-034-01
it('class middleware on sqlite', async () => {
  const statements = await Middleware.run(async () => {
    await Doc.find([]);
    return SqlLogger.getCurrentContext().statements.length;
  });
  expect(statements).toBe(1);
});

// @verifies MW-1-01, MW-2
it('middleware from a configuration', async () => {
  const titles = await Middleware.run(async () => {
    // #region createMiddleware DBModel.createMiddleware
    // At the request entry
    Tenant.getCurrentContext().tenantId = 1n;
    const docs = await Doc.find([]); // only the rows of tenant 1
    // #endregion
    return docs.map((d) => d.title);
  });
  expect(titles).toEqual(['mine']);
});

// @verifies MW-1-01
it('a commit of an aborted request is stopped', async () => {
  // #region DBModel.transaction stop-aborted-commit
  // One copy of `state` per request
  const StopAbortedCommit = createMiddleware({
    state: { signal: undefined as AbortSignal | undefined },
    async execute(next: NextExecute, sql: string, params?: unknown[]) {
      if (sql === 'COMMIT' && this.signal?.aborted) throw new Error('The request was aborted');
      return next(sql, params);
    },
  });
  const remove = DBModel.use(StopAbortedCommit);
  // #endregion
  const controller = new AbortController();
  const attempt = Middleware.run(async () => {
    StopAbortedCommit.getCurrentContext().signal = controller.signal;
    await DBModel.transaction(async () => {
      await Doc.create([[Doc.tenant_id, 1n], [Doc.title, 'late']]);
      controller.abort();
    });
  });
  await expect(attempt).rejects.toThrow('The request was aborted');
  remove();
  const saved = await Middleware.run(() => DBModel.execute("SELECT COUNT(*) AS n FROM docs WHERE title = 'late'"));
  expect(saved.rows).toEqual([{ n: 0 }]);
});

@model('owners')
class OwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [Owner.id, Paper.owner_id]) declare papers: Promise<PaperModel[]>;
}
@model('papers')
class PaperModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() owner_id?: bigint;
  @column.bigint() tenant_id?: bigint;
}
const Owner = OwnerModel.asModel();
const Paper = PaperModel.asModel();

// @verifies MW-1-01
it('the rows of a relation are filtered in a query hook', async () => {
  await DBModel.execute('CREATE TABLE owners (id INTEGER PRIMARY KEY)');
  await DBModel.execute('CREATE TABLE papers (id INTEGER PRIMARY KEY, owner_id INTEGER, tenant_id INTEGER)');
  await DBModel.execute('INSERT INTO owners VALUES (1)');
  await DBModel.execute('INSERT INTO papers VALUES (1, 1, 1), (2, 1, 2)');
  // #region createMiddleware tenant-of-relation-rows
  // A relation is read with `query()`, not with `find()`: filter its rows here
  const TenantPapers = createMiddleware({
    state: { tenantId: 0n },
    async query(model, next, sql, params) {
      const rows = await next(sql, params);
      if (model.getTableName() !== 'papers') return rows;
      return rows.filter((row) => (row as PaperModel).tenant_id === this.tenantId);
    },
  });
  const remove = DBModel.use(TenantPapers);
  // #endregion
  const ids = await Middleware.run(async () => {
    TenantPapers.getCurrentContext().tenantId = 1n;
    const [owner] = await Owner.find([]);
    return (await owner.papers).map((p) => p.id);
  });
  remove();
  expect(ids).toEqual([1n]);
});
