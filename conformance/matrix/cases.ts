/** 表の手順と期待値。型ごとの値は `values.ts` から作る。 */
import { writesOf } from './entries';
import { textOf, typesOf, KEY_TYPES } from './values';
import { call, DIALECTS, FAILS, LANGS, query, rows, tx, WROTE, type Case, type Dialect, type Expect, type Lang, type Step, type Value } from './model';

const text = (d: Dialect, e: string): string => (d === 'mysql' ? `CAST(${e} AS CHAR)` : `CAST(${e} AS TEXT)`);

/** 書いた後に DB に在る文字。`ts` を書いた時は、TypeScript だけ違う。 */
const stored = (text: string, v: Value, ts?: Value): Step => {
  const rowsOf = (x: Value): Value => [{ v: x }];
  if (ts === undefined) return query(text, rowsOf(v));
  return { do: 'query', sql: text, expect: { perLang: { ts: rowsOf(ts), py: rowsOf(v), php: rowsOf(v), go: rowsOf(v), rust: rowsOf(v) } } };
};

/**
 * DB の中で見本の定数と等しいかを照らす文。一覧の列と、言語で読みの期待が違う見本（6 桁で文字にする MySQL の FLOAT）は、
 * 列の文字の形では照らせない。ほかの列は undefined（文字で照らす）。
 */
const equality = (d: Dialect, t: ReturnType<typeof typesOf>[number], s: ReturnType<typeof typesOf>[number]['samples'][number]): { sql: string; want: string } | undefined => {
  if (!t.declared.endsWith('[]') && s.perLang === undefined) return undefined;
  return d === 'postgres'
    ? { sql: `CAST(${t.name} IS NOT DISTINCT FROM (${s.lit}) AS TEXT)`, want: 'true' }
    : { sql: `CAST(${t.name} <=> CAST(${s.lit} AS ${t.ddl}) AS CHAR)`, want: '1' };
};

/**
 * 書き方ごと（create・createMany・updateMany・upsert）に、境の値と NULL を書いて、DB に在る文字が `update` で書いた時と同じかを
 * 照らす。`updateMany` と upsert は、NULL にした行に書く（同じ値の書き直しでは、書けていない事が分からない）。
 */

const waysOfWriting = (d: Dialect, t: ReturnType<typeof typesOf>[number], samples: ReturnType<typeof typesOf>[number]['samples']): Step[] => {
  const column = d === 'postgres' && t.name === 'ch' ? 'RTRIM(CAST(ch AS TEXT))' : text(d, t.name);
  const at = (ids: readonly bigint[], want: Value, ts?: Value, equal?: string): Step => {
    const sql = `SELECT ${equal ?? column} AS v FROM confm_values WHERE id IN (${ids.join(', ')}) ORDER BY id`;
    const rowsOf = (x: Value): Value => ids.map(() => ({ v: x }));
    if (ts === undefined) return query(sql, rowsOf(want) as never);
    return { do: 'query', sql, expect: { perLang: { ts: rowsOf(ts), py: rowsOf(want), php: rowsOf(want), go: rowsOf(want), rust: rowsOf(want) } } };
  };
  const json = t.declared.startsWith('JSON');
  return [...samples, undefined].flatMap((s, j) => {
    const value = s === undefined ? null : s.want;
    const equal = s === undefined ? undefined : equality(d, t, s);
    const [stored, ts] = s === undefined ? [null, undefined] : equal !== undefined ? [equal.want, undefined] : [textOf(s), json ? JSON.stringify(s.want) : undefined];
    const [one, first, second] = [BigInt(100 + j), BigInt(200 + 2 * j), BigInt(201 + 2 * j)];
    const input = (id: bigint) => ({ [t.name]: value, id });
    const nulled = call(`write_${t.name}`, { [t.name]: null, id: 0n }, WROTE);
    return [
      call(`add_${t.name}`, input(one), WROTE), at([one], stored, ts, equal?.sql),
      call(`many_${t.name}`, { ...input(first), other: second }, WROTE), at([first, second], stored, ts, equal?.sql),
      nulled, call(`change_${t.name}`, input(0n), WROTE), at([0n], stored, ts, equal?.sql),
      nulled, call(`put_${t.name}`, input(0n), WROTE), at([0n], stored, ts, equal?.sql),
    ];
  });
};

/** 書き込みと検索が失敗する言語（docs/usage.md の限りの表に在る物）。直したら、ここから消す。 */
const FAILS_FOR: Readonly<Record<string, Lang>> = { 'postgres/bx': 'rust' };
/** `lang` では文字を渡す呼び出しが失敗し、その後の読みには、何も書かれていない。 */
const failingFor = (lang: Lang, steps: readonly Step[]): readonly Step[] => steps.map((s) => {
  if (s.do === 'tx' || !('value' in s.expect)) return s;
  if (s.do === 'call' && Object.values(s.input).some((v) => typeof v === 'string' || (Array.isArray(v) && v.length > 0))) return { ...s, expect: { ...s.expect, failsFor: [lang] } };
  const { value } = s.expect;
  if (!Array.isArray(value) || s.expect === WROTE) return s;
  // The row of id 0 is there, and holds no value; the others were not added.
  const kept = s.do === 'call' || / id (?:= 0|IN \(0\))/.test(s.sql);
  const unwritten = value.some((row) => Object.values(row as object).includes(null)) ? value : kept ? value.map((row) => Object.fromEntries(Object.keys(row as object).map((k) => [k, null]))) : [];
  return { ...s, expect: { perLang: Object.fromEntries(LANGS.map((l) => [l, l === lang ? unwritten : value])) as Record<Lang, Value> } };
});

/** 型ごとの読み・書き・検索・親子のキー。 */
const valueCases =(d: Dialect): Case[] => typesOf(d).flatMap((t): Case[] => {
  const array = t.declared.endsWith('[]');
  // PostgreSQL の INT[] と JSON・JSONB の列は、TypeScript では DBModel の値（数の一覧・解いた値）になる。
  const tsFind = (t.name === 'ia' && d === 'postgres') || (!array && t.declared.startsWith('JSON'));
  const cell = (v: Value): Expect => (tsFind ? { value: [{ [t.name]: v }], tsFind: t.name } : rows({ [t.name]: v }));
  const reading = (s: (typeof t.samples)[number], k: number): Step =>
    call(`read_${t.name}`, { k: BigInt(k) }, s.fails === true ? FAILS : s.perLang === undefined ? cell(s.want) : { perLang: Object.fromEntries(Object.entries(s.perLang).map(([l, v]) => [l, [{ [t.name]: v }]])) as never });
  const name = `${t.ddl}`;
  const same = t.samples.filter((s) => s.perLang === undefined);
  const written = t.samples.filter((s) => s.fails !== true);
  const read: Case = { id: `${name} を読む`, verifies: '@verifies FR-027', on: [d], steps: () => [...t.samples.map((s, i) => reading(s, i + 1)), call(`read_${t.name}`, { k: 0n }, cell(null))] };
  if (t.readOnly === true) return [read];
  const fails = FAILS_FOR[`${d}/${t.name}`];
  return [
    read,
    ...([
    { id: `${name} に書く`, verifies: '@verifies FR-027', on: [d], steps: () => [
      ...written.flatMap((s) => {
        // JSON の列に文字を渡すと、TypeScript は JSON の文字列、4 言語は文書の文字として入る（公開版と同じ）。
        const json = t.declared.startsWith('JSON');
        const equal = equality(d, t, s);
        const check = equal === undefined
          ? stored(`SELECT ${d === 'postgres' && t.name === 'ch' ? 'RTRIM(CAST(ch AS TEXT))' : text(d, t.name)} AS v FROM confm_values WHERE id = 0`, textOf(s), json ? JSON.stringify(s.want) : undefined)
          : query(`SELECT ${equal.sql} AS v FROM confm_values WHERE id = 0`, [{ v: equal.want }]);
        return [call(`write_${t.name}`, { [t.name]: s.want, id: 0n }, WROTE), check, reading(s, 0)];
      }),
      call(`write_${t.name}`, { [t.name]: null, id: 0n }, WROTE), query(`SELECT ${text(d, t.name)} AS v FROM confm_values WHERE id = 0`, [{ v: null }]),
      ...waysOfWriting(d, t, written),
    ] } as Case,
    // 配列の要素を条件にした読み（`bigintArray()` の BIGINT[]）。見本の行の番号は、表の見本の順。
    ...(t.declared !== 'BIGINT[]' ? [] : [{ id: `${name} で探す`, verifies: '@verifies FR-027', on: [d], steps: () => [
      call(`has_${t.name}`, { v: 9007199254740993n }, rows({ k: 1n })), call(`has_${t.name}`, { v: 9223372036854775807n }, rows({ k: 2n })),
      call(`has_${t.name}`, { v: 1n }, rows({ k: 1n }, { k: 3n }, { k: 5n })), call(`has_${t.name}`, { v: 9007199254740992n }, rows()),
    ] } as Case]),
    ...(['JSON', 'JSON[]'].includes(t.ddl) || array || (d === 'mysql' && t.ddl === 'FLOAT') ? [] : [{ id: `${name} で探す`, verifies: '@verifies FR-027', on: [d], steps: () => [
      call(`find_${t.name}`, { [t.name]: same[0].want }, rows({ k: 1n })), call(`among_${t.name}`, { list: same.slice(0, 2).map((s) => s.want) }, rows(...same.slice(0, 2).map((_, i) => ({ k: BigInt(i + 1) })))), call(`among_${t.name}`, { list: [] }, rows()),
    ] } as Case]),
    ] as Case[]).map((c): Case => (fails === undefined ? c : { ...c, steps: (on) => failingFor(fails, c.steps(on)) })),
  ];
});
const keyCases = (d: Dialect): Case[] => KEY_TYPES[d].map((name): Case => {
  const t = typesOf(d).find((x) => x.name === name)!;
  return { id: `${t.ddl} の列でつなぐ親子`, verifies: '@verifies FR-030', on: [d], steps: () => [call(`tree_${name}`, {}, rows(...t.samples.slice(0, 2).map((s, i) => ({ id: BigInt(i + 1), [name]: s.want, children: [{ id: BigInt(i + 1), [name]: s.want }] }))))] };
});

/** 書き込みを、1 つずつトランザクションに入れる。 */
const inTransactions = (steps: readonly Step[], writes: ReadonlySet<string>): readonly Step[] => steps.map((s) => (s.do === 'call' && writes.has(s.entry) ? tx([s]) : s));
const WRITES_OF = Object.fromEntries(DIALECTS.map((d) => [d, writesOf(d)])) as Record<Dialect, ReturnType<typeof writesOf>>;

/** `passthrough()` の列の読み: バイト列は 4 言語が base64、TypeScript は driver の値。大きい整数は DBModel と同じ。 */
const BUFFER = { type: 'Buffer' };
const PASSTHROUGH: readonly Case[] = [
  { id: 'passthrough の列のバイト列と大きい整数を読む', steps: (d) => [
    ...([[1n, 'AP9hYg==', '5', 5n, 5], [2n, 'aGk=', '9007199254740993', 9007199254740993n, '9007199254740993'], [3n, null, null, null, null]] as const).map(([id, text, num, ts, tsSqlite]) =>
      call('bytesById', { id }, { perLang: {
        ts: [{ id, v: text === null ? null : BUFFER, n: d === 'sqlite' ? tsSqlite : ts }],
        py: [{ id, v: text, n: num }], php: [{ id, v: text, n: num }], go: [{ id, v: text, n: num }], rust: [{ id, v: text, n: num }],
      } })),
  ] },
];

/** 全部の手順。 */
export const CASES: readonly Case[] = ([...PASSTHROUGH, ...DIALECTS.flatMap((d) => [...valueCases(d), ...keyCases(d)])] as readonly Case[])
  .map((c) => ({ ...c, steps: (d) => inTransactions(c.steps(d), WRITES_OF[d]) }));
