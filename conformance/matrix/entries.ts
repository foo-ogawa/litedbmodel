/**
 * 表の入口。1 つの入口は、モデルの API を書いた `@behavior` のメソッド 1 つ。
 * 生成器（`gen.ts`）はこの表から DB ごとの宣言のソースを書き、5 言語の実行役は引数の順をここから引く。
 */
import { KEY_TYPES, typesOf } from './values';
import type { Dialect } from './model';

export interface Entry {
  readonly name: string;
  /** 引数の名前と TypeScript の型。 */
  readonly params: readonly (readonly [string, string])[];
  readonly body: string;
  /** トランザクションに入れて呼ぶ。 */
  readonly write?: true;
}

const read = (name: string, params: Entry['params'], body: string): Entry => ({ name, params, body });
const write = (name: string, params: Entry['params'], body: string): Entry => ({ name, params, body, write: true });

const id: Entry['params'][number] = ['id', 'bigint'];
/** 型ごとの読み・書き・検索・親子のキー。 */
function typed(d: Dialect): Entry[] {
  return [
    ...typesOf(d).flatMap((t): Entry[] => {
      const reading = read(`read_${t.name}`, [['k', 'bigint']], `return await MxValue.find([[MxValue.k, k]], { select: '${t.name}' });`);
      // 一覧の列は、探す入口を宣言しない。`bigintArray()` の BIGINT[] だけは、要素を条件にした読みを持つ。
      const list = t.declared.endsWith('[]');
      const searches = t.declared === 'BIGINT[]'
        ? [read(`has_${t.name}`, [['v', 'bigint']], `return await MxValue.find([['? = ANY(${t.name})', v]], { select: 'k', order: MxValue.k.asc() });`)]
        : list ? [] : [
          read(`find_${t.name}`, [[t.name, t.ts]], `return await MxValue.find([[MxValue.${t.name}, ${t.name}]], { select: 'k', order: MxValue.k.asc() });`),
          read(`among_${t.name}`, [['list', `${t.ts}[]`]], `return await MxValue.find([[MxValue.${t.name}, list]], { select: 'k', order: MxValue.k.asc() });`),
        ];
      return [
        reading,
        write(`write_${t.name}`, [[t.name, `${t.ts} | null`], id], `await MxValue.update([[MxValue.id, id]], [[MxValue.${t.name}, ${t.name}]]);`),
        // 書き方ごとの入口。足す行の `k` は `id` と同じ値にする（`read_` の行の選び方に入らない）。
        write(`add_${t.name}`, [[t.name, `${t.ts} | null`], id], `await MxValue.create([[MxValue.id, id], [MxValue.k, id], [MxValue.${t.name}, ${t.name}]]);`),
        write(`many_${t.name}`, [[t.name, `${t.ts} | null`], id, ['other', 'bigint']], `await MxValue.createMany([[[MxValue.id, id], [MxValue.k, id], [MxValue.${t.name}, ${t.name}]], [[MxValue.id, other], [MxValue.k, other], [MxValue.${t.name}, ${t.name}]]]);`),
        write(`change_${t.name}`, [[t.name, `${t.ts} | null`], id], `await MxValue.updateMany([[[MxValue.id, id], [MxValue.${t.name}, ${t.name}]]], { keyColumns: MxValue.id });`),
        write(`put_${t.name}`, [[t.name, `${t.ts} | null`], id], `await MxValue.create([[MxValue.id, id], [MxValue.k, id], [MxValue.${t.name}, ${t.name}]], { onConflict: MxValue.id, onConflictUpdate: [MxValue.${t.name}] });`),
        ...searches,
      ];
    }),
    ...KEY_TYPES[d].map((name) => read(`tree_${name}`, [], `const parents = await MxKeyParent_${name}.find([], { order: MxKeyParent_${name}.id.asc() });
    for (const parent of parents) await parent.children;
    return parents;`)),
  ];
}

export function entriesOf(d: Dialect): readonly Entry[] {
  return [read('bytesById', [id], 'return await MxBytes.find([[MxBytes.id, id]]);'), ...typed(d)];
}

/** 書き込みの入口の名前。 */
export function writesOf(d: Dialect): ReadonlySet<string> {
  return new Set(entriesOf(d).filter((e) => e.write === true).map((e) => e.name));
}
