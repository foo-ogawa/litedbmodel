/**
 * The types of a row that was read: of what it relates to, of its key and of a computed column. The compiler checks them
 * (`npm run types:check`), and here each database gives values of them.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished } from 'vitest';
import { closeAllPools, DBModel, Middleware, type DBConfig } from '../../src';
import { ConfAuthorReport, Conformance, ConfPost, ConfTag, ConfUser } from '../../conformance/declarations';
import { mysqlConfig, pgConfig } from '../helpers/setup';

const OWN = 'scp_types_ts';
const SCHEMA = (JSON.parse(readFileSync(resolve(__dirname, '../../conformance/vectors-livedb/livedb.json'), 'utf8')) as { schema: string[] }).schema;
const MYSQL: DBConfig = { ...mysqlConfig, user: process.env.TEST_MYSQL_ROOT_USER || 'root', password: process.env.TEST_MYSQL_ROOT_PASSWORD || 'testpass' };

// @verifies FR-010-02
it.each(['sqlite', 'postgres', 'mysql'] as const)('a relation, a key and a computed column have an ordinary type on %s', async (db) => {
  const dir = mkdtempSync(join(tmpdir(), 'lm-types-'));
  const config = (database: string): DBConfig => ({ sqlite: { driver: 'sqlite' as const, database: join(dir, `${database}.db`) }, postgres: { ...pgConfig, database }, mysql: { ...MYSQL, database } })[db];
  onTestFinished(async () => {
    await closeAllPools();
    rmSync(dir, { recursive: true });
  });
  if (db !== 'sqlite') {
    const Admin = DBModel.createDBBase(config(db === 'postgres' ? pgConfig.database : 'mysql'));
    await Middleware.run(async () => {
      await Admin.execute(`DROP DATABASE IF EXISTS ${OWN}${db === 'postgres' ? ' WITH (FORCE)' : ''}`);
      await Admin.execute(`CREATE DATABASE ${OWN}`);
    });
  }
  DBModel.setConfig(config(OWN));
  await Middleware.run(async () => {
    for (const statement of SCHEMA) await DBModel.execute(statement);

    const [post] = await Conformance.postsWithAuthor();
    const [author, tags] = [await post.author, await post.tags];
    expectTypeOf(post.id).toEqualTypeOf<bigint | undefined>();
    expectTypeOf(author).toEqualTypeOf<InstanceType<typeof ConfUser> | null>();
    expectTypeOf(tags).toEqualTypeOf<InstanceType<typeof ConfTag>[]>();
    expect([typeof post.id, post instanceof ConfPost, author instanceof ConfUser, tags[0] instanceof ConfTag]).toEqual(['bigint', true, true, true]);

    const { values } = (await DBModel.transaction(() => Conformance.renamePostReturning('new', 10n)))!;
    expect(values).toEqual([[10n]]);

    const [report] = await Conformance.authorReport('2026-01-01', '2027-01-01', [1n], 1 as never, 0 as never);
    expectTypeOf(report.total).toEqualTypeOf<bigint>();
    expectTypeOf(report.author).toEqualTypeOf<string>();
    expect([typeof report.total, typeof report.author, report instanceof ConfAuthorReport]).toEqual(['bigint', 'string', true]);

    const [bounds] = await Conformance.messageBounds(0n);
    expectTypeOf(bounds.first_at).toEqualTypeOf<bigint | undefined>();
    expect(typeof bounds.first_at).toBe('bigint');
  });
});
