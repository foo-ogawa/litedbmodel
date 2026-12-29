/**
 * What a request, a transaction and a writer do, on each database, with the methods of `conformance/declarations.ts` as they are
 * written: the scenarios Go, Python, PHP and Rust run with the code generated of them. The databases are this file's own: a
 * writer, and a reader that never gets its writes.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { closeAllPools, column, DBModel, hasMany, Middleware, model, SqlOutsideScopeError, TransactionRolledBackError, WriteOutsideTransactionError, type DBConfig, type Logger, type TransactionOptions } from '../../src';
import { Conformance, ConfPost } from '../../conformance/declarations';
import { outsideAnyScope, request } from '../helpers/requests';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const WRITER = 'scp_requirements_ts';
const READER = 'scp_requirements_ts_reader';
const SCHEMA = (JSON.parse(readFileSync(resolve(__dirname, '../../conformance/vectors-livedb/livedb.json'), 'utf8')) as { schema: string[] }).schema;
const MYSQL: DBConfig = { ...mysqlConfig, user: process.env.TEST_MYSQL_ROOT_USER || 'root', password: process.env.TEST_MYSQL_ROOT_PASSWORD || 'testpass' };
/** The failure of a deadlock, given by a statement. */
const DEADLOCK = {
  postgres: "DO $$ BEGIN RAISE EXCEPTION 'again' USING ERRCODE = '40P01'; END $$",
  mysql: "SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'again'",
};

// @verifies CONF-8, CONF-10, CRUD-4-1, CRUD-9-01, CRUD-9-02, FR-001-02, FR-004-01, FR-004-04, FR-005-01, FR-005-02, FR-005-03, FR-005-04, FR-005-05, FR-006-01, FR-006-02, FR-006-03, FR-007-01, FR-007-02, FR-007-04, FR-007-05, FR-007-06, FR-008-01, FR-008-02, FR-008-04, FR-008-05, FR-008-06, FR-018-01, FR-018-02, FR-018-03, FR-022-01, FR-022-03, FR-030-08, FR-032-01, FR-032-02, FR-032-03, FR-032-04, FR-032-05, FR-033-01, FR-033-02, FR-033-03, FR-036-01, FR-036-02, FR-036-03, FR-036-04, FR-036-05, FR-037-01, FR-037-02, FR-037-03, FR-040, FR-043-01, FR-043-03, PERF-1-1, RAW-2-01, RAW-2-2, SQL-1-2, SQL-4, TX-1, TX-4, TX-7, TX-8, TX-9-01, TX-10, TX-10-4, TX-13
describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('a request on %s', (kind) => {
  let dir: string;
  const config = (database: string): DBConfig =>
    ({ sqlite: { driver: 'sqlite' as const, database: join(dir, `${database}.db`) }, postgres: { ...pgConfig, database }, mysql: { ...MYSQL, database } })[kind];

  /** The application's own connections, which are no part of the request of `DBModel`: a pool is that of its settings. */
  let Outside: typeof DBModel;
  const see = async (sql: string): Promise<unknown[]> => (await Middleware.run(() => Outside.execute(sql))).rows.map((row) => Object.values(row)[0]);
  const tags = async (): Promise<number[]> => (await see('SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id')).map(Number);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lm-requirements-'));
    if (kind !== 'sqlite') {
      const Admin = DBModel.createDBBase(config(kind === 'postgres' ? pgConfig.database : 'mysql'));
      await Middleware.run(async () => {
        for (const name of [READER, WRITER]) {
          await Admin.execute(`DROP DATABASE IF EXISTS ${name}${kind === 'postgres' ? ' WITH (FORCE)' : ''}`);
          await Admin.execute(`CREATE DATABASE ${name}`);
        }
      });
    }
    for (const [word, name] of [['reader', READER], ['writer', WRITER]]) {
      Outside = DBModel.createDBBase({ ...config(name), max: 3 });
      await Middleware.run(async () => {
        for (const statement of [...SCHEMA, `UPDATE conf_users SET name = '${word}'`, `UPDATE conf_posts SET title = '${word}'`]) await Outside.execute(statement);
      });
    }
    DBModel.setConfig(config(WRITER));
  });

  afterEach(async () => {
    await closeAllPools();
    rmSync(dir, { recursive: true });
  });

  const tag = (id: bigint) => Conformance.createTags([{ id, post_id: 10n, label: 'new' }]);
  const user = async (): Promise<{ name: unknown; title: unknown; tags: number[] }> => {
    const found = (await Conformance.userWithPosts(1n))!;
    const [post] = await found.posts;
    return { name: found.name, title: post.title, tags: (await post.tags).map((t) => Number(t.id)).filter((id) => id >= 900) };
  };
  const undone = async (work: () => Promise<unknown>): Promise<void> => {
    const undo = new Error('undo');
    await expect(DBModel.transaction(async () => { await work(); throw undo; })).rejects.toBe(undo);
  };
  /** The statements that run from here to the end of the test. */
  const statements = (): [sql: string, params: unknown[]][] => {
    const seen: [string, unknown[]][] = [];
    const Seen = DBModel.createMiddleware({ execute(next, sql, params) { seen.push([sql, params ?? []]); return next(sql, params); } });
    DBModel.use(Seen);
    onTestFinished(() => { DBModel.removeMiddleware(Seen); });
    return seen;
  };

  // @verifies TX-4, FR-040
  if (kind !== 'sqlite') it('a connection that broke before the BEGIN is replaced, also without retries; one that breaks later is not', async () => {
    await Middleware.run(async () => {
      const breaks = async (): Promise<void> => {
        const id = String(Object.values((await DBModel.execute(kind === 'postgres' ? 'SELECT pg_backend_pid()' : 'SELECT CONNECTION_ID()')).rows[0])[0]);
        await Middleware.run(() => Outside.execute(kind === 'postgres' ? `SELECT pg_terminate_backend(${id}, 5000)` : `KILL ${id}`));
        await new Promise((done) => setTimeout(done, 100));
      };
      await breaks();
      let runs = 0;
      await DBModel.transaction(async () => { runs++; await tag(900n); }, { retryOnError: false, retryLimit: 1 });
      expect([runs, await tags()]).toEqual([1, [900]]);
      await expect(DBModel.transaction(async () => { runs++; await tag(901n); await breaks(); await tag(902n); }, { retryOnError: false, retryLimit: 1 })).rejects.toThrow();
      expect([runs, await tags()]).toEqual([2, [900]]);
    });
  });

  // @verifies CONF-8, CONF-10
  if (kind === 'postgres') it('text goes in UTF-8, whatever encoding the database gives its clients', async () => {
    await see(`ALTER DATABASE ${WRITER} SET client_encoding = 'LATIN1'`);
    DBModel.setConfig({ ...config(WRITER), max: 3 }); // connections made anew
    await Middleware.run(() => DBModel.transaction(async () => {
      expect((await DBModel.execute('UPDATE conf_posts SET title = ? WHERE id = 10 RETURNING title', ['日本語é𠮷'])).rows).toEqual([{ title: '日本語é𠮷' }]);
    }));
    expect(await see("SELECT encode(convert_to(title, 'UTF8'), 'hex') FROM conf_posts WHERE id = 10")).toEqual([Buffer.from('日本語é𠮷').toString('hex')]);
  });

  // @verifies FR-008-02, FR-008-04, TX-9-01
  it('a write outside a transaction fails and sends nothing', async () => {
    const sent = statements();
    await Middleware.run(async () => {
      for (const write of [
        () => Conformance.createPost(900n, 1n, 't', 'live', '2024-01-01'), () => tag(900n), () => Conformance.renamePost('t', 10n),
        () => Conformance.moveTags([{ id: 1n, label: 'moved' }]), () => Conformance.removePost(10n),
      ]) {
        const failure = await write().then(() => undefined, (e: unknown) => e);
        expect(failure).toBeInstanceOf(WriteOutsideTransactionError);
        expect(String(failure)).toContain('requires a transaction');
      }
    });
    expect(sent).toEqual([]);
  });

  // @verifies FR-007-01, FR-007-05, FR-007-06, FR-036-03
  it('another connection sees the rows of a transaction from its commit on', async () => {
    await Middleware.run(async () => {
      await DBModel.transaction(async () => {
        await tag(900n);
        expect((await user()).tags).toEqual([900]);
        expect(await tags()).toEqual([]);
      });
      expect(await tags()).toEqual([900]);
      expect((await user()).tags).toEqual([900]);
    });
  });

  // @verifies FR-007-02, FR-007-04
  it('the writes of an inner transaction go when the outer one fails', async () => {
    const nested = async (): Promise<void> => {
      await tag(900n);
      await DBModel.transaction(() => tag(901n));
    };
    await Middleware.run(async () => {
      await undone(nested);
      expect(await tags()).toEqual([]);
      await DBModel.transaction(nested);
      expect(await tags()).toEqual([900, 901]);
    });
  });

  // @verifies FR-036-04
  it('raw SQL reaches the reader when it has the form of a read, and the writer when it may write', async () => {
    DBModel.setConfig(config(READER), { writerConfig: config(WRITER) });
    const from = 'FROM conf_users WHERE id = 1';
    const reads = [`SELECT name AS n ${from}`, `SELECT LOWER(name) AS n ${from}`, `WITH u AS (SELECT name ${from}) SELECT name AS n FROM u`];
    const writes = [
      ...(kind === 'sqlite' ? [] : [`SELECT name AS n ${from} FOR UPDATE`, `SELECT name AS n ${from} FOR SHARE`]),
      `DELETE ${from} RETURNING name AS n`,
    ];
    for (const [word, sent] of [['reader', reads], ['writer', writes]] as const) {
      for (const sql of sent) await Middleware.run(async () => expect((await DBModel.execute(sql)).rows, sql).toEqual([{ n: word }]));
    }
  });

  // @verifies FR-018-01, FR-018-02, FR-036-01, FR-036-02, FR-036-05, FR-008-06
  it.each([
    ['a transaction', async (read: () => Promise<unknown>) => expect(await DBModel.transaction(read)).toMatchObject({ name: 'writer', title: 'writer' })],
    ['a read sent to the writer', async (read: () => Promise<unknown>) => expect(await DBModel.withWriter(read)).toMatchObject({ name: 'writer', title: 'writer' })],
    ['raw SQL that may write', () => DBModel.execute("UPDATE conf_posts SET status = 'live' WHERE id = 10")],
  ])('after %s the reads of the request go to the writer', async (_name, use) => {
    DBModel.setConfig(config(READER), { writerConfig: config(WRITER) });
    await Middleware.run(async () => {
      expect(await user()).toMatchObject({ name: 'reader', title: 'reader' });
      await use(user);
      expect(await user()).toMatchObject({ name: 'writer', title: 'writer' });
    });
  });

  // @verifies FR-037-03, FR-037-01
  it('a rollback in one database leaves the writes of the other', async () => {
    const Other = DBModel.createDBBase(config(READER));
    const both = "UPDATE conf_users SET name = 'new' WHERE id = 1";
    await Middleware.run(async () => {
      await undone(async () => {
        await DBModel.execute(both);
        await Other.transaction(() => Other.execute(both));
      });
      expect((await see('SELECT name FROM conf_users WHERE id = 1'))).toEqual(['writer']);
      expect((await Other.execute('SELECT name FROM conf_users WHERE id = 1')).rows).toEqual([{ name: 'new' }]);
    });
  });

  // @verifies TX-10-4, TX-1, TX-10
  // Of the two tables MySQL saves before, the second is there already.
  it.each([
    ['COMMIT', 'COMMIT'], ['a COMMIT with comments', '-- app\nCOMMIT /* go to end */'],
    ...(kind === 'mysql' ? [['a CREATE TABLE', 'CREATE TABLE own_t (id INT)'], ['a CREATE TABLE that failed', 'CREATE TABLE conf_tags (id INT)']] : []),
  ])('a function that saved its writes with %s is not run again', async (_name, saves) => {
    let runs = 0;
    await Middleware.run(async () => {
      await expect(DBModel.transaction(async () => {
        runs++;
        await tag(900n);
        await DBModel.execute(saves).catch(() => undefined);
        throw new Error('deadlock detected');
      }, { retryDuration: 1 })).rejects.toThrow('deadlock detected');
      expect([runs, await tags()]).toEqual([1, [900]]);
    });
  });

  // @verifies TX-10-4, TX-13, FR-007-01
  // PostgreSQL undoes the whole transaction on the failure of a statement; the others undo the statement alone.
  it.each(['COMMIT', '/* app */ COMMIT', 'COMMIT AND CHAIN'].filter((sql) => kind !== 'sqlite' || sql !== 'COMMIT AND CHAIN'))('a failure the function handled before its own %s: it is told that nothing was saved', async (end) => {
    await Middleware.run(async () => {
      let runs = 0;
      const work = async (): Promise<string> => {
        runs++;
        await tag(900n);
        await expect(tag(900n)).rejects.toThrow();
        await DBModel.execute(end);
        return 'value';
      };
      if (kind === 'postgres') await expect(DBModel.transaction(work)).rejects.toThrow(TransactionRolledBackError);
      else expect(await DBModel.transaction(work)).toBe('value');
      expect([runs, await tags()]).toEqual([1, kind === 'postgres' ? [] : [900]]);
      await DBModel.execute('DELETE FROM conf_tags WHERE id >= 900');
      // A savepoint keeps the transaction
      await DBModel.transaction(async () => {
        await tag(900n);
        await DBModel.execute('SAVEPOINT s');
        await expect(tag(900n)).rejects.toThrow();
        await DBModel.execute('ROLLBACK TO SAVEPOINT s');
        await DBModel.execute(end);
      });
      expect(await tags()).toEqual([900]);
    });
  });

  // @verifies TX-10-4, TX-1, TX-13
  it.each(kind === 'sqlite' ? [] : ['', 'COMMIT'])('a function that saved a part and handled a deadlock after it is not run again (%s)', async (last) => {
    await Middleware.run(async () => {
      let runs = 0;
      await expect(DBModel.transaction(async () => {
        runs++;
        await tag(900n);
        await DBModel.execute('COMMIT AND CHAIN');
        await tag(901n);
        await expect(DBModel.execute(DEADLOCK[kind as 'postgres'])).rejects.toThrow('again');
        if (last !== '') await DBModel.execute(last);
      }, { retryDuration: 1 })).rejects.toThrow(TransactionRolledBackError);
      expect([runs, await tags()]).toEqual([1, [900]]);
    });
  });

  // @verifies TX-1, FR-007-01
  it('a rollback to a savepoint of its own leaves the transaction open', async () => {
    await Middleware.run(async () => {
      await DBModel.transaction(async () => {
        await tag(900n);
        await DBModel.execute('SAVEPOINT s');
        await tag(901n);
        await DBModel.execute('ROLLBACK\nTO SAVEPOINT s');
        await tag(902n);
        expect(await tags()).toEqual([]);
      });
      expect(await tags()).toEqual([900, 902]);
    });
  });

  // @verifies TX-10-4, TX-9-01, TX-10, FR-008-02
  it.each([['COMMIT', 'COMMIT', [900]], ['ROLLBACK', '/* app */ ROLLBACK', []]])('after a %s of its own the function writes in no transaction but the next one', async (_name, end, saved) => {
    await Middleware.run(async () => {
      const ended = async (): Promise<void> => {
        await tag(900n);
        await DBModel.execute(end);
      };
      for (const write of [() => tag(901n), () => DBModel.execute('DELETE FROM conf_tags')]) {
        await expect(DBModel.transaction(async () => { await ended(); await write(); })).rejects.toThrow(WriteOutsideTransactionError);
        expect(await tags()).toEqual(saved);
        await DBModel.execute('DELETE FROM conf_tags WHERE id >= 900');
      }
      expect(await DBModel.transaction(async () => { await ended(); return (await user()).tags; })).toEqual(saved);
      await DBModel.execute('DELETE FROM conf_tags WHERE id >= 900');
      await undone(async () => { await ended(); await DBModel.execute('BEGIN'); await tag(901n); });
      expect(await tags()).toEqual(saved);
      await DBModel.execute('DELETE FROM conf_tags WHERE id >= 900');
      expect(await DBModel.transaction(async () => { await ended(); return 'value'; })).toBe('value');
      expect(await tags()).toEqual(saved);
      await DBModel.transaction(() => tag(901n));
      expect(await tags()).toEqual([...saved, 901]);
    });
  });

  // @verifies RAW-2-01, FR-008-05, FR-022-01, TX-9-1
  it('SQL written by hand runs as a part of the transaction it is in', async () => {
    const insert = 'INSERT INTO conf_tags (id, post_id, label) VALUES (?, ?, ?)';
    const count = async (): Promise<number> => Number((await DBModel.execute('SELECT COUNT(*) AS n FROM conf_tags WHERE id >= ?', [900])).rows[0].n);
    const work = async (): Promise<void> => {
      expect((await DBModel.execute(insert, [900, 10, 'new'])).rowCount).toBe(1);
      expect(await count()).toBe(1);
      expect(await tags()).toEqual([]);
    };
    await Middleware.run(async () => {
      await undone(work);
      expect(await tags()).toEqual([]);
      await DBModel.transaction(work);
      expect(await tags()).toEqual([900]);
      expect(await DBModel.execute(insert, [901, 10, 'new'])).toEqual({ rows: [], rowCount: 1 });
      expect(await count()).toBe(2);
      expect(await tags()).toEqual([900, 901]);
    });
  });

  // @verifies SQL-4, PERF-1-1
  it.each([['outside a transaction', (read: () => Promise<unknown>) => read()], ['in a transaction', (read: () => Promise<unknown>) => DBModel.transaction(read)]])('the reads %s go on while columns are added and dropped', async (_name, run) => {
    DBModel.setConfig({ ...config(WRITER), max: 1 });
    const read = async (): Promise<unknown> => (await DBModel.execute('SELECT * FROM conf_users WHERE id = ?', [1])).rows;
    await Middleware.run(async () => {
      const [first] = (await read()) as Record<string, unknown>[];
      for (let i = 0; i < 8; i++) await read();
      for (const [change, row] of [['ADD COLUMN extra INT', { ...first, extra: null }], ['DROP COLUMN extra', first]] as const) {
        await see(`ALTER TABLE conf_users ${change}`);
        for (let i = 0; i < 3; i++) expect(await run(read)).toEqual([row]);
      }
    });
  });

  // @verifies FR-043-03
  it('a row changed by another connection has the new values after it is read again', async () => {
    await Middleware.run(async () => {
      const post = (await ConfPost.findOne([[ConfPost.id, 10n]]))!;
      await see("UPDATE conf_posts SET title = 'changed' WHERE id = 10");
      expect(post.title).toBe('writer');
      await post.reload();
      expect(post.title).toBe('changed');
    });
  });

  // @verifies FR-006-02
  it('SQL outside a request is an error; a transaction, and a read sent to the writer, are requests of their own', async () => {
    const reads: (() => Promise<unknown>)[] = [() => DBModel.execute('SELECT 1 AS one'), user];
    for (const run of reads) {
      await expect(outsideAnyScope(run)).rejects.toThrow(SqlOutsideScopeError);
    }
    await outsideAnyScope(() => DBModel.transaction(() => tag(900n)));
    expect((await outsideAnyScope(() => DBModel.withWriter(user))).tags).toEqual([900]);
    expect(await tags()).toEqual([900]);
  });

  // @verifies FR-006-01
  it('a request of a web server is a request of its own, with no line added', async () => {
    const server = createServer((_, response) => {
      void DBModel.transaction(() => tag(900n)).then(user).then((found) => response.end(JSON.stringify(found)), (e: unknown) => response.end(String(e)));
    });
    await outsideAnyScope(() => new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); }));
    onTestFinished(() => { server.close(); });
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    expect(await answer.text()).toBe(JSON.stringify({ name: 'writer', title: 'writer', tags: [900] }));
    expect(await tags()).toEqual([900]);
  });

  // @verifies FR-030-08
  it('a relation to a table of another schema gives its rows', async () => {
    const make = { sqlite: `ATTACH DATABASE '${join(dir, 'other.db')}' AS scp_other`, postgres: 'CREATE SCHEMA scp_other', mysql: 'CREATE DATABASE scp_other' }[kind];
    await Middleware.run(async () => {
      if (kind === 'mysql') await Outside.execute('DROP DATABASE IF EXISTS scp_other');
      for (const statement of [
        make,
        'CREATE TABLE scp_other.conf_badges (id INT PRIMARY KEY, member_id INT NOT NULL, label TEXT)',
        "INSERT INTO scp_other.conf_badges (id, member_id, label) VALUES (1, 1, 'gold'), (2, 2, 'tin'), (3, 1, 'iron')",
      ]) await Outside.execute(statement);
    });
    const labels = await Middleware.run(async () => {
      if (kind === 'sqlite') await DBModel.execute(make); // a database is attached to a connection
      return Promise.all((await Conformance.membersIn([1n, 2n])).map(async (member) => (await member.badges).map((badge) => badge.label)));
    });
    expect(labels).toEqual([['gold', 'iron'], ['tin']]);
  });

  // @verifies FR-004-01, FR-004-04, FR-001-02
  it('a relation that fails does so for each use that waited, and the next use reads it again', async () => {
    const rename = (from: string, to: string) => Middleware.run(() => Outside.execute(`ALTER TABLE ${from} RENAME TO ${to}`));
    await Middleware.run(async () => {
      const users = await Conformance.usersIn([1n, 2n, 3n]);
      const sent = statements();
      const used = async (): Promise<unknown> => [
        await Promise.all(Array.from({ length: 8 }, async (_, n) => (await users[n % 3].livePosts).map((post) => post.title))
          .map((use) => use.catch((e: Error) => e.message.includes('conf_posts')))),
        sent.filter(([sql]) => sql.startsWith('SELECT')).length,
      ];
      await rename('conf_posts', 'conf_posts_away');
      expect(await used()).toEqual([Array(8).fill(true), 1]);
      await rename('conf_posts_away', 'conf_posts');
      const rows = [['writer'], ['writer'], [], ['writer'], ['writer'], [], ['writer'], ['writer']];
      expect(await used()).toEqual([rows, 2]);
      expect(await used()).toEqual([rows, 2]);
    });
  });

  // @verifies FR-030-08, FR-037-02
  it('a relation to a model of another database gives its rows', async () => {
    const Other = DBModel.createDBBase(config(READER));
    @model('conf_posts')
    class OtherPostModel extends Other {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.bigint() author_id?: bigint;
      @column.text() title?: string;
    }
    const OtherPost = OtherPostModel.asModel();
    @model('conf_users')
    class UserModel extends DBModel {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.text() name?: string;

      @hasMany(() => [User.id, OtherPost.author_id], { order: () => OtherPost.id.asc() })
      declare posts: Promise<OtherPostModel[]>;
    }
    const User = UserModel.asModel();
    const found = await Middleware.run(async () => {
      const users = await User.find([], { order: User.id.asc() });
      return Promise.all(users.map(async (u) => [Number(u.id), u.name, (await u.posts).map((post) => post.title)]));
    });
    expect(found).toEqual([[1, 'writer', ['reader', 'reader']], [2, 'writer', ['reader']], [3, 'writer', []]]);
  });

  // @verifies FR-005-04
  it('a statement started while a transaction is open runs after it, and is no part of it', async () => {
    const undo = new Error('undo');
    await request(async () => {
      let ended = false;
      let begun!: () => void;
      const open = new Promise<void>((resolve) => { begun = resolve; });
      const transaction = DBModel.transaction(async () => {
        await tag(900n);
        begun();
        await new Promise((resolve) => setTimeout(resolve, 50));
        ended = true;
        throw undo;
      });
      await open;
      const apart = DBModel.execute("INSERT INTO conf_tags (id, post_id, label) VALUES (901, 10, 'apart')").then(() => ended);
      await expect(transaction).rejects.toBe(undo);
      expect(await apart).toBe(true);
    });
    expect(await tags()).toEqual([901]);
  });

  // @verifies FR-008-01
  it('a write, and the reads of what it wrote, go to the writer in the transaction', async () => {
    DBModel.setConfig(config(READER), { writerConfig: config(WRITER) });
    const write = async () => { await tag(900n); return user(); };
    const written = { name: 'writer', title: 'writer', tags: [900] };
    await request(() => undone(async () => expect(await write()).toEqual(written)));
    expect(await tags()).toEqual([]);
    expect(await request(() => DBModel.transaction(write))).toEqual(written);
    expect(await tags()).toEqual([900]);
  });

  // @verifies FR-018-03
  it('the writer one request used does not take the reads of another at the same time', async () => {
    DBModel.setConfig(config(READER), { writerConfig: config(WRITER) });
    let used!: () => void;
    let read!: () => void;
    const [writes, reads] = [new Promise<void>((resolve) => { used = resolve; }), new Promise<void>((resolve) => { read = resolve; })];
    const first = request(async () => {
      await DBModel.transaction(() => tag(900n));
      used();
      await reads;
      return (await user()).name;
    });
    const second = request(async () => {
      await writes;
      const { name } = await user();
      read();
      return name;
    });
    expect(await Promise.all([first, second])).toEqual(['writer', 'reader']);
  });

  // @verifies FR-032-05
  it('a duplicate key is not tried again', async () => {
    let runs = 0;
    await expect(request(() => DBModel.transaction(async () => { runs++; await tag(900n); await tag(900n); }, { retryDuration: 1 }))).rejects.toThrow();
    expect([runs, await tags()]).toEqual([1, []]);
  });

  // @verifies TX-10-3, TX-10-03
  it.each([false, true])('a transaction() after a BEGIN of the application is not begun, and that transaction stays (with a hook: %s)', async (hooked) => {
    if (hooked) statements();
    const run = (sql: string): Promise<unknown> => DBModel.execute(sql);
    const refused = kind === 'sqlite' ? 'within a transaction' : 'the connection has a transaction open that transaction() did not start';
    await request(async () => {
      let runs = 0;
      const work = async (): Promise<void> => { runs++; await tag(901n); };
      await run('/* app */ begin');
      await run("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)");
      await expect(DBModel.transaction(work)).rejects.toThrow(refused);
      expect((await user()).tags).toEqual([900]);
      await run('ROLLBACK');
      expect([runs, await tags()]).toEqual([0, []]);

      const connection = await DBModel.acquireConnection();
      await connection.query('BEGIN');
      for (const options of [{}, { connection }]) await expect(DBModel.transaction(work, options)).rejects.toThrow(refused);
      await connection.query('COMMIT');
      await DBModel.transaction(work, { connection });
      expect([runs, await tags()]).toEqual([1, [901]]);

      // MySQL ends it before it creates a table
      await run('BEGIN');
      await run('CREATE TABLE conf_own (id INT)');
      const next = DBModel.transaction(async () => undefined);
      if (kind === 'mysql') await next;
      else await expect(next).rejects.toThrow(refused);
      await run('COMMIT');
    });
  });

  // @verifies TX-10-3
  if (kind !== 'sqlite') it.each([false, true])('a transaction the application left open ends with its request (with a hook: %s)', async (hooked) => {
    if (hooked) statements();
    await request(async () => {
      await DBModel.execute('BEGIN');
      await DBModel.execute("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)");
    });
    await request(() => DBModel.transaction(() => tag(901n)));
    expect(await tags()).toEqual([901]);
    if (kind === 'postgres') await request(async () => {
      await DBModel.execute('BEGIN; DELETE FROM conf_tags WHERE id = 901; COMMIT');
      await DBModel.transaction(() => tag(902n));
      expect(await tags()).toEqual([902]);
    });
  });

  // @verifies TX-7, TX-7-3, MDB-1, FR-033-04
  it.each([false, true])('a connection of another database is not one for a transaction (with a hook: %s)', async (hooked) => {
    if (hooked) statements();
    const Other = DBModel.createDBBase(config(READER));
    let runs = 0;
    const work = async (): Promise<void> => { runs++; };
    const refused = 'the connection given is one of another database';
    const both = async (): Promise<void> => {
      for (const [from, on] of [[DBModel, Other], [Other, DBModel]]) {
        const connection = await from.acquireConnection();
        await expect(on.transaction(work, { connection })).rejects.toThrow(refused);
        await from.transaction(work, { connection });
        connection.release();
      }
    };
    await request(both);
    await both();
    expect(runs).toBe(4);
  });

  if (kind === 'sqlite') {
    /** A temporary table is of the connection that made it. */
    const mine = 'SELECT v FROM temp.own_mine';
    const make = 'CREATE TEMP TABLE own_mine AS SELECT 7 AS v';

    // @verifies FR-006-03
    it('a request that reads while the transaction of another is open waits for its end, and sees nothing it rolled back', async () => {
      let ended = false;
      let begun!: () => void;
      const open = new Promise<void>((resolve) => { begun = resolve; });
      const writing = outsideAnyScope(() => Middleware.run(() => undone(async () => {
        await tag(900n);
        begun();
        await new Promise((done) => setTimeout(done, 50));
        ended = true;
      })));
      await open;
      expect(await outsideAnyScope(() => Middleware.run(async () => [(await user()).tags, ended]))).toEqual([[], true]);
      await writing;
    });

    // @verifies FR-032-02, FR-032-04
    it('a transaction runs again the times that are set', async () => {
      // SQLite has no connection to lose and no deadlock: the function fails as with one.
      const [lost, deadlock] = [new Error('read ECONNRESET'), new Error('deadlock detected')];
      /** Writes the tag `first` or one after it in each run, which then fails with the next of `failures`; gives when each run began. */
      const tried = async (first: number, ...failures: Error[]): Promise<number[]> => {
        const at: number[] = [];
        const ended = DBModel.transaction(async () => {
          at.push(performance.now());
          await tag(BigInt(first + at.length - 1));
          if (failures[at.length - 1]) throw failures[at.length - 1];
        }, { retryLimit: 3, retryDuration: 40 });
        await (failures.length < 3 ? ended : expect(ended).rejects.toBe(failures[2]));
        return at;
      };
      const at = await request(() => tried(900, lost, deadlock));
      expect(at).toHaveLength(3);
      // A timer may fire up to a millisecond early.
      expect(at[1] - at[0]).toBeGreaterThanOrEqual(39);
      expect(at[2] - at[1]).toBeGreaterThanOrEqual(79);
      expect(await request(() => tried(910, deadlock, deadlock, deadlock))).toHaveLength(3);
      expect(await tags()).toEqual([902]);
    });

    // @verifies FR-032-01, FR-032-03
    it('a connection failure at the COMMIT is not tried again', async () => {
      const lost = new Error('read ECONNRESET');
      const Commit = DBModel.createMiddleware({ execute: async (next, sql, params) => { const done = await next(sql, params); if (sql === 'COMMIT') throw lost; return done; } });
      DBModel.use(Commit);
      onTestFinished(() => { DBModel.removeMiddleware(Commit); });
      let runs = 0;
      await expect(request(() => DBModel.transaction(async () => { runs++; await tag(BigInt(899 + runs)); }, { retryDuration: 1 }))).rejects.toBe(lost);
      expect(runs).toBe(1);
      expect(await tags()).toEqual([900]); // the database had it: a second run would write twice
    });

    // @verifies FR-033-03
    it('a connection failure on the connection an application gives a transaction is not tried again', async () => {
      const lost = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      const runs = async (options: TransactionOptions): Promise<number> => {
        let count = 0;
        await expect(DBModel.transaction(async () => { count++; throw lost; }, { retryDuration: 1, retryLimit: 2, ...options })).rejects.toBe(lost);
        return count;
      };
      await request(async () => {
        const connection = await DBModel.acquireConnection();
        expect(await runs({ connection })).toBe(1);
        connection.release();
        expect(await runs({})).toBeGreaterThan(1);
      });
    });

    // @verifies FR-022-03
    it('the statement a hook and the logger are given is the one the client gets', async () => {
      const logged: unknown[][] = [];
      const logger: Logger = { debug: (...line) => { logged.push(line); }, info() {}, warn() {}, error() {} };
      DBModel.setConfig(config(WRITER), { logger });
      const hooked = statements();
      // SQLite has no list of the statements it ran: they are taken where better-sqlite3 gets them.
      const got: [string, unknown[]][] = [];
      const memory = new Database(':memory:');
      const statement = Object.getPrototypeOf(memory.prepare('SELECT 1')) as { all(...params: unknown[]): unknown };
      memory.close();
      const { all } = statement;
      statement.all = function (this: { source: string }, ...params) { got.push([this.source, params]); return all.apply(this, params); };
      onTestFinished(() => { statement.all = all; });
      await Middleware.run(async () => {
        for (const call of [() => Conformance.posts(1n), () => Conformance.postsByIds([10n, 11n])]) {
          await call();
          const [sql, params] = hooked.at(-1)!;
          expect(params).toHaveLength(1);
          expect(got.at(-1)).toEqual([sql, params]);
          expect(logged).toContainEqual([`SQL: ${sql}`, params]);
        }
      });
      expect(got).toHaveLength(2);
    });

    // @verifies FR-005-01
    it('the statements of a request use one connection', async () => {
      await request(async () => {
        await DBModel.execute(make);
        await user();
        for (const read of [() => DBModel.execute(mine), () => DBModel.transaction(() => DBModel.execute(mine)), () => DBModel.withWriter(() => DBModel.execute(mine))]) {
          expect((await read()).rows.map((row) => Number(row.v))).toEqual([7]);
        }
      });
      await expect(see(mine)).rejects.toThrow('own_mine'); // on another connection
    });

    // @verifies FR-005-01, FR-005-02
    it('the relations, the transactions and raw SQL of a request use one connection', async () => {
      // A temporary table is of the connection that made it, and hides the table of its name.
      const read = async () => [(await user()).tags, (await DBModel.execute('SELECT id FROM conf_tags')).rows.map((row) => Number(row.id))];
      const seen = await request(async () => {
        await DBModel.execute("CREATE TEMP TABLE conf_tags AS SELECT 950 AS id, 10 AS post_id, 'temp' AS label");
        return [await read(), await DBModel.transaction(read)];
      });
      expect(seen).toEqual([[[950], [950]], [[950], [950]]]);
      expect(await tags()).toEqual([]);
    });

    // @verifies FR-005-03
    it('a database the request does not use is not opened', async () => {
      const untouched = config('untouched');
      DBModel.setConfig(config(READER), { writerConfig: untouched });
      expect((await request(user)).name).toBe('reader');
      expect(existsSync(untouched.database!)).toBe(false);
      DBModel.setConfig(untouched, { writerConfig: config(WRITER) });
      expect((await request(() => DBModel.transaction(user))).name).toBe('writer');
      expect(existsSync(untouched.database!)).toBe(false);
    });

    // @verifies FR-005-05
    it('the connection of a request is free after its end, by success or failure', async () => {
      DBModel.setConfig({ ...config(WRITER), timeout: 1 }); // to wait for a connection that is not given back
      const undo = new Error('undo');
      const work = () => DBModel.transaction(() => tag(900n));
      await expect(request(async () => { await work(); throw undo; })).rejects.toBe(undo);
      await expect(request(() => DBModel.transaction(async () => { await tag(901n); throw undo; }))).rejects.toBe(undo);
      await request(() => DBModel.transaction(() => tag(902n)));
      await request(() => DBModel.transaction(() => tag(903n)));
      expect(await tags()).toEqual([900, 902, 903]);
    });

    // @verifies FR-033-01, FR-033-02
    it('a transaction runs on the connection an application gives it, and leaves it open', async () => {
      await request(async () => {
        const connection = await DBModel.acquireConnection();
        await connection.query(make);
        const read = async () => (await DBModel.execute(mine)).rows.map((row) => Number(row.v));
        expect(await DBModel.transaction(read, { connection })).toEqual([7]);
        await expect(DBModel.transaction(async () => { await tag(900n); throw new Error('undo'); }, { connection })).rejects.toThrow('undo');
        expect(await DBModel.transaction(read, { connection })).toEqual([7]);
        expect((await connection.query(mine)).rows.map((row) => Number(row.v))).toEqual([7]);
        connection.release();
      });
      expect(await tags()).toEqual([]);
    });
  }

  // SQLite has no sessions, no deadlock and no list of the statements it ran.
  if (kind !== 'sqlite') {
    // @verifies FR-033-01, FR-033-02, FR-033-03
    it('the connection an application gives a transaction is not given back, closed or replaced', async () => {
      const [session, end] = kind === 'postgres' ? ['SELECT pg_backend_pid() AS s', 'SELECT pg_terminate_backend(%, 5000)'] : ['SELECT CONNECTION_ID() AS s', 'KILL %'];
      const id = async (): Promise<string> => String((await DBModel.execute(session)).rows[0].s);
      DBModel.setConfig({ ...config(WRITER), max: 1, timeout: 1 });
      await request(async () => {
        const connection = await DBModel.acquireConnection();
        const first = String((await connection.query(session)).rows[0].s);
        expect(await DBModel.transaction(id, { connection })).toBe(first);
        await expect(DBModel.transaction(async () => { throw new Error('undo'); }, { connection })).rejects.toThrow('undo');
        expect(await DBModel.transaction(id, { connection })).toBe(first);
        await expect(request(user)).rejects.toThrow(); // the only connection is still taken
        let runs = 0;
        await expect(DBModel.transaction(async () => {
          runs++;
          await see(end.replace('%', await id()));
          await tag(900n);
        }, { connection, retryDuration: 1 })).rejects.toThrow();
        expect(runs).toBe(1);
        connection.release(new Error('broken'));
      });
      expect(await tags()).toEqual([]);
    });

    // @verifies TX-7, FR-033-03
    it.each([false, true])('a connection an application gives a transaction is not the one that took its place (a middleware: %s)', async (hooked) => {
      if (hooked) statements();
      const [session, end] = kind === 'postgres' ? ['SELECT pg_backend_pid() AS s', 'SELECT pg_terminate_backend(%, 5000)'] : ['SELECT CONNECTION_ID() AS s', 'KILL %'];
      const breaks = async (): Promise<void> => {
        const id = String((await DBModel.execute(session)).rows[0].s);
        await Middleware.run(() => Outside.execute(end.replace('%', id)));
        await new Promise((resolve) => setTimeout(resolve, 100));
      };
      let runs = 0;
      const on = async (before: () => Promise<unknown>, inside: () => Promise<unknown>): Promise<number> => {
        const connection = await DBModel.acquireConnection();
        await before();
        const work = async (): Promise<void> => { runs++; await tag(900n); await inside(); await tag(901n); };
        await expect(DBModel.transaction(work, { connection, retryDuration: 1 })).rejects.toThrow();
        return runs;
      };
      const stays = async (): Promise<void> => {};
      await request(async () => {
        expect(await on(breaks, stays)).toBe(0);
        // a write is not sent again: it fails, and the request has another connection by now
        expect(await on(async () => { await breaks(); await expect(DBModel.execute('UPDATE conf_tags SET label = label WHERE id = 900')).rejects.toThrow(); }, stays)).toBe(0);
        // one taken in a transaction, which ended since
        for (const given of [false, true]) {
          const options = given ? { connection: await DBModel.acquireConnection() } : {};
          const connection = await DBModel.transaction(() => DBModel.acquireConnection(), options);
          await DBModel.transaction(stays, { connection });
          await breaks();
          await expect(DBModel.execute('UPDATE conf_tags SET label = label WHERE id = 900')).rejects.toThrow();
          await expect(DBModel.transaction(async () => { runs++; }, { connection })).rejects.toThrow('the connection given broke');
        }
        expect(runs).toBe(0);
        expect(await on(stays, breaks)).toBe(1);
        expect(await on(stays, async () => { await breaks(); throw new Error('deadlock detected'); })).toBe(2);
      });
      expect(await tags()).toEqual([]);
    });

    // @verifies FR-005-04
    it('statements started together run one after the other', async () => {
      const ends: string[] = [];
      const run = (name: string, sql: string): Promise<unknown> => DBModel.execute(sql).then(() => ends.push(name));
      await request(() => Promise.all([run('slow', kind === 'postgres' ? 'SELECT pg_sleep(0.1)' : 'SELECT SLEEP(0.1)'), run('fast', 'SELECT 1 AS one')]));
      expect(ends).toEqual(['slow', 'fast']);
    });

    // @verifies FR-005-03, FR-005-05
    it('a request takes the connections it uses, and gives them back', async () => {
      // With one connection to each database, a request that took one that is not given back fails after a second.
      const one = { max: 1, timeout: 1 };
      DBModel.setConfig({ ...config(READER), ...one }, { writerConfig: { ...config(WRITER), ...one } });
      const write = () => DBModel.transaction(user);
      const undo = new Error('undo');
      for (const use of [user, write]) {
        await request(use);
        await expect(request(async () => { await use(); throw undo; })).rejects.toBe(undo);
      }
      expect(await request(() => DBModel.transaction(async () => (await request(user)).name))).toBe('reader'); // the writer is taken
    });

    // @verifies FR-043-01, CRUD-9-01
    it.each([
      ['find', () => ConfPost.find([[ConfPost.id, 10n]], { forUpdate: true })],
      ['findById', () => ConfPost.findById({ values: [[10n]] }, { forUpdate: true })],
    ])('a row %s reads with forUpdate is locked until the transaction ends', async (_method, read) => {
      const rename = (id: number) => request(() => see(`UPDATE conf_posts SET title = 'other' WHERE id = ${id}`));
      let renamed = false;
      const [write] = await request(() => DBModel.transaction(async () => {
        expect((await read()).map((post) => post.title)).toEqual(['writer']);
        const waiting = rename(10).then(() => { renamed = true; });
        await rename(12); // a row that was not read
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(renamed).toBe(false);
        return [waiting]; // not awaited here: the transaction has to end first
      }));
      await write;
      expect(await see('SELECT title FROM conf_posts WHERE id IN (10, 12) ORDER BY id')).toEqual(['other', 'other']);
    });

    // @verifies FR-043-01, CRUD-9-02
    it('a row read with forShare is shared with another read, and a write of it waits', async () => {
      let written = false;
      const [write] = await request(() => DBModel.transaction(async () => {
        expect((await ConfPost.find([[ConfPost.id, 10n]], { forShare: true })).map((post) => post.title)).toEqual(['writer']);
        const late = new Promise((resolve) => setTimeout(() => resolve('waited'), 10_000));
        expect(await Promise.race([request(() => see('SELECT title FROM conf_posts WHERE id = 10 FOR SHARE')), late])).toEqual(['writer']);
        const waiting = request(() => see("UPDATE conf_posts SET title = 'other' WHERE id = 10")).then(() => { written = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(written).toBe(false);
        return [waiting]; // not awaited here: the transaction has to end first
      }));
      await write;
      expect(await see('SELECT title FROM conf_posts WHERE id = 10')).toEqual(['other']);
    });

    // @verifies RAW-2-2
    if (kind === 'mysql') it('raw SQL sets and releases a savepoint', async () => {
      await request(() => DBModel.transaction(async () => {
        await tag(900n);
        await DBModel.execute('SAVEPOINT s');
        await tag(901n);
        await DBModel.execute('RELEASE SAVEPOINT s');
      }));
      expect(await tags()).toEqual([900, 901]);
    });

    // @verifies CRUD-4-1
    if (kind === 'mysql') it('a middleware is given the write MySQL is sent, without RETURNING', async () => {
      const seen = statements();
      await request(() => undone(async () => { await Conformance.removePostsByAuthorReturning(1n); }));
      const writes = seen.map(([sql]) => sql).filter((sql) => sql.startsWith('DELETE'));
      expect(writes).toHaveLength(1);
      expect(writes[0]).not.toContain('RETURNING');
    });

    // @verifies SQL-1-2
    if (kind === 'postgres') it('the values of $1 and $2 go by their numbers', async () => {
      await request(async () => {
        expect((await DBModel.execute('SELECT $2::int AS a, $1::int AS b', [1, 2])).rows).toEqual([{ a: 2n, b: 1n }]);
        expect((await DBModel.execute('SELECT $2::int - $1::int AS d, $1::int + $1::int AS s', [1, 5])).rows).toEqual([{ d: 4n, s: 2n }]);
      });
    });

    // @verifies FR-032-01
    it('a write whose connection is lost is not sent again', async () => {
      const [session, end, sleep] = kind === 'postgres'
        ? ['SELECT pg_backend_pid() AS s', 'SELECT pg_terminate_backend(%, 5000)', 'pg_sleep(1)']
        : ['SELECT CONNECTION_ID() AS s', 'KILL %', '(SELECT SLEEP(1)) AS s'];
      await request(async () => {
        const id = String((await DBModel.execute(session)).rows[0].s);
        const write = expect(DBModel.execute(`INSERT INTO conf_tags (id, post_id, label) SELECT 900, 10, 'w' FROM ${sleep}`)).rejects.toThrow();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await request(() => see(end.replace('%', id)));
        await write;
      });
      expect(await tags()).toEqual([]); // sent again, it would have been saved
    });

    // @verifies FR-032-03
    it('a failure of the COMMIT, or after it, is not tried again', async () => {
      const [session, end] = kind === 'postgres' ? ['SELECT pg_backend_pid() AS s', 'SELECT pg_terminate_backend(%, 5000)'] : ['SELECT CONNECTION_ID() AS s', 'KILL %'];
      const failures: Record<string, (id: string, commit: () => Promise<unknown>) => Promise<unknown>> = {
        'the connection is lost': async (id, commit) => { await see(end.replace('%', id)); return commit(); },
        'a hook fails after it': async (_id, commit) => { await commit(); throw new Error('deadlock detected'); },
      };
      for (const [name, fail] of Object.entries(failures)) {
        let runs = 0;
        let id = '';
        const Commit = DBModel.createMiddleware({ execute: (next, sql, params) => (sql === 'COMMIT' ? fail(id, () => next(sql, params)) : next(sql, params)) as ReturnType<typeof next> });
        DBModel.use(Commit);
        try {
          await expect(request(() => DBModel.transaction(async () => {
            runs++;
            id = String((await DBModel.execute(session)).rows[0].s);
            await tag(BigInt(899 + runs));
          }, { retryDuration: 1 })), name).rejects.toThrow();
        } finally {
          DBModel.removeMiddleware(Commit);
        }
        expect(runs, name).toBe(1);
      }
      expect(await tags()).toEqual([900]); // of the second
    });

    // @verifies FR-005-01, FR-005-02
    it('the relations, the transactions and the raw SQL of a request use one connection', async () => {
      const [session, sessions] = kind === 'postgres'
        ? ['SELECT pg_backend_pid() AS s', `SELECT pid FROM pg_stat_activity WHERE datname = '${WRITER}' AND pid <> pg_backend_pid()`]
        : ['SELECT CONNECTION_ID() AS s', `SELECT id FROM information_schema.processlist WHERE db = '${WRITER}' AND id <> CONNECTION_ID()`];
      await Middleware.run(async () => {
        const used: number[] = [];
        const note = async (): Promise<void> => {
          await user();
          used.push(Number((await DBModel.execute(session)).rows[0].s));
        };
        await note();
        await DBModel.transaction(async () => { await note(); await tag(900n); });
        await note();
        expect(used).toEqual([used[0], used[0], used[0]]);
        expect((await see(sessions)).map(Number)).toEqual([used[0]]);
      });
    });

    // @verifies FR-032-04, TX-10
    it('a deadlock is tried the times that are set, and its failure is given', async () => {
      const tried = async (options: Parameters<typeof DBModel.transaction>[1]): Promise<number[]> => {
        const at: number[] = [];
        await expect(Middleware.run(() => DBModel.transaction(async () => { at.push(performance.now()); await DBModel.execute(DEADLOCK[kind]); }, options))).rejects.toThrow('again');
        return at;
      };
      const at = await tried({ retryLimit: 3, retryDuration: 40 });
      expect(at).toHaveLength(3);
      // A timer may fire up to a millisecond early.
      expect(at[1] - at[0]).toBeGreaterThanOrEqual(39);
      expect(at[2] - at[1]).toBeGreaterThanOrEqual(79);
      expect(await tried({ retryOnError: false })).toHaveLength(1);
    });

    // @verifies TX-8, SQL-4
    if (kind === 'postgres') it('a procedure that saved a part and failed is not called again', async () => {
      await see("CREATE PROCEDURE own_p() LANGUAGE plpgsql AS $$ BEGIN INSERT INTO conf_tags (id, post_id, label) SELECT COALESCE(MAX(id), 899) + 1, 10, 'p' FROM conf_tags WHERE id >= 900; COMMIT; PERFORM * FROM no_such_table; END $$");
      await Middleware.run(async () => {
        for (let i = 0; i < 3; i++) await expect(DBModel.execute('CALL own_p()')).rejects.toThrow('no_such_table');
      });
      expect(await tags()).toEqual([900, 901, 902]);
    });

    // @verifies FR-022-03
    it('the statement a hook and the logger are given is the one the database gets', async () => {
      const last = kind === 'postgres'
        ? `SELECT query FROM pg_stat_activity WHERE datname = '${WRITER}' AND pid <> pg_backend_pid()`
        : `SELECT h.sql_text FROM performance_schema.events_statements_history h JOIN performance_schema.threads t USING (thread_id) WHERE t.processlist_db = '${WRITER}' AND t.processlist_id <> CONNECTION_ID() AND h.sql_text IS NOT NULL`;
      const logged: unknown[][] = [];
      const logger: Logger = { debug: (...line) => { logged.push(line); }, info() {}, warn() {}, error() {} };
      DBModel.setConfig(config(WRITER), { logger });
      const hooked = statements();
      await Middleware.run(async () => {
        const byIds = () => Conformance.postsByIds([10n, 11n]);
        for (const call of [() => Conformance.posts(1n), byIds]) {
          await call();
          const [sql, params] = hooked.at(-1)!;
          expect(params).toHaveLength(kind === 'mysql' && call === byIds ? 2 : 1);
          // A hook is given the placeholders as `?`, whose numbers PostgreSQL gets after the last hook. mysql2 writes the values
          // into the text it sends.
          const run = kind === 'postgres' ? sql.replace('?', '$1') : sql;
          const written = params.reduce<string>((text, value) => text.replace('?', typeof value === 'string' ? `'${value}'` : String(value)), sql);
          expect(await see(last)).toContain(kind === 'mysql' ? written : run);
          expect(logged).toContainEqual([`SQL: ${run}`, params]);
        }
      });
    });

    // @verifies FR-036-04
    it('a SELECT with INTO reaches the writer', async () => {
      DBModel.setConfig(config(READER), { writerConfig: config(WRITER) });
      const [into, kept] = kind === 'postgres'
        ? ['SELECT name AS n INTO TEMP own_into FROM conf_users WHERE id = 1', 'SELECT n FROM own_into']
        : ['SELECT name INTO @own_into FROM conf_users WHERE id = 1', 'SELECT @own_into AS n'];
      await Middleware.run(async () => {
        await DBModel.execute(into);
        expect((await DBModel.execute(kept)).rows).toEqual([{ n: 'writer' }]);
      });
    });

    // @verifies FR-006-03
    it('two requests at the same time have connections of their own, and neither sees what the other has not committed', async () => {
      const meeting = (): (() => Promise<void>) => {
        let come = 0;
        let all!: () => void;
        const both = new Promise<void>((resolve) => { all = resolve; });
        return () => { if (++come === 2) all(); return both; };
      };
      const [wrote, read] = [meeting(), meeting()];
      const own = (id: bigint) => request(() => DBModel.transaction(async () => {
        await tag(id);
        await wrote();
        const seen = (await user()).tags;
        await read();
        return seen;
      }));
      expect(await Promise.all([own(900n), own(901n)])).toEqual([[900], [901]]);
      expect(await tags()).toEqual([900, 901]);
    });
  }
});
