/** Adds `items` to `list`. `push(...items)` gives each as an argument, of which a call has no place for some 100,000. */
// @implements SQL-2
export function append<T>(list: T[], items: readonly T[]): void {
  for (const item of items) list.push(item);
}
