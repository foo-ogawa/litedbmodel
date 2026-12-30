/** What the declaration of a model says of its statements, by name: the generated code has it as it was when it was generated. */

import { getRelationMeta } from '../decorators';

/** What a declaration of a model says: an option of `@model`, or of a relation, or the query of the class. */
// @implements GEN-19-1
export type Said = { readonly option: 'order' | 'filter' | 'group' | 'query' } | { readonly relation: string; readonly option: 'order' | 'where' };

/** `User.filter`, `User.posts.where`. */
// @implements GEN-8
export function saidBy(model: string, said: Said): string {
  return 'relation' in said ? `${model}.${said.relation}.${said.option}` : `${model}.${said.option}`;
}

/** The place in a statement of what `model` says when it runs: no database takes it for SQL. */
// @implements GEN-19-1, GEN-8
export function askedNow(model: string, said: Said): string {
  return `{${saidBy(model, said)}} = ()`;
}

/** The places of {@link askedNow}: the model, and the relation, none for the filter. */
// @implements GEN-19-1, GEN-8
export const ASKED_NOW = /\{([^{}.]+)(?:\.([^{}.]+))?\.(?:filter|where)\} = \(\)/g;

/** The property of the class each option of `@model` is, which a class may also give itself. */
// @implements MODEL-2, MODEL-3, QM-1
export const STATICS = { order: 'DEFAULT_ORDER', filter: 'FIND_FILTER', group: 'DEFAULT_GROUP', query: 'QUERY' } as const;

/** Everything `model` may say: what it does not say now is there too, since it may at another time. */
// @implements GEN-19-1
export function allSaid(model: object): Said[] {
  return [
    ...(Object.keys(STATICS) as (keyof typeof STATICS)[]).map((option) => ({ option })),
    ...getRelationMeta(model).flatMap((r) => (['order', 'where'] as const).map((option) => ({ relation: r.propertyKey, option }))),
  ];
}

/** Does `model` say it now? Its function is not run: what it reads may not be there. */
// @implements GEN-19-1
export function says(model: object, said: Said): boolean {
  if ('relation' in said) return getRelationMeta(model).find((r) => r.propertyKey === said.relation)?.options?.[said.option] !== undefined;
  for (let on: object | null = model; on !== null; on = Object.getPrototypeOf(on) as object | null) {
    const own = Object.getOwnPropertyDescriptor(on, STATICS[said.option]);
    if (own !== undefined) return own.get !== undefined || (own.value !== null && own.value !== undefined);
  }
  return false;
}
