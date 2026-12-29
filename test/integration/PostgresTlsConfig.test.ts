/**
 * `DBConfig.postgres.ssl` against a PostgreSQL server that accepts TLS only (docker-compose.tls.yml): what
 * connects, and what does not. The server's certificate holds `localhost` and `127.0.0.1`, not `127.0.0.2`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeAllPools, DBModel, type DBConfig } from '../../src';
import { resolveConnectionConfig } from '../../src/scp/connection-routing';
import { pgPoolFactory } from '../../src/scp/makesql/pool-executor';
import { request } from '../helpers/requests';
import { skipIntegrationTests } from '../helpers/setup';

const PORT = Number(process.env.TEST_TLS_PG_PORT ?? '5434');
const pem = (name: string): string => readFileSync(join(process.env.TEST_TLS_DIR ?? '/tmp/litedbmodel-tls', name), 'utf8');

/** A name of 127.0.0.1, given here, that the certificate of the server does not hold: it holds `localhost`. */
const OTHER_NAME = 'db.test';

function config(host: string, postgres?: DBConfig['postgres'], port = PORT): DBConfig {
  return { driver: 'postgres', host, port, database: 'postgres', user: 'testuser', password: 'testpass', max: 1, ...(postgres === undefined ? {} : { postgres }) };
}

/** Whether the connection is over TLS, and the client certificate the server was given. */
async function session(host: string, postgres?: DBConfig['postgres'], port = PORT): Promise<Record<string, unknown>> {
  const Base = DBModel.createDBBase(config(host, postgres, port));
  const { rows } = await request(() => Base.execute('SELECT ssl, client_dn FROM pg_stat_ssl WHERE pid = pg_backend_pid()'));
  return rows[0];
}

// @verifies CONF-5-01, CONF-5-02, CONF-5-03
describe.skipIf(skipIntegrationTests)('TypeScript postgres: postgres.ssl', () => {
  beforeAll(() => {
    const lookup = dns.lookup as (...args: unknown[]) => void;
    vi.spyOn(dns, 'lookup').mockImplementation(((name: string, ...rest: unknown[]) => lookup(name === OTHER_NAME ? '127.0.0.1' : name, ...rest)) as never);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await closeAllPools();
  });
  afterAll(() => { vi.restoreAllMocks(); });

  // @verifies CONF-5-01
  it('TypeScript postgres: connects over TLS only, and a server without TLS fails the connection', async () => {
    const ssl = { ca: pem('ca.pem') };
    expect(await session('localhost', { ssl })).toEqual({ ssl: true, client_dn: null });
    expect(await session('127.0.0.1', { ssl })).toEqual({ ssl: true, client_dn: null });
    expect(await session('localhost', { ssl: { ...ssl, cert: pem('client.pem'), key: pem('client.key') } })).toEqual({ ssl: true, client_dn: '/CN=testclient' });
    // The database of the other tests, which has no TLS.
    const plain = Number(process.env.TEST_DB_PORT ?? '5433');
    const Base = DBModel.createDBBase({ ...config('127.0.0.1', { ssl }, plain), database: 'testdb' });
    await expect(request(() => Base.execute('SELECT 1'))).rejects.toThrow(/does not support SSL/);
  });

  // @verifies CONF-5-02
  it('TypeScript postgres: fails on another CA, and on a name or an IP address the certificate does not hold', async () => {
    await expect(session('localhost', { ssl: { ca: pem('other-ca.pem') } })).rejects.toThrow(/certificate/i);
    // Without `ca`: the certificate authorities of Node.js, which do not hold the test CA.
    await expect(session('localhost', { ssl: {} })).rejects.toThrow(/certificate/i);
    await expect(session('127.0.0.2', { ssl: { ca: pem('ca.pem') } })).rejects.toThrow(/altnames/i);
    await expect(session(OTHER_NAME, { ssl: { ca: pem('ca.pem') } })).rejects.toThrow(/altnames/i);
  });

  it('TypeScript postgres: only false turns a check off', async () => {
    expect(await session('127.0.0.2', { ssl: { ca: pem('other-ca.pem'), rejectUnauthorized: false } })).toMatchObject({ ssl: true });
    expect(await session('127.0.0.2', { ssl: { ca: pem('ca.pem'), verifyIdentity: false } })).toMatchObject({ ssl: true });
    expect(await session(OTHER_NAME, { ssl: { ca: pem('ca.pem'), verifyIdentity: false } })).toMatchObject({ ssl: true });
    // The chain is still checked without the name. The pool of the line above is not taken for this one.
    await expect(session(OTHER_NAME, { ssl: { ca: pem('other-ca.pem'), verifyIdentity: false } })).rejects.toThrow(/certificate/i);
    await expect(session(OTHER_NAME, { ssl: { ca: pem('ca.pem') } })).rejects.toThrow(/altnames/i);
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    await expect(session('localhost', { ssl: { ca: pem('other-ca.pem') } })).rejects.toThrow(/certificate/i);
  });

  // @verifies CONF-5-03
  it('TypeScript postgres: the setting comes before PGSSLMODE, which works as before without it', async () => {
    vi.stubEnv('PGSSLMODE', 'disable');
    expect(await session('localhost', { ssl: { ca: pem('ca.pem') } })).toMatchObject({ ssl: true });
    await expect(session('localhost')).rejects.toThrow(/pg_hba\.conf/);
    await closeAllPools();
    vi.stubEnv('PGSSLMODE', 'no-verify');
    expect(await session('127.0.0.2')).toMatchObject({ ssl: true });
    await expect(session('127.0.0.2', { ssl: { ca: pem('ca.pem') } })).rejects.toThrow(/altnames/i);
  });

  it('TypeScript postgres: the pool of the generated code takes postgres.ssl', async () => {
    vi.stubEnv('PGSSLMODE', 'disable');
    const connect = async (ca: string): Promise<unknown> => {
      const { pool, close } = pgPoolFactory(pg)(resolveConnectionConfig({ ...config('localhost'), maxPool: 1, postgres: { ssl: { ca: pem(ca) } } }), 'reader');
      try {
        const conn = await pool.acquire();
        const rows = await conn.execute('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()', []);
        await pool.release(conn);
        return rows;
      } finally {
        await close();
      }
    };
    expect(await connect('ca.pem')).toMatchObject([{ ssl: true }]);
    await expect(connect('other-ca.pem')).rejects.toThrow(/certificate/i);
  });

  it('TypeScript postgres: writerConfig takes postgres.ssl of the configuration when it does not write it', async () => {
    vi.stubEnv('PGSSLMODE', 'disable');
    const written = (writer: Partial<DBConfig>): Promise<unknown> => {
      const Base = DBModel.createDBBase(config('localhost', { ssl: { ca: pem('ca.pem') } }), { writerConfig: { database: 'postgres', ...writer } });
      return request(() => Base.withWriter(async () => (await Base.execute('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0]));
    };
    expect(await written({ host: '127.0.0.1' })).toEqual({ ssl: true });
    await expect(written({ host: '127.0.0.1', postgres: { ssl: { ca: pem('other-ca.pem') } } })).rejects.toThrow(/certificate/i);
  });
});
