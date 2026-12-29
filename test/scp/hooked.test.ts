/** A hook registered in TypeScript does not run in the code of another language: with one registered, that code is not generated. */
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { DBModel } from '../../src';
import { lowerModule } from '../../src/scp/emit/lower';

const spec = { source: fileURLToPath(new URL('./hooked-repo.ts', import.meta.url)), behavior: 'Hooked', dialect: 'sqlite' } as const;
const LANGUAGES = ['go', 'python', 'php', 'rust'] as const;
/** The methods that are refused for a hook. */
const refused = async (language: (typeof LANGUAGES)[number]): Promise<string[]> => {
  const message = await lowerModule({ ...spec, language }).then(() => '', (e: Error) => e.message);
  return [...message.matchAll(/ Hooked\.(\w+): a middleware registered by DBModel\.use has a '(\w+)' hook, .*register it where the TypeScript application starts/g)].map(([, method, kind]) => {
    expect(kind).toBe(method);
    return method;
  });
};

// @verifies GEN-13, MW-2
describe('the generation with a middleware registered', () => {
  afterEach(() => DBModel.clearMiddlewares());

  it('refuses each method whose kind has a hook in another language, and none in TypeScript', async () => {
    const { KINDS, hookOf } = await import('./hooked-repo'); // the file registers its own
    for (const language of LANGUAGES) expect(await refused(language), language).toEqual([...KINDS]);
    expect((await lowerModule({ ...spec, language: 'typescript' }, true)).skipped).toEqual([]);

    DBModel.clearMiddlewares();
    DBModel.use(hookOf(['create']));
    expect(await refused('go')).toEqual(['create']);
  });

  it('refuses nothing when it is registered in no file the generation reads, or has no hook of a kind', async () => {
    await import('./hooked-repo');
    DBModel.clearMiddlewares();
    for (const language of LANGUAGES) expect((await lowerModule({ ...spec, language })).bound, language).toHaveLength(9);
    DBModel.use(DBModel.createMiddleware({ execute: async (next: (...a: unknown[]) => unknown, ...args: unknown[]) => next(...args) } as never));
    expect((await lowerModule({ ...spec, language: 'go' })).bound).toHaveLength(9);
  });
});
