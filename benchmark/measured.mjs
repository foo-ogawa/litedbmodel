/**
 * What the results beside `<file>` were measured of, and on: the version, the commit, the date, the machine, and the versions of
 * the databases, the languages and the libraries. The scripts of the bench write it, and the documents read it.
 *
 *   node benchmark/measured.mjs <file> <sets>
 *
 * It fails where files differ from the commit, but for results. A language that is not here stays as the file has it from the
 * same commit: a cell may run on a machine of its own.
 */
// @implements BENCH-1, DOCS-1
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, cpus, release, totalmem, type } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const [file, sets] = process.argv.slice(2);
if (file === undefined || !(Number(sets) > 0)) throw new Error('usage: node benchmark/measured.mjs <file> <sets>');

const said = (command, ...args) => execFileSync(command, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const changed = said('git', 'status', '--porcelain', '--', '.', ':!benchmark/results', ':!benchmark/crosslang/results', ':!benchmark/layers/results');
if (changed !== '') throw new Error(`the files are not those of a commit:\n${changed}`);
const commit = said('git', 'rev-parse', 'HEAD');

const versionOf = (command, args, version) => {
  try {
    return version.exec(said(command, ...args))?.[1] ?? null;
  } catch {
    return null;
  }
};
const require = createRequire(join(ROOT, 'benchmark/package.json'));
const packageVersion = (name) => JSON.parse(readFileSync(join(ROOT, 'benchmark/node_modules', name, 'package.json'), 'utf8')).version;

/** The version of a server that is up, `null` without one. */
async function serverVersion(connect) {
  try {
    return await connect();
  } catch {
    return null;
  }
}
const env = process.env;
const postgres = await serverVersion(async () => {
  const { Client } = require('pg');
  const client = new Client({ host: env.TEST_DB_HOST ?? 'localhost', port: Number(env.TEST_DB_PORT ?? 5433), user: env.TEST_DB_USER ?? 'testuser', password: env.TEST_DB_PASSWORD ?? 'testpass', database: env.TEST_DB_NAME ?? 'testdb' });
  await client.connect();
  const { rows } = await client.query('SHOW server_version');
  await client.end();
  return rows[0].server_version;
});
const mysql = await serverVersion(async () => {
  const connection = await require('mysql2/promise').createConnection({ host: env.TEST_MYSQL_HOST ?? '127.0.0.1', port: Number(env.TEST_MYSQL_PORT ?? 3307), user: env.TEST_MYSQL_USER ?? 'testuser', password: env.TEST_MYSQL_PASSWORD ?? 'testpass' });
  const [[row]] = await connection.query('SELECT VERSION() AS version');
  await connection.end();
  return row.version;
});
const sqlite = new (require('better-sqlite3'))(':memory:').prepare('SELECT sqlite_version() AS version').get().version;

const before = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const kept = before.commit === commit ? before : {};
const or = (now, then = {}) => Object.fromEntries(Object.entries(now).map(([name, version]) => [name, version ?? then[name] ?? null]));

writeFileSync(file, `${JSON.stringify({
  version: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
  commit,
  date: new Date().toISOString().slice(0, 10),
  sets: Number(sets),
  machine: { cpu: cpus()[0].model, cores: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), os: `${type()} ${release()} ${arch()}` },
  databases: or({ postgres, mysql, sqlite }, kept.databases),
  runtimes: or({
    node: process.versions.node,
    go: versionOf('go', ['version'], /go(\d\S*)/),
    rust: versionOf('rustc', ['--version'], /rustc (\S+)/),
    python: versionOf('python3', ['--version'], /Python (\S+)/),
    php: versionOf('php', ['--version'], /PHP (\S+)/),
  }, kept.runtimes),
  libraries: Object.fromEntries(['pg', 'mysql2', 'better-sqlite3', 'kysely', 'drizzle-orm', '@prisma/client', 'typeorm'].map((name) => [name, packageVersion(name)])),
}, null, 2)}\n`);
