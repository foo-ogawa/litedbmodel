/** Combinations of the options of `parts` in which every pair of options of two parts is met at least once. */
export type Parts = Readonly<Record<string, readonly string[]>>;
export type Case<P extends Parts> = { [K in keyof P]: P[K][number] };

/** @param allowed Is the pair of options one that can be written? */
export function pairwise<P extends Parts>(parts: P, allowed: (c: Partial<Case<P>>) => boolean = () => true): Case<P>[] {
  const names = Object.keys(parts) as (keyof P & string)[];
  const key = (a: string, x: string, b: string, y: string): string => `${a}=${x}&${b}=${y}`;
  const left = new Set<string>();
  names.forEach((a, i) => names.slice(i + 1).forEach((b) => parts[a].forEach((x) => parts[b].forEach((y) => {
    if (allowed({ [a]: x, [b]: y } as Partial<Case<P>>)) left.add(key(a, x, b, y));
  }))));
  const cases: Case<P>[] = [];
  while (left.size > 0) {
    const [first] = left;
    const c: Record<string, string> = Object.fromEntries(first.split('&').map((p) => p.split('=')));
    for (const n of names) {
      if (n in c) continue;
      let best: string | undefined;
      let most = -1;
      for (const x of parts[n]) {
        if (!allowed({ ...c, [n]: x } as Partial<Case<P>>)) continue;
        const met = names.filter((m) => m in c).filter((m) => left.has(names.indexOf(m) < names.indexOf(n) ? key(m, c[m], n, x) : key(n, x, m, c[m]))).length;
        if (met > most) [best, most] = [x, met];
      }
      if (best === undefined) break;
      c[n] = best;
    }
    left.delete(first);
    if (Object.keys(c).length < names.length) continue;
    names.forEach((a, i) => names.slice(i + 1).forEach((b) => left.delete(key(a, c[a], b, c[b]))));
    cases.push(c as Case<P>);
  }
  return cases;
}
