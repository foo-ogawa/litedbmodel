/**
 * 5 言語の実行役が書き出した結果を、宣言の期待値と照らし、6 項目の表を作る。
 *
 *   node report.mjs <出力のフォルダ> [--write <表のファイル>] [--require-complete] [--livedb <livedb-run の各言語の要約を 1 行ずつ書いたファイル>]
 *
 * 失敗か未実行が 1 つでもあれば、終了コードは 1。`--require-complete` を付けると、試験の無い欄があっても 1（公開の前の確認）。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CASES } from './cases';
import { detailsOf } from './coverage';
import { DIALECTS, exceptOf, ITEMS, LANGS, type Dialect, type Expect, type Failure, type Item, type Lang, type Step, type Value } from './model';

const out = process.argv[2];
const option = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};

interface Outcome {
  readonly v?: unknown;
  readonly e?: { readonly [field in keyof Failure | 'name']?: string };
  readonly steps?: readonly Got[];
}
type Got = Outcome | readonly Outcome[];

function same(want: Value, got: unknown): boolean {
  if (typeof want === 'bigint') return (got as { i?: string } | null)?.i === String(want);
  if (typeof want === 'number') {
    const f = (got as { f?: string } | null)?.f;
    // -0 と 0 は同じ値。
    return f !== undefined && (Number(f) === want || (Number.isNaN(want) && Number.isNaN(Number(f))));
  }
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((w, i) => same(w, got[i]));
  if (want !== null && typeof want === 'object') {
    const fields = (got as { o?: Record<string, unknown> } | null)?.o;
    if (fields === undefined) return false;
    // 書き込みの要約の `lastInsertRowid` は DB ごとの値なので、照らさない。
    const names = Object.keys(fields).filter((k) => !(k === 'lastInsertRowid' && 'changes' in want));
    return names.length === Object.keys(want).length && Object.entries(want).every(([k, w]) => k in fields && same(w as Value, fields[k]));
  }
  return got === want;
}
const show = (v: unknown): string => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? { i: String(x) } : typeof x === 'number' ? { f: String(x) } : x)) ?? '無し';
/** 行の一覧の、違う欄だけ。形が違う時は、その全体。 */
function differences(want: Value, got: unknown, at = ''): string[] {
  if (same(want, got)) return [];
  if (Array.isArray(want) && Array.isArray(got) && want.length === got.length) return want.flatMap((w, i) => differences(w, got[i], `${at}[${i}]`));
  const fields = (got as { o?: Record<string, unknown> } | null | undefined)?.o;
  if (want !== null && typeof want === 'object' && !Array.isArray(want) && fields !== undefined && Object.keys(want).every((k) => k in fields)) {
    return Object.entries(want).flatMap(([k, w]) => differences(w as Value, fields[k], `${at}.${k}`));
  }
  return [`${at === '' ? '' : `${at} `}期待 ${show(want)}、実際 ${show(got)}`];
}

/** 1 つの結果を期待と照らす。合えば `undefined`、違えばその説明。 */
function check(expect: Expect, got: Outcome | undefined, lang: Lang): string | undefined {
  if (got === undefined) return '結果が無い';
  if ('fails' in expect) {
    const e = got.e;
    if (e === undefined) return `失敗するはずが、${show(got.v)} が返った`;
    const bad = (Object.keys(expect.fails) as (keyof Failure)[]).filter((k) => (k === 'message' ? !(e.message ?? '').includes(expect.fails.message!) : e[k] !== expect.fails[k]));
    return bad.length === 0 ? undefined : `失敗の ${bad.join('・')} が違う。期待 ${show(expect.fails)}、実際 ${show(e)}`;
  }
  if ('anyOrder' in expect) {
    const left = [...((got.v as unknown[] | undefined) ?? [])];
    const missing = expect.anyOrder.filter((w) => {
      const i = left.findIndex((g) => same(w, g));
      if (i >= 0) left.splice(i, 1);
      return i < 0;
    });
    return got.e === undefined && missing.length === 0 && left.length === 0 ? undefined : `期待（順は問わない） ${show(expect.anyOrder)}、実際 ${show(got.e ?? got.v)}`;
  }
  const want = 'perLang' in expect ? expect.perLang[lang] : expect.value;
  if (got.e !== undefined) return `失敗した。${show(got.e)}`;
  return same(want, got.v) ? undefined : differences(want, got.v).join('／') || `欄が違う。実際 ${show(got.v)}`;
}

function compare(steps: readonly Step[], got: readonly Got[], lang: Lang, path = ''): string[] {
  if (got.length !== steps.length) return [`手順 ${path}* の数が違う（${steps.length} と ${got.length}）`];
  return steps.flatMap((s, i): string[] => {
    const at = (what: string, problem: string | undefined): string[] => (problem === undefined ? [] : [`手順 ${path}${i + 1} ${what}: ${problem}`]);
    if (s.do === 'together') return s.calls.flatMap((c, j) => at(c.entry, check(c.expect, (got[i] as readonly Outcome[])[j], lang)));
    const g = got[i] as Outcome;
    if (s.do === 'tx') return [...compare(s.refused === true ? [] : s.steps, g.steps ?? [], lang, `${path}${i + 1}.`), ...at('トランザクション', check(s.expect ?? { value: null }, g, lang))];
    if (s.do === 'ownTx') return [...compare(s.steps, g.steps ?? [], lang, `${path}${i + 1}.`), ...at('利用者のトランザクション', check({ value: null }, g, lang))];
    if (s.do === 'watch') {
      const seen = JSON.stringify((g as { sees?: string[] }).sees ?? []);
      return [...compare(s.steps, g.steps ?? [], lang, `${path}${i + 1}.`), ...at('middleware', seen === JSON.stringify(s.sees) ? undefined : `期待 ${s.sees.join(' ')}、実際 ${seen}`)];
    }
    if (s.do === 'sql') return at(s.sql, check(s.expect ?? { value: null }, g, lang));
    return at(s.do === 'query' ? s.sql : s.entry, check(s.expect, g, lang));
  });
}

interface Cell {
  pass: number;
  fail: number;
  missing: number;
  /** 成功した細目と、1 つでも成功しなかった細目。 */
  readonly passed: Set<string>;
  readonly broken: Set<string>;
  /** 失敗すると分かっていて、そのとおり失敗した手順と、その理由。 */
  readonly known: Map<string, string>;
}
const cells = new Map<string, Cell>();
function cellOf(lang: Lang, d: Dialect, item: Item): Cell {
  const key = `${lang}/${d}/${item}`;
  const cell = cells.get(key) ?? { pass: 0, fail: 0, missing: 0, passed: new Set<string>(), broken: new Set<string>(), known: new Map<string, string>() };
  cells.set(key, cell);
  return cell;
}

const versions = new Map<string, { driver: string; db: string; runtime: string }>();
const verdicts: { case: number; id: string; dialect: Dialect; lang: Lang; verdict: 'pass' | 'fail' | 'missing' | 'known' }[] = [];
for (const lang of LANGS) {
  const results = new Map<string, readonly Got[]>();
  const file = join(out, `${lang}.jsonl`);
  for (const line of existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []) {
    if (!line.startsWith('{')) continue;
    const r = JSON.parse(line) as { dialect: Dialect; case?: number; got: readonly Got[]; driver: string; db: string; runtime: string };
    if (r.case === undefined) versions.set(`${lang}/${r.dialect}`, r);
    else results.set(`${r.dialect}/${r.case}`, r.got);
  }
  CASES.forEach((c, n) => {
    for (const d of c.on ?? DIALECTS) {
      if (exceptOf(c.except, lang, d) !== undefined) continue;
      const got = results.get(`${d}/${n}`);
      const reason = exceptOf(c.known, lang, d);
      const found = got === undefined ? ['実行されていない'] : compare(c.steps(d), got, lang);
      const asKnown = reason !== undefined && got !== undefined && found.length > 0;
      const problems = asKnown ? [] : reason !== undefined && got !== undefined ? ['成功した。既知の失敗の印（known）を外す'] : found;
      const verdict = got === undefined ? 'missing' : asKnown ? 'known' : problems.length === 0 ? 'pass' : 'fail';
      const cell = cellOf(lang, d, c.item);
      if (verdict === 'known') cell.known.set(c.id, reason!);
      else cell[verdict]++;
      if (verdict !== 'known') (verdict === 'pass' ? cell.passed : cell.broken).add(c.detail);
      verdicts.push({ case: n, id: c.id, dialect: d, lang, verdict });
      for (const p of problems) console.error(`  XX ${lang} × ${d}「${c.id}」${p.length > 600 ? `${p.slice(0, 600)}…` : p}`);
    }
  });
}

// 今ある vectors の結果は、項目 1 に足す。
const livedb = option('--livedb');
for (const line of livedb === undefined ? [] : readFileSync(livedb, 'utf8').split('\n')) {
  if (!line.startsWith('{')) continue;
  const s = JSON.parse(line) as { lang: string; suites: Record<string, { pass: number; fail: number }> };
  for (const [suite, d] of [['livedb-pg', 'postgres'], ['livedb-mysql', 'mysql']] as const) {
    const cell = cellOf(s.lang.replace(/-livedb$/, '') as Lang, d, 1);
    cell.pass += s.suites[suite].pass;
    cell.fail += s.suites[suite].fail;
  }
}

let complete = true;
const table = [
  '# driver × 項目の表', '', '実際の DB で流した結果から作った。○ は、その項目の細目の試験が全部成功した事、数は成功した件数。小数の -0 と 0 は、同じ値として比べる。', '',
  `| 言語・driver | DB | ${ITEMS.map((n, i) => `${i + 1} ${n}`).join(' | ')} |`, `|---|---|${ITEMS.map(() => '---').join('|')}|`,
];
for (const lang of LANGS) {
  for (const d of DIALECTS) {
    const v = versions.get(`${lang}/${d}`);
    const row = ITEMS.map((_, i) => {
      const item = (i + 1) as Item;
      const cell = cellOf(lang, d, item);
      const [inside, outside] = [true, false].map((want) => detailsOf(item, d).filter((x) => ((x.on ?? DIALECTS).includes(d) && exceptOf(x.except, lang, d) === undefined) === want));
      const absent = inside.map((x) => x.name).filter((x) => !cell.passed.has(x) && !cell.broken.has(x));
      const notes = [
        ...(cell.fail > 0 ? [`失敗 ${cell.fail} 件: ${[...cell.broken].join('、')}`] : []), ...(cell.missing > 0 ? [`未実行 ${cell.missing} 件`] : []), ...(absent.length > 0 ? [`未実施: ${absent.join('、')}`] : []),
      ];
      if (notes.length > 0) complete = false;
      const reasons = outside.map((x) => `${x.name}（${(x.on ?? DIALECTS).includes(d) ? exceptOf(x.except, lang, d) : x.why}）`);
      const remarks = inside.flatMap((x) => (x.note?.[lang] === undefined ? [] : [`${x.name}は、${x.note[lang]}`]));
      const mark = inside.length === 0 ? '対象外' : `${notes.length === 0 ? '○' : '×'} ${cell.pass}`;
      const known = [...cell.known].map(([id, why]) => `${id}（${why}）`);
      return `${mark}${notes.length === 0 ? '' : `。${notes.join('。')}`}${reasons.length === 0 ? '' : `。対象外: ${reasons.join('、')}`}${remarks.length === 0 ? '' : `。注: ${remarks.join('、')}`}${known.length === 0 ? '' : `。既知の失敗: ${known.join('、')}`}`;
    });
    const db = v === undefined ? '' : v.db.replace(/^PostgreSQL (\S+).*/, '$1');
    table.push(`| ${lang} ${v === undefined ? '（未実行）' : `${v.driver}（${v.runtime}）`} | ${d} ${db} | ${row.join(' | ')} |`);
  }
}
const file = option('--write');
if (file !== undefined) writeFileSync(file, `${table.join('\n')}\n`);
writeFileSync(join(out, 'verdicts.json'), JSON.stringify(verdicts));
// 要件ごとの結果（speckeeper の check の results）。testcase の名前は、要件の ID の `-` を `_` にした形で始める。
const testcases = verdicts.filter((v) => v.verdict !== 'known').flatMap((v) => (CASES[v.case].verifies?.match(/[A-Z]+-\d+/g) ?? []).map((requirement) => {
  const name = `${requirement.replace('-', '_')} ${v.id} [${v.lang}/${v.dialect}]`.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return v.verdict === 'pass' ? `<testcase name="${name}"/>` : `<testcase name="${name}"><failure/></testcase>`;
}));
writeFileSync(join(out, 'junit.xml'), `<testsuite name="matrix">\n${testcases.join('\n')}\n</testsuite>\n`);
const count = (v: string): number => verdicts.filter((x) => x.verdict === v).length;
console.log(`matrix: 成功 ${count('pass')}・失敗 ${count('fail')}・未実行 ${count('missing')}・既知の失敗 ${count('known')}（手順 ${CASES.length} 件）。表は${complete ? '全部 ○' : '埋まっていない'}`);
process.exit(count('fail') + count('missing') > 0 || (!complete && process.argv.includes('--require-complete')) ? 1 : 0);
