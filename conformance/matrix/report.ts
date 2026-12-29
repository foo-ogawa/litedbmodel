/**
 * 5 言語の実行役が書き出した結果を、宣言の期待値と照らす。
 *
 *   node report.mjs <出力のフォルダ>
 *
 * 失敗か未実行が 1 つでもあれば、終了コードは 1。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CASES } from './cases';
import { DIALECTS, FAILS, LANGS, type Dialect, type Expect, type Lang, type Step, type Value } from './model';

const out = process.argv[2];

interface Outcome {
  readonly v?: unknown;
  readonly e?: unknown;
  readonly steps?: readonly Outcome[];
  readonly find?: { readonly v?: unknown; readonly e?: unknown };
}

function same(want: Value, got: unknown): boolean {
  if (typeof want === 'bigint') return (got as { i?: string } | null)?.i === String(want);
  if (typeof want === 'number') {
    const f = (got as { f?: string } | null)?.f;
    return f !== undefined && Object.is(Number(f), want);
  }
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((w, i) => same(w, got[i]));
  // driver の値（`Buffer` など）は、型の名前だけで書き出される。
  if (want !== null && typeof want === 'object' && 'type' in want) return (got as { type?: string } | null)?.type === (want as { type: string }).type;
  if (want !== null && typeof want === 'object') {
    const fields = (got as { o?: Record<string, unknown> } | null)?.o;
    if (fields === undefined) return false;
    return Object.keys(fields).length === Object.keys(want).length && Object.entries(want).every(([k, w]) => k in fields && same(w as Value, fields[k]));
  }
  return got === want;
}
const show = (v: unknown): string => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? { i: String(x) } : typeof x === 'number' ? { f: String(x) } : x)) ?? '無し';

/** 1 つの結果を期待と照らす。合えば `undefined`、違えばその説明。 */
function check(expect: Expect, got: Outcome | undefined, lang: Lang): string | undefined {
  if (got === undefined) return '結果が無い';
  if ('fails' in expect || expect.failsFor?.includes(lang) === true) return got.e === undefined ? `失敗するはずが、${show(got.v)} が返った` : undefined;
  if (lang === 'ts' && 'value' in expect && expect.tsFind !== undefined) {
    const found = got.find;
    return got.e === undefined && found !== undefined && found.e === undefined && JSON.stringify(got.v) === JSON.stringify(found.v) ? undefined : `find() の値 ${show(found?.e ?? found?.v)}、実際 ${show(got.e ?? got.v)}`;
  }
  const want = 'perLang' in expect ? expect.perLang[lang] : expect.value;
  if (got.e !== undefined) return `失敗した。${show(got.e)}`;
  return same(want, got.v) ? undefined : `期待 ${show(want)}、実際 ${show(got.v)}`;
}

function compare(steps: readonly Step[], got: readonly Outcome[], lang: Lang, path = ''): string[] {
  if (got.length !== steps.length) return [`手順 ${path}* の数が違う（${steps.length} と ${got.length}）`];
  return steps.flatMap((s, i): string[] => {
    const at = (what: string, problem: string | undefined): string[] => (problem === undefined ? [] : [`手順 ${path}${i + 1} ${what}: ${problem}`]);
    const g = got[i];
    if (s.do === 'tx') return [...compare(s.steps, g.steps ?? [], lang, `${path}${i + 1}.`), ...at('トランザクション', check(s.steps.some((x) => x.do === 'call' && x.expect.failsFor?.includes(lang) === true) ? FAILS : { value: null }, g, lang))];
    return at(s.do === 'query' ? s.sql : s.entry, check(s.expect, g, lang));
  });
}

const verdicts: { case: number; id: string; dialect: Dialect; lang: Lang; verdict: 'pass' | 'fail' | 'missing' }[] = [];
for (const lang of LANGS) {
  const results = new Map<string, readonly Outcome[]>();
  const file = join(out, `${lang}.jsonl`);
  for (const line of existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []) {
    if (!line.startsWith('{')) continue;
    const r = JSON.parse(line) as { dialect: Dialect; case: number; got: readonly Outcome[] };
    results.set(`${r.dialect}/${r.case}`, r.got);
  }
  CASES.forEach((c, n) => {
    for (const d of c.on ?? DIALECTS) {
      const got = results.get(`${d}/${n}`);
      const problems = got === undefined ? ['実行されていない'] : compare(c.steps(d), got, lang);
      const verdict = got === undefined ? 'missing' : problems.length === 0 ? 'pass' : 'fail';
      verdicts.push({ case: n, id: c.id, dialect: d, lang, verdict });
      for (const p of problems) console.error(`  XX ${lang} × ${d}「${c.id}」${p.length > 600 ? `${p.slice(0, 600)}…` : p}`);
    }
  });
}

writeFileSync(join(out, 'verdicts.json'), JSON.stringify(verdicts));
// 要件ごとの結果（speckeeper の check の results）。testcase の名前は、要件の ID の `-` を `_` にした形で始める。
const testcases = verdicts.flatMap((v) => (CASES[v.case].verifies?.match(/[A-Z]+-\d+/g) ?? []).map((requirement) => {
  const name = `${requirement.replace('-', '_')} ${v.id} [${v.lang}/${v.dialect}]`.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return v.verdict === 'pass' ? `<testcase name="${name}"/>` : `<testcase name="${name}"><failure/></testcase>`;
}));
writeFileSync(join(out, 'junit.xml'), `<testsuite name="matrix">\n${testcases.join('\n')}\n</testsuite>\n`);
const count = (v: string): number => verdicts.filter((x) => x.verdict === v).length;
console.log(`matrix: 成功 ${count('pass')}・失敗 ${count('fail')}・未実行 ${count('missing')}（手順 ${CASES.length} 件）`);
process.exit(count('fail') + count('missing') > 0 ? 1 : 0);
