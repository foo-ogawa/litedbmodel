/** Whether a PostgreSQL connection asks for TLS, by `PGSSLMODE`: what the server is sent first. No database is needed. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type AddressInfo } from 'node:net';
import { DBModel, closeAllPools } from '../../src';
import { buildRoutingConfig } from '../../src/scp';

/** The codes of PostgreSQL's first messages: a request for TLS, and the start of a session in plain text (protocol 3.0). */
const SSL_REQUEST = 80877103;
const STARTUP = 196608;

/** The code of every message that a connection of `DBModel` sends to a server that has no TLS and answers nothing else. */
async function sentFirst(): Promise<number[]> {
  const codes: number[] = [];
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (message) => {
      codes.push(message.readInt32BE(4));
      if (codes.at(-1) === SSL_REQUEST) socket.write('N');
      else socket.destroy();
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = server.address() as AddressInfo;
    const Base = DBModel.createDBBase({ driver: 'postgres', host: '127.0.0.1', port, database: 'd', user: 'u', password: 'p', max: 1 });
    await expect(Base.execute('SELECT 1')).rejects.toThrow();
  } finally {
    await closeAllPools();
    await new Promise((resolve) => { server.close(resolve); });
  }
  return codes;
}

afterEach(() => { vi.unstubAllEnvs(); });

// @verifies CONF-5, CONF-5-1
describe('TLS to PostgreSQL', () => {
  // src/drivers/postgres.ts@a93f47ca lines 53-68: the pool is given no `ssl`, so `pg` decides, and its default is plain text
  it('is not asked for without PGSSLMODE', async () => {
    vi.stubEnv('PGSSLMODE', undefined);
    expect(new Set(await sentFirst())).toEqual(new Set([STARTUP]));
  });

  // CONF-5: `pg` takes the TLS of the libpq variables. A server without TLS is not sent the session in plain text
  it('is asked for with PGSSLMODE=require, and the connection fails without it', async () => {
    vi.stubEnv('PGSSLMODE', 'require');
    expect(new Set(await sentFirst())).toEqual(new Set([SSL_REQUEST]));
  });
});

// @verifies FR-020-03
describe('a TLS setting of another database: postgres.ssl', () => {
  it.each(['mysql', 'sqlite'] as const)('TypeScript %s: postgres.ssl fails setConfig, createDBBase and the routing of a context', (driver) => {
    failsFor(driver, { postgres: { ssl: {} } }, `'postgres.ssl' is not supported by the ${driver} driver`);
  });
});

// @verifies FR-020-03
describe('a TLS setting of another database: mysql2', () => {
  it.each(['postgres', 'sqlite'] as const)('TypeScript %s: mysql2 fails setConfig, createDBBase and the routing of a context', (driver) => {
    failsFor(driver, { mysql2: { ssl: {} } }, `'mysql2' is not supported by the ${driver} driver`);
  });
});

/** A setting `tls` of another database fails, also in writerConfig, before a pool is built. */
function failsFor(driver: 'postgres' | 'mysql' | 'sqlite', tls: object, failure: string): void {
  const plain = { driver, host: '127.0.0.1', port: 1, database: ':memory:' };
  const set = { ...plain, ...tls };
  for (const [config, options] of [[set, {}], [plain, { writerConfig: set }]] as const) {
    expect(() => DBModel.setConfig(config, options)).toThrow(failure);
    expect(() => DBModel.createDBBase(config, options)).toThrow(failure);
  }
  const built = () => { throw new Error('a pool is built'); };
  expect(() => buildRoutingConfig([{ config: set, poolFactory: built }])).toThrow(failure);
}
