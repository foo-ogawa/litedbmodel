/**
 * A request that starts without the middlewares of the process (`Middleware.run` with `inherit: false`), and what `DBModel.use`,
 * `removeMiddleware` and `clearMiddlewares` do inside it. In-memory SQLite.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, createMiddleware, DBModel, Middleware } from '../../src';

let ran: string[] = [];
const named = (name: string) => createMiddleware({
  execute: async (next, sql, params) => {
    ran.push(name);
    return next(sql, params);
  },
});
/** The middlewares a statement passes. */
async function read(): Promise<string[]> {
  ran = [];
  await DBModel.execute('SELECT 1 AS n');
  return ran;
}

// @verifies MW-1, MW-2
describe('a request without the middlewares of the process on sqlite', () => {
  beforeAll(() => DBModel.setConfig({ driver: 'sqlite', database: ':memory:' }));
  afterEach(() => DBModel.clearMiddlewares());
  afterAll(() => closeAllPools());

  it('has the ones registered inside it, and so does a request inside it', async () => {
    DBModel.use(named('process'));
    const own = named('own');
    await Middleware.run(async () => {
      expect(await read()).toEqual([]);
      const off = DBModel.use(own);
      expect(await read()).toEqual(['own']);
      expect(DBModel.getMiddlewares()).toEqual([own]);
      await Middleware.run(async () => expect(await read()).toEqual(['own']));
      off();
      expect(await read()).toEqual([]);
    }, { inherit: false });
    await Middleware.run(async () => expect(await read()).toEqual(['process']));
  });

  // @verifies MW-2, FR-034-06
  it('one is taken off alone, or all of them', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map(named);
    const now = (): Promise<unknown> => Middleware.run(read);
    const off = DBModel.use(a);
    DBModel.use(b);
    DBModel.use(c);
    expect(await now()).toEqual(['a', 'b', 'c']);
    off();
    expect(await now()).toEqual(['b', 'c']);
    expect(DBModel.removeMiddleware(c)).toBe(true);
    expect(await now()).toEqual(['b']);
    DBModel.use(a);
    DBModel.clearMiddlewares();
    expect(await now()).toEqual([]);
  });

  it('takes off its own alone', async () => {
    const [a, b] = [named('a'), named('b')];
    DBModel.use(a);
    await Middleware.run(async () => {
      DBModel.use(b);
      expect(DBModel.removeMiddleware(a)).toBe(false);
      DBModel.clearMiddlewares();
      expect(await read()).toEqual([]);
    }, { inherit: false });
    await Middleware.run(async () => expect(await read()).toEqual(['a']));
  });

  it('the function `use` returned takes it off where it was registered', async () => {
    const off = DBModel.use(named('process'));
    await Middleware.run(async () => off(), { inherit: false });
    await Middleware.run(async () => expect(await read()).toEqual([]));
  });

  // @verifies MW-2, FR-034-08
  it('two requests at the same time have their own', async () => {
    const seen = await Promise.all(['a', 'b'].map((name) => Middleware.run(async () => {
      const here: string[] = [];
      DBModel.use(createMiddleware({ execute: async (next, sql, params) => { here.push(name); return next(sql, params); } }));
      await DBModel.execute('SELECT 1 AS n');
      await DBModel.execute('SELECT 2 AS n');
      return here;
    }, { inherit: false })));
    expect(seen).toEqual([['a', 'a'], ['b', 'b']]);
  });
});
