/** How many SQL texts are remembered. A statement's text is fixed by its declaration but for an optional WHERE. */
// @implements PERF-3
const MAX_TEXTS = 1024;

/** `derive`, remembered by the SQL text: a program has few statements, and repeats them. */
// @implements PERF-3
export function textMemo<T>(derive: (sql: string) => T): (sql: string) => T {
  const known = new Map<string, T>();
  return (sql) => {
    let value = known.get(sql);
    if (value === undefined) {
      if (known.size >= MAX_TEXTS) known.clear();
      known.set(sql, (value = derive(sql)));
    }
    return value;
  };
}
