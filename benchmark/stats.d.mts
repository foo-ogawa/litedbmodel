// @implements BENCH-2
export function median(xs: readonly number[]): number;
// @implements BENCH-2
export function rankSum(xs: readonly number[], ys: readonly number[]): number;
// @implements BENCH-2
export function signedRank(differences: readonly number[]): number;
// @implements BENCH-2
export function benjaminiHochberg(ps: readonly number[], rate: number): boolean[];
// @implements BENCH-2
export function hodgesLehmann(xs: readonly number[], ys: readonly number[]): number;
// @implements BENCH-2
export function slowerThanKept(rows: readonly (readonly [name: string, now: readonly number[], then: readonly number[]])[]): string[];
