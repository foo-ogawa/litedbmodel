import type { QueryResult } from 'embedoc';
import { defineEmbed, renderApiIndex } from 'embedoc';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORM_SERIES } from '../benchmark/orm-series.js';
import { libsTable } from '../benchmark/crosslang/libs/tables.js';
import { median } from '../benchmark/stats.mjs';

// NOTE: `embeds/package.json` (`"type": "module"`) is load-bearing for the bench-docs drift gate.
// embedoc loads embeds via tsx `tsImport`. Without the ESM marker tsx takes the ESM->CJS bridge, which
// cannot reach `../benchmark/orm-series` — the series SSoT this file and the chart renderer both read.
// There the `.js` specifier fails to resolve at all ("Cannot find module '../benchmark/orm-series.js'",
// require stack embeds/index.ts), and dropping the extension resolves the `.ts` file but hands it to node
// untranspiled ("Unexpected identifier 'as'" on `as const`); embedoc's own exports (import-only) do not
// resolve there either ("No exports main defined"). On the ESM path tsx transpiles the whole graph and
// both imports load.

/**
 * The benchmark CSV, grouped by operation → (series → median ms). A datasource record is untyped, so
 * every cell this reads is checked: a missing or unparseable Operation / ORM / Median is a broken CSV
 * and stops the build. The published numbers are machine-derived, so an unreadable cell must never be
 * allowed to become a plausible-looking zero.
 */
// @implements BENCH-1, DOCS-1
function groupByOperation(records: QueryResult): Map<string, Map<string, number>> {
  const byOperation = new Map<string, Map<string, number>>();
  records.forEach((record, index) => {
    const operation = record['Operation'];
    const orm = record['ORM'];
    const medianCell = record['Median'];
    const median = typeof medianCell === 'string' && medianCell.trim() !== '' ? Number(medianCell) : NaN;
    if (typeof operation !== 'string' || typeof orm !== 'string' || !Number.isFinite(median)) {
      throw new Error(`benchmark_results row ${index + 1} is not a benchmark row: ${JSON.stringify(record)}`);
    }
    if (!byOperation.has(operation)) byOperation.set(operation, new Map());
    byOperation.get(operation)!.set(orm, median);
  });
  return byOperation;
}

/** The fastest median in an operation (ties resolved by the caller within 0.01ms). */
// @implements BENCH-1, DOCS-1
function fastestValue(orms: Map<string, number>): number {
  return Math.min(...orms.values());
}

// @implements BENCH-1, DOCS-1
const benchmarkTable = defineEmbed({
  dependsOn: ['benchmark_results'],

  async render(ctx) {
    const byOperation = groupByOperation(await ctx.datasources['benchmark_results']!.query(''));

    const tableRows: string[][] = [];
    for (const [op, orms] of byOperation) {
      const min = fastestValue(orms);
      const row: string[] = [op];
      for (const orm of ORM_SERIES) {
        const val = orms.get(orm);
        if (val === undefined) {
          row.push('N/A');
        } else {
          const formatted = `${val.toFixed(2)}ms`;
          // Mark the fastest cell (ties within 0.01ms share the trophy).
          row.push(Math.abs(val - min) < 0.01 ? `**${formatted}** 🏆` : formatted);
        }
      }
      tableRows.push(row);
    }

    const markdown = ctx.markdown.table(['Operation', ...ORM_SERIES], tableRows);
    return { content: markdown };
  },
});

// ── code_snippet: embed a live region of a source file into the docs ──────────
//
// Code shown in the docs is never hand-copied: it drifts the moment the source changes.
// This embed reads the actual source and splices the region verbatim, so the docs check
// regenerates it and fails on any divergence. It THROWS when the file or the requested
// region is gone.
//
// Params (marker attributes):
//   file        repo-relative source path (required)
//   region      emit the lines between `#region <name>` and the next `#endregion` (`//` or `#` comments)
//   grep        emit every line matching this regex (e.g. `@leaf static`)
//   block_start emit from the first line matching this regex …
//   block_end   … through the first subsequent line matching this regex (inclusive)
//   lang        fence language (default: ts)
// @implements DOCS-1
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Strip the common leading indentation from a set of lines (readability; drift-neutral). */
// @implements DOCS-1
function dedent(lines: string[]): string[] {
  const indents = lines.filter((l) => l.trim().length > 0).map((l) => l.match(/^\s*/)![0].length);
  const min = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min));
}

// @implements DOCS-1
const codeSnippet = defineEmbed({
  async render(ctx) {
    const params = ctx.params as Record<string, string | undefined>;
    const file = params['file'];
    if (!file) throw new Error('code_snippet: `file` param is required');
    if (!TEST_FILE.test(file)) throw new Error(`code_snippet: ${file} is not a test file`);
    const lang = params['lang'] ?? 'ts';
    const abs = join(REPO_ROOT, file);
    const allLines = readFileSync(abs, 'utf8').split('\n'); // throws if the file is gone (loud)

    let selected: string[];
    if (params['region']) {
      const start = allLines.findIndex((l) => REGION_START.exec(l)?.[1] === params['region']);
      const end = allLines.findIndex((l, i) => i > start && REGION_END.test(l));
      if (start < 0 || end < 0) throw new Error(`code_snippet: no region ${params['region']} in ${file}`);
      selected = allLines.slice(start + 1, end);
      while (selected.length > 0 && selected.at(-1)!.trim() === '') selected.pop();
    } else if (params['grep']) {
      const re = new RegExp(params['grep']);
      selected = allLines.filter((l) => re.test(l));
      if (selected.length === 0) throw new Error(`code_snippet: /${params['grep']}/ matched no line in ${file}`);
    } else if (params['block_start']) {
      const startRe = new RegExp(params['block_start']);
      const endRe = new RegExp(params['block_end'] ?? params['block_start']);
      const start = allLines.findIndex((l) => startRe.test(l));
      if (start < 0) throw new Error(`code_snippet: block_start /${params['block_start']}/ not found in ${file}`);
      const end = allLines.findIndex((l, i) => i >= start && endRe.test(l));
      if (end < 0) throw new Error(`code_snippet: block_end /${params['block_end']}/ not found after block_start in ${file}`);
      selected = allLines.slice(start, end + 1);
    } else {
      throw new Error('code_snippet: one of `region` / `grep` / `block_start` is required');
    }

    return { content: fence(lang, selected) };
  },
});

// The docs show code only from the tests that run.
// @implements DOCS-1
const TEST_FILE = /^(test\/.*\.test\.ts|go\/.*_test\.go|python\/tests\/(.*\/)?test_[^/]*\.py|php\/tests\/.*Test\.php|rust\/.*\/tests\/.*\.rs)$/;
// @implements DOCS-1
const REGION_START = /^\s*(?:\/\/|#) #region (\S+)\s*$/;
// @implements DOCS-1
const REGION_END = /^\s*(?:\/\/|#) #endregion\b/;

/** A code block of source lines; region markers delimit snippets and are not part of them. */
// @implements DOCS-1
function fence(lang: string, lines: string[]): string {
  const shown = lines.filter((l) => !/^\s*(?:\/\/|#) #(region|endregion)\b/.test(l));
  return ['```' + lang, ...dedent(shown), '```'].join('\n');
}

/** The test files (`test/…`) whose path under test/ matches, sorted. */
// @implements DOCS-1
function testFiles(match: RegExp): string[] {
  return readdirSync(join(REPO_ROOT, 'test'), { recursive: true, encoding: 'utf8' })
    .filter((f) => match.test(f))
    .map((f) => `test/${f}`)
    .sort();
}

// ── api_examples: the examples of one API page, from the example tests ────────
//
// Every `// #region <symbol> [<symbol>…]` of test/examples/api-*.test.ts whose symbol is the page's, or a
// member of it (`DBModel.find`), in file order. A page without one gets an empty comment, so that an
// unrendered region stays distinguishable from a page with no example.
// @implements DOCS-1
const apiExamples = defineEmbed({
  async render(ctx) {
    const name = (ctx.params as Record<string, string | undefined>)['name'];
    if (!name) throw new Error('api_examples: `name` param is required');
    const blocks: string[] = [];
    for (const path of testFiles(/^examples\/api-[^/]*\.test\.ts$/)) {
      const lines = readFileSync(join(REPO_ROOT, path), 'utf8').split('\n');
      lines.forEach((line, start) => {
        const symbols = /^\s*\/\/ #region (.+)$/.exec(line)?.[1]!.trim().split(/\s+/) ?? [];
        const symbol = symbols.find((s) => s === name || s.startsWith(`${name}.`));
        if (!symbol) return;
        const end = lines.findIndex((l, i) => i > start && /^\s*\/\/ #endregion\b/.test(l));
        if (end < 0) throw new Error(`api_examples: region ${symbol} has no #endregion in ${path}`);
        const heading = symbol === name ? '' : `### ${symbol}\n\n`;
        blocks.push(heading + fence('ts', lines.slice(start, end + 1)));
      });
    }
    return { content: blocks.length > 0 ? ['## Examples', ...blocks].join('\n\n') : '<!-- no example -->' };
  },
});

// ── spec_rules: the specification, from the design items of the SSOT and the tests ──
//
// Each design item: its statement and acceptance criteria, the tests that verify it (the mark in the comment before it,
// or a title starting with `[ID]`), and the `#region spec-<ID>` of a test as the example.
//
// Params: files — the design YAML files, comma separated (required).
// @implements DOCS-1
const TEST_TITLE = /(?:\bit|\btest|\))\(\s*(['"`])\[([A-Z]+(?:-\d+)+)\] ((?:\\.|(?!\1).)*)\1/;
// @implements DOCS-1
const VERIFIES = /@verifies\s+([A-Z]+(?:-\d+)+(?:\s*,\s*[A-Z]+(?:-\d+)+)*)/;

// js-yaml ships no types.
// @implements DOCS-1
const { loadAll } = createRequire(import.meta.url)('js-yaml') as { loadAll(text: string): unknown[] };

// @implements DOCS-1
interface DesignItem {
  id: string;
  title: string;
  statement: string;
  appliesTo?: { languages?: string[]; dialects?: string[] };
  acceptanceCriteria?: { id: string; description: string }[];
}

/** The files that can verify a design item, in every language. */
// @implements DOCS-1
function verifyingFiles(): string[] {
  return ['test', 'conformance', 'go', 'python/tests', 'php/tests', 'rust']
    .flatMap((dir) =>
      readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => /\.(ts|go|py|php|rs)$/.test(f) && !/(^|\/)(node_modules|target|vendor|\.venv|\.generated)\//.test(f))
        .map((f) => `${dir}/${f}`),
    )
    .sort();
}

// @implements DOCS-1
const specRules = defineEmbed({
  async render(ctx) {
    const files = (ctx.params as Record<string, string | undefined>)['files'];
    if (!files) throw new Error('spec_rules: `files` param is required');
    const items = files
      .split(',')
      .flatMap((file) => loadAll(readFileSync(join(REPO_ROOT, file.trim()), 'utf8')) as DesignItem[])
      .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));

    const verified = new Map<string, Set<string>>();
    const regions = new Map<string, { path: string; code: string }>();
    const add = (id: string, entry: string) => verified.set(id, (verified.get(id) ?? new Set()).add(entry));
    for (const path of verifyingFiles()) {
      const lines = readFileSync(join(REPO_ROOT, path), 'utf8').split('\n');
      lines.forEach((line, start) => {
        const title = TEST_TITLE.exec(line);
        if (title) add(title[2]!, `- \`${path}\` — ${title[3]}`);
        for (const id of VERIFIES.exec(line)?.[1]!.split(/\s*,\s*/) ?? []) add(id, `- \`${path}\``);
        const region = /^\s*\/\/ #region spec-([A-Z]+(?:-\d+)+)\s*$/.exec(line)?.[1];
        if (!region) return;
        const end = lines.findIndex((l, i) => i > start && l.trim() === '// #endregion');
        if (end < 0) throw new Error(`spec_rules: ${region}: no #endregion in ${path}`);
        regions.set(region, { path, code: lines.slice(start, end + 1).join('\n') });
      });
    }

    const sections = items.map(({ id, title, statement, appliesTo, acceptanceCriteria = [] }) => {
      const applies = [appliesTo?.languages, appliesTo?.dialects].flatMap((list) => (list ? [list.join(', ')] : []));
      const tests = [id, ...acceptanceCriteria.map((c) => c.id)].flatMap((key) => [...(verified.get(key) ?? [])]);
      const example = regions.get(id);
      return [
        `## ${id} — ${title}`,
        statement.trim(),
        applies.length > 0 ? `Applies to: ${applies.join(' · ')}` : '',
        acceptanceCriteria.map((c) => `- ${c.id}: ${c.description.trim()}`).join('\n'),
        tests.length > 0 ? `Verified by:\n\n${[...new Set(tests)].join('\n')}` : '',
        example ? `From \`${example.path}\`:\n\n${fence('ts', example.code.split('\n'))}` : '',
      ].filter((part) => part !== '').join('\n\n');
    });
    return { content: sections.join('\n\n') };
  },
});

// ── explanation: the prose of the documents, from the SSOT ───────────────────
//
// Params (marker attributes):
//   id       one explanation id, or several separated by commas (required)
//   heading  a markdown heading mark (e.g. `###`): the title of each explanation heads its text
//   list     `true`: each text is one item of a list
// @implements DOCS-1
const explanation = defineEmbed({
  async render(ctx) {
    const { id, heading, list } = ctx.params as Record<string, string | undefined>;
    if (!id) throw new Error('explanation: `id` param is required');
    const all = loadAll(readFileSync(join(REPO_ROOT, 'ssot/design/explanation.yaml'), 'utf8')) as {
      id: string;
      title: string;
      text: string;
    }[];
    const blocks = id.split(',').map((wanted) => {
      const found = all.find((e) => e.id === wanted.trim());
      if (!found) throw new Error(`explanation: no ${wanted} in the SSOT`);
      if (list === 'true') return `- ${found.text.trim()}`;
      return heading ? `${heading} ${found.title}\n\n${found.text.trim()}` : found.text.trim();
    });
    return { content: blocks.join(list === 'true' ? '\n' : '\n\n') };
  },
});

/**
 * The version whose numbers the benchmark page shows: the one its results were measured with, which the results hold
 * themselves. `package.json` moves on with every release, and the numbers do not.
 */
// @implements DOCS-1, BENCH-3
const benchmarkVersion = defineEmbed({
  dependsOn: ['benchmark_results'],

  async render(ctx) {
    const versions = new Set((await ctx.datasources['benchmark_results']!.query('')).map((record) => record['Version']));
    const [version] = versions;
    if (versions.size !== 1 || typeof version !== 'string' || version === '') {
      throw new Error(`benchmark_results: the rows do not name one measured version: ${JSON.stringify([...versions])}`);
    }
    return { content: `**Version:** litedbmodel **${version}**` };
  },
});

// ── package_version: the release the API reference is of ──────────────────────
//
// Read from package.json, the release SSoT that scripts/sync-versions.mjs propagates to every language runtime, and rendered
// inside a region the drift gate covers. The version of the benchmark is that of its results (`benchmark_version`).
//
// Params (marker attributes):
//   label  lead-in shown before the version (default: `Version`)
// @implements DOCS-1, BENCH-1
const packageVersion = defineEmbed({
  async render(ctx) {
    const params = ctx.params as Record<string, string | undefined>;
    const label = params['label'] ?? 'Version';
    const pkg: unknown = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    const name = (pkg as { name?: unknown }).name;
    const version = (pkg as { version?: unknown }).version;
    // A missing/blank field must never render as `undefined` or an empty bold run that reads like a
    // version — an unreadable SSoT is a build failure, not a plausible-looking string.
    if (typeof name !== 'string' || name === '' || typeof version !== 'string' || version === '') {
      throw new Error('package_version: package.json has no usable `name` / `version`');
    }
    return { content: `**${label}:** ${name} **${version}**` };
  },
});

// ── api_index: the index of an API reference (docs/api/README.md, docs/api/<language>/README.md) ──
//
// `source` names the datasource (embedoc.config.yaml; default `api`, the TypeScript package). Its
// generator writes a page for every symbol whose kind is in its `pages`, and this writes the index: those
// symbols as links to their pages, every other one (type aliases, variables such as SKIP, re-exports) in
// full.
// @implements DOCS-1
const apiIndex = defineEmbed({
  dependsOn: ['api', 'api_python', 'api_php', 'api_go', 'api_rust'],
  async render(ctx) {
    const source = (ctx.params as Record<string, string | undefined>)['source'] ?? 'api';
    const records = await ctx.datasources[source]!.getAll();
    return {
      // Source links name the file only, as on the symbol pages (embeds/templates/api_page.hbs)
      content: renderApiIndex(records, {
        categoryOrder: ['Core', 'Decorators', 'Column', 'Values', 'Subquery', 'Middleware', 'Relations', 'Types', 'Errors', '*'],
      }).replace(/(\.(?:ts|py|php|go|rs)):\d+\]/g, '$1]').replace(/\n@(?:implements|verifies) [^\n]*/g, ''),
    };
  },
});

// ── the benchmark tables: of the result files the bench wrote, and of what they were measured (benchmark/measured.mjs) ──
// @implements BENCH-1, DOCS-1
const RESULT_DIRS: Readonly<Record<string, string>> = { libs: 'benchmark/crosslang/results', strategies: 'benchmark/results' };

// @implements BENCH-1, DOCS-1
function resultLines(file: string, kind: string): string[][] {
  const lines = readFileSync(join(REPO_ROOT, RESULT_DIRS.strategies!, file), 'utf8').split('\n').filter((l) => l.startsWith(`${kind},`));
  if (lines.length === 0) throw new Error(`${file}: no line of '${kind}'`);
  return lines.map((l) => l.trim().split(','));
}

/** The median over the sets of the column `at`, of the lines of each key. */
// @implements BENCH-1, DOCS-1
function medians(lines: readonly string[][], key: (f: string[]) => string, at: number): Map<string, number> {
  const of = new Map<string, number[]>();
  for (const f of lines) of.set(key(f), [...(of.get(key(f)) ?? []), Number(f[at])]);
  return new Map([...of].map(([k, values]) => [k, median(values)]));
}

// @implements BENCH-1, DOCS-1
const figure = (n: number): string => n.toLocaleString('en-US', { maximumSignificantDigits: 3 });

/** `bench_measured dir="libs|strategies"`: the version, commit, date and machine of the results. Fails on another version's. */
// @implements BENCH-1, DOCS-1
const benchMeasured = defineEmbed({
  async render(ctx) {
    const dir = RESULT_DIRS[(ctx.params as Record<string, string | undefined>)['dir'] ?? ''];
    if (dir === undefined) throw new Error('bench_measured: `dir` is libs or strategies');
    const m = JSON.parse(readFileSync(join(REPO_ROOT, dir, 'measured.json'), 'utf8')) as {
      version: string; commit: string; date: string; sets: number;
      machine: { cpu: string; cores: number; memoryGiB: number; os: string };
      databases: Record<string, string | null>; runtimes: Record<string, string | null>;
    };
    const released = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
    if (m.version !== released) throw new Error(`bench_measured: ${dir} was measured of ${m.version}, and this is ${released}: measure again`);
    const databases = Object.entries({ PostgreSQL: m.databases['postgres'], MySQL: m.databases['mysql'], SQLite: m.databases['sqlite'] })
      .filter(([, v]) => v).map(([name, v]) => `${name} ${v}`).join(', ');
    return {
      content: `Measured of litedbmodel **${m.version}** (commit \`${m.commit.slice(0, 8)}\`) on ${m.date}, ${m.sets} sets. `
        + `${m.machine.cpu}, ${m.machine.cores} cores, ${m.machine.memoryGiB} GiB, ${m.machine.os}. ${databases}. Node.js ${m.runtimes['node']}.`,
    };
  },
});

/** `bench_libs db="postgres" series="hand,runtime,generated"`: the libraries of one database. */
// @implements BENCH-1, DOCS-1
const benchLibs = defineEmbed({
  async render(ctx) {
    const params = ctx.params as Record<string, string | undefined>;
    if (!params['db']) throw new Error('bench_libs: `db` param is required');
    return { content: libsTable(join(REPO_ROOT, RESULT_DIRS.libs!, `libs.${params['db']}.csv`), params['series']?.split(',')) };
  },
});

/** A query builder beside its own statement sent by hand (`library.csv`). */
// @implements BENCH-1, DOCS-1
const benchLibrary = defineEmbed({
  async render(ctx) {
    const lines = resultLines('library.csv', 'library');
    const time = medians(lines, (f) => `${f[2]} ${f[1]}`, 4);
    const cpu = medians(lines, (f) => `${f[2]} ${f[1]}`, 5);
    const rows = [...new Set(lines.map((f) => f[2]!))].map((op) => {
      const [hand, kysely] = [time.get(`${op} byHand`)!, time.get(`${op} kysely`)!];
      return [op, figure(hand), `${figure(kysely)} (${(kysely / hand).toFixed(2)})`, figure(cpu.get(`${op} byHand`)!), figure(cpu.get(`${op} kysely`)!)];
    });
    return { content: ctx.markdown.table(['Read', 'By hand µs', 'Kysely µs', 'By hand CPU µs', 'Kysely CPU µs'], rows) };
  },
});

// @implements BENCH-1, DOCS-1
const WAY_TITLES: Readonly<Record<string, string>> = { staged: 'A statement for each level', root: 'Each statement finds the keys itself', json: 'One statement with JSON' };

/** `bench_strategies db="postgres" what="time|size"`: the ways to read a relation, all written by hand (`strategies.csv`). */
// @implements BENCH-1, DOCS-1
const benchStrategies = defineEmbed({
  async render(ctx) {
    const params = ctx.params as Record<string, string | undefined>;
    const { db, what } = params;
    const ways = Object.keys(WAY_TITLES);
    const titles = ways.map((w) => WAY_TITLES[w]!);
    if (what === 'time') {
      // way,<db>,<way>,<op>,<levels>,<parents>,<first>,<round trip µs>,<set>,<median µs>,<CPU µs>
      const lines = resultLines('strategies.csv', 'way').filter((f) => f[1] === db);
      const key = (f: string[]): string => [f[3], f[4], f[5], f[6], f[7]].join(' ');
      const time = medians(lines, (f) => `${key(f)} ${f[2]}`, 9);
      const cpu = medians(lines, (f) => `${key(f)} ${f[2]}`, 10);
      const rows = [...new Set(lines.map(key))].map((k) => [
        ...k.split(' '),
        ...ways.map((w) => (time.has(`${k} ${w}`) ? `${figure(time.get(`${k} ${w}`)!)} (${figure(cpu.get(`${k} ${w}`)!)})` : '—')),
      ]);
      return { content: ctx.markdown.table(['Read', 'Levels used', 'Parents', 'First level', 'Round trip µs', ...titles.map((t) => `${t}: µs (CPU µs)`)], rows) };
    }
    if (what === 'size') {
      // size,<db>,<way>,<op>,<levels>,<parents>,<first>,<statements>,<bytes>,<ms in the database>
      const lines = resultLines('strategies.csv', 'size').filter((f) => f[1] === db);
      const key = (f: string[]): string => [f[3], f[4], f[5], f[6]].join(' ');
      const by = new Map(lines.map((f) => [`${key(f)} ${f[2]}`, `${f[7]} · ${figure(Number(f[8]))} · ${figure(Number(f[9]))}`]));
      const rows = [...new Set(lines.map(key))].map((k) => [...k.split(' '), ...ways.map((w) => by.get(`${k} ${w}`) ?? '—')]);
      return { content: ctx.markdown.table(['Read', 'Levels used', 'Parents', 'First level', ...titles.map((t) => `${t}: statements · bytes · ms in the database`)], rows) };
    }
    throw new Error('bench_strategies: `what` is time or size');
  },
});

// embedoc expects `embeds` export
// @implements DOCS-1
export const embeds = {
  benchmark_table: benchmarkTable,
  bench_measured: benchMeasured,
  bench_libs: benchLibs,
  bench_library: benchLibrary,
  bench_strategies: benchStrategies,
  code_snippet: codeSnippet,
  api_examples: apiExamples,
  spec_rules: specRules,
  explanation,
  benchmark_version: benchmarkVersion,
  package_version: packageVersion,
  api_index: apiIndex,
};

// For direct import compatibility
// @implements DOCS-1
export default { embeds };
