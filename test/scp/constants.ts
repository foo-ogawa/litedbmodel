/** Constants written the ways an application writes them; `ConstantsRepo` takes each. */

export enum Kind { New = 'new', Old = 'old' }
export namespace Names {
  export const FIRST = 'first';
}
export const NESTED = { a: 'a', deep: { b: 'b' } } as const;
export const FROZEN = Object.freeze({ c: 'c' });
export const LIST = ['l0', 'l1'] as const;
export const { a: TAKEN } = NESTED;
export const [ENTRY] = LIST;
export const SPREAD = { ...NESTED, own: 'own' } as const;
export default 'by default';
export const PLAIN = Object.freeze({ a: 'plain', deep: Object.freeze({ b: 'deep' }) });
export const { absent = 'default' }: { absent?: string } = {};
export class Static {
  static readonly NAME = 'static';
}

// What can change, or is known only when the program runs.
export const WRITABLE = { a: 'a' };
export const HALF_FROZEN = Object.freeze({ a: 'a', deep: { b: 'b' } });
export const MOMENT = new Date('2026-01-02T03:04:05.678Z');
export let changing = 'now';
export const readChanging = (): string => (changing = `${changing}!`);
export enum Computed { At = 'x'.length }
export const { region = process.env.REGION ?? 'a' }: { region?: string } = {};
export const { HOME: home = 'a' } = process.env;
export const INDEXED = ['a'];
export const setIndexed = (): string => (INDEXED[0] = 'b');
export const FIELD = { a: 'a' };
export const swapField = (): void => void ([FIELD.a] = ['b']);
export const ASSIGNED = { a: 'a' };
export const assign = (): object => Object.assign(ASSIGNED, { a: 'b' });
export const ALIASED = { a: 'a' };
const alias = ALIASED;
export const setAlias = (): string => (alias.a = 'b');
export const NESTED_ALIAS = { deep: { b: 'b' } };
export const nested = NESTED_ALIAS.deep;
export const GROWING = ['a'];
export const grow = (): number => GROWING.push('b');
export const OPTIONS: { limit: number; order?: string } = { limit: 5 };
export const setLimit = (n: number): number => (OPTIONS.limit = n);
export const CONFIG = { page: { limit: 5 } };
export const setPage = (n: number): object => (CONFIG.page = { limit: n });
export const KEYED: Record<string, number> = { limit: 5 };
export const setKey = (k: string, n: number): number => (KEYED[k] = n);
export class Mutable {
  static NAME = 'mutable';
}
