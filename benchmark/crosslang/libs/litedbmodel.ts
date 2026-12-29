import { createRequire } from 'node:module';
import { note, sent, MYSQL, PG, POOL, type Dialect, type Library } from './library.js';

/**
 * litedbmodel: the methods of `behaviors.ts`, compiled beside a build of the library in `root`. `generated`: the code
 * generated of them runs in their place. One build cannot do both in a process, so each has a copy (`run.sh`).
 */
// @implements BENCH-3
export async function open(root: string, d: Dialect, generated: boolean): Promise<Library> {
  const { DBModel, Middleware, closeAllPools } = createRequire(`${root}/dist/index.cjs`)(`${root}/dist/index.cjs`);
  const { callBench } = await import(`${root}/benchmark/crosslang-build/call.js`);
  if (generated) await import(`${root}/benchmark/crosslang-build/ts-cell/bench_${d}.js`);
  const off = (): void => {};
  const logger = { debug: (m: string) => (d === 'sqlite' && m.startsWith('SQL: ') ? note(m.slice(5)) : undefined), info: off, warn: off, error: off };
  const config = d === 'sqlite' ? { database: ':memory:', driver: d } : d === 'postgres' ? { driver: d, ...PG, max: POOL } : { driver: d, ...MYSQL, mysql2: { allowPublicKeyRetrieval: true }, max: POOL };
  DBModel.setConfig(config, sent === undefined ? {} : { logger });
  const plain = async (v: any): Promise<unknown> => {
    if (Array.isArray(v)) return Promise.all(v.map(plain));
    if (!(v instanceof DBModel)) return v;
    const out: Record<string, unknown> = Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('_')));
    for (const relation of ['posts', 'comments']) if (v._relationCache?.has(`hasMany:${relation}`)) out[relation] = await plain(await v[relation]);
    return out;
  };
  return {
    run: (op, input) => Middleware.run(() => callBench(op, input)),
    plain: (result) => Middleware.run(() => plain(result)),
    seed: d === 'sqlite' ? (statements) => Middleware.run(async () => { for (const sql of statements) await DBModel.execute(sql); }) : undefined,
    close: () => closeAllPools(),
  };
}
