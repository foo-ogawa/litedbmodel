/** `DBConfig.mysql2.ssl` against a MySQL server that has TLS (docker-compose.tls.yml): what connects, and what does not. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeAllPools, DBModel, type DBConfig } from '../../src';
import { request } from '../helpers/requests';
import { skipIntegrationTests } from '../helpers/setup';

const PORT = Number(process.env.TEST_TLS_MYSQL_PORT ?? '3308');
const pem = (name: string): string => readFileSync(join(process.env.TEST_TLS_DIR ?? '/tmp/litedbmodel-tls', name), 'utf8');

/** A name of 127.0.0.1, given here, that the certificate of the server does not hold: it holds `localhost`. */
const OTHER_NAME = 'db.test';

/** The cipher of a connection of `tlsuser`, an account that requires TLS. */
async function cipher(host: string, mysql2?: DBConfig['mysql2']): Promise<unknown> {
  const Base = DBModel.createDBBase({
    driver: 'mysql', host, port: PORT, database: 'testdb', user: 'tlsuser', password: 'testpass', max: 1, ...(mysql2 === undefined ? {} : { mysql2 }),
  });
  const { rows } = await request(() => Base.execute("SHOW STATUS LIKE 'Ssl_cipher'"));
  return rows[0].Value;
}

// @verifies CONF-2-01, CONF-2-02, FR-020-01
describe.skipIf(skipIntegrationTests)('a mysql server that requires TLS', () => {
  beforeAll(() => {
    const lookup = dns.lookup as (...args: unknown[]) => void;
    vi.spyOn(dns, 'lookup').mockImplementation(((name: string, ...rest: unknown[]) => lookup(name === OTHER_NAME ? '127.0.0.1' : name, ...rest)) as never);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await closeAllPools();
  });

  // README.md@a93f47ca line 144 (`ca` with `verifyIdentity: true`), and CHANGELOG.md@a93f47ca lines 146-147: an option that is not set
  // keeps the default of mysql2, which checks the certificate and not the name
  it('is connected to over TLS with the CA of the server', async () => {
    expect(await cipher('localhost', { ssl: { ca: pem('ca.pem'), verifyIdentity: true } })).toMatch(/./);
    expect(await cipher(OTHER_NAME, { ssl: { ca: pem('ca.pem') } })).toMatch(/./);
  });

  // @verifies FR-020-02
  it('is refused when its certificate or its name does not match', async () => {
    await expect(cipher('localhost', { ssl: { ca: pem('other-ca.pem') } })).rejects.toThrow(/certificate/i);
    await expect(cipher('localhost', { ssl: {} })).rejects.toThrow(/certificate/i);
    await expect(cipher(OTHER_NAME, { ssl: { ca: pem('ca.pem'), verifyIdentity: true } })).rejects.toThrow(/certificate|altnames/i);
  });

  it('refuses a connection without TLS', async () => {
    await expect(cipher('localhost')).rejects.toThrow(/Access denied/);
  });
});
