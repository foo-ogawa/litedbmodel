/**
 * Databases a test tells apart by their rows: SQLite files, or databases of the test PostgreSQL. Each has the table
 * `place_rows (name TEXT)`, and is read here on a connection of its own, past everything under test.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';
import { DBModel, column, model, type DBConfig } from '../../src';
import { pgConfig } from './setup';

export interface Place {
  readonly config: DBConfig;
  /** The names stored, sorted. */
  stored(): Promise<string[]>;
}

export interface Places {
  readonly all: readonly Place[];
  /** Empty every table. */
  reset(): Promise<void>;
  drop(): Promise<void>;
}

const TABLE = 'CREATE TABLE place_rows (name TEXT)';

export async function sqlitePlaces(count: number): Promise<Places> {
  const folder = mkdtempSync(join(tmpdir(), 'places-'));
  const files = Array.from({ length: count }, (_, i) => new Database(join(folder, `${i}.db`)));
  for (const db of files) db.exec(TABLE);
  return {
    all: files.map((db) => ({
      config: { driver: 'sqlite', database: db.name },
      stored: async () => (db.prepare('SELECT name FROM place_rows ORDER BY name').all() as { name: string }[]).map((r) => r.name),
    })),
    reset: async () => void files.forEach((db) => db.exec('DELETE FROM place_rows')),
    drop: async () => {
      for (const db of files) db.close();
      rmSync(folder, { recursive: true });
    },
  };
}

export async function postgresPlaces(count: number): Promise<Places> {
  const server = new pg.Client(connection(pgConfig.database));
  await server.connect();
  const names = Array.from({ length: count }, (_, i) => `ldbm_place_${process.pid}_${i}`);
  const clients: pg.Client[] = [];
  for (const name of names) {
    await server.query(`DROP DATABASE IF EXISTS ${name}`);
    await server.query(`CREATE DATABASE ${name}`);
    const client = new pg.Client(connection(name));
    await client.connect();
    await client.query(TABLE);
    clients.push(client);
  }
  return {
    all: names.map((database, i) => ({
      config: { ...pgConfig, database },
      stored: async () => (await clients[i].query('SELECT name FROM place_rows ORDER BY name')).rows.map((r: { name: string }) => r.name),
    })),
    reset: async () => void (await Promise.all(clients.map((client) => client.query('DELETE FROM place_rows')))),
    drop: async () => {
      for (const client of clients) await client.end();
      for (const name of names) await server.query(`DROP DATABASE IF EXISTS ${name}`);
      await server.end();
    },
  };
}

const connection = (database: string): pg.ClientConfig => ({ host: pgConfig.host, port: pgConfig.port, user: pgConfig.user, password: pgConfig.password, database });

/** A model of `place_rows`, and what the tests do with it. */
export type Rows = typeof DBModel & {
  add(name: string): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  remove(name: string): Promise<unknown>;
  names(): Promise<(string | undefined)[]>;
};

/** A new one on `Base`. */
export function rowsOf(Base: typeof DBModel): Rows {
  @model('place_rows')
  class RowsModel extends Base {
    @column.text() name?: string;
  }
  const Rows = RowsModel.asModel();
  return Object.assign(Rows, {
    add: (name: string) => Rows.create([[Rows.name, name]]),
    rename: (from: string, to: string) => Rows.update([[Rows.name, from]], [[Rows.name, to]]),
    remove: (name: string) => Rows.delete([[Rows.name, name]]),
    names: async () => (await Rows.find([], { order: 'name' })).map((row) => row.name),
  });
}
