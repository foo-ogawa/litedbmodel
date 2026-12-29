#!/usr/bin/env node
/**
 * Documentation drift gate: every generated part of docs/ and of the READMEs equals what its source
 * produces now.
 *
 * The repository is copied to dist/docs-check, every embed region in the copy is blanked, the
 * generators run there, and the documents are compared with the working tree, which is never written.
 * The API references of the language runtimes need their toolchains: python3, php, go and cargo
 * (Rust 1.100, the rustdoc JSON format the reader takes).
 * Blanking makes an unrendered region fail: `embedoc build` reports a failed embed load as a
 * warning and exits 0, leaving the region untouched.
 *
 *   node scripts/check-docs.mjs
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// @implements DOCS-1
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// @implements DOCS-1
const WORK = join(ROOT, 'dist', 'docs-check');
// Agent settings are not documentation inputs, and box reports copies of them as planted files.
// @implements DOCS-1
const SKIP = new Set(['.claude', '.cursor', '.git', '.mcp.json', '.venv', 'AGENTS.md', 'CLAUDE.local.md', 'CLAUDE.md', 'dist', 'node_modules', 'target', 'vendor']);

/** `<!--@embedoc:name-->` … `<!--@embedoc:end-->`, capturing the generated body between them. */
// @implements DOCS-1
const REGION = /^(<!--@embedoc:(?!end-->)(.*?)-->\n)([\s\S]*?)(^<!--@embedoc:end-->$)/gm;

// The documents embedoc writes into (see embedoc.config.yaml).
// @implements DOCS-1
const docsIn = (root) => globSync(['README.md', '{go,rust,python,php}/README.md', 'docs/**/*.{md,svg}'], { cwd: root });
// @implements DOCS-1
const regionsOf = (text) => [...text.matchAll(REGION)].map((m) => ({ marker: m[2], body: m[3] }));
// @implements DOCS-1
const read = (root, file) => (existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : undefined);
// @implements DOCS-1
const run = (args) => execFileSync('npx', args, { cwd: WORK, stdio: 'inherit' });

// Every rule in spec/rules.yaml has a unique id and a test that names it, and the SSOT the texts come from has no fault, such as a
// relation to an item it does not have (`lint` and `check` read the rules only). Run before the copy exists, so
// that the rules are not read twice.
// @implements DOCS-1
rmSync(WORK, { recursive: true, force: true });
for (const command of [['lint'], ['check'], ['ssot', 'validate']]) execFileSync('npx', ['speckeeper', ...command, '--strict'], { cwd: ROOT, stdio: 'inherit' });

// @implements DOCS-1
mkdirSync(WORK, { recursive: true });
for (const entry of readdirSync(ROOT)) {
  if (!SKIP.has(entry)) cpSync(join(ROOT, entry), join(WORK, entry), { recursive: true, filter: (path) => !SKIP.has(basename(path)) });
}
symlinkSync(join(ROOT, 'node_modules'), join(WORK, 'node_modules'), 'dir');

// @implements DOCS-1
let regions = 0;
// @implements DOCS-1
for (const file of docsIn(WORK).filter((f) => f.endsWith('.md'))) {
  const text = read(WORK, file);
  regions += regionsOf(text).length;
  writeFileSync(join(WORK, file), text.replace(REGION, '$1$4'));
}
if (regions === 0) {
  console.error('❌ No embed regions found: the gate would pass vacuously.');
  process.exit(1);
}


// @implements DOCS-1
run(['embedoc', 'generate', '--all']);
run(['embedoc', 'build']);
run(['tsx', 'benchmark/generate-chart.ts']);

// @implements DOCS-1
const problems = [];

// Every code block a reader sees comes from a test that runs. The API pages are generated whole, so only
// the sources they are generated from (JSDoc, the example tests) are checked for them.
// @implements DOCS-1
const GENERATED = /^docs\/api\/((python|php|go|rust)\/)?(classes|functions|interfaces)\//;
// @implements DOCS-1
const INSTALL = /^\s*(npm install|go get|pip install|cargo add) \S/;
// The READMEs and docs/ are written by embedoc: outside the blocks only headings, blank lines and install commands.
// @implements DOCS-1
const WRITTEN = /^((go|python|php|rust)\/)?README\.md$|^docs\/.*\.md$/;
// @implements DOCS-1
const INSTALL_BLOCK = /^```[^\n]*\n[ \t]*(npm install|go get|pip install|cargo add) \S[^\n]*\n```[ \t]*$/gm;

// @implements DOCS-1
const markdown = execFileSync('git', ['ls-files', '*.md'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((f) => f && f !== 'CLAUDE.md' && !f.startsWith('.claude/') && !GENERATED.test(f) && existsSync(join(ROOT, f)));
// @implements DOCS-1
for (const file of markdown) {
  const text = read(ROOT, file);
  const written = [...text.replace(REGION, '').matchAll(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)]
    .filter(([, body]) => {
      const lines = body.split('\n').filter((l) => l.trim() !== '');
      return !(lines.length === 1 && INSTALL.test(lines[0]));
    });
  if (written.length > 0) problems.push(`${file}: ${written.length} hand-written code block(s); insert them from a test file`);
  if (WRITTEN.test(file)) {
    const blanked = (block) => block.replace(/[^\n]/g, '');
    text.replace(REGION, blanked).replace(INSTALL_BLOCK, blanked).split('\n').forEach((line, i) => {
      if (line.trim() !== '' && !/^#{1,6} /.test(line)) problems.push(`${file}:${i + 1}: hand-written line; write it as an explanation in the SSOT`);
    });
  }
}

// @implements DOCS-1
for (const file of globSync('src/**/*.ts', { cwd: ROOT })) {
  read(ROOT, file).split('\n').forEach((line, i) => {
    if (/^\s*(\/\*)?\*+.*@example\b/.test(line)) problems.push(`${file}:${i + 1}: hand-written @example; put it in test/examples/api-*.test.ts`);
  });
}

// A region named after no API page would be shown nowhere.
// @implements DOCS-1
const pages = new Set(globSync('docs/api/{classes,functions,interfaces}/*.md', { cwd: WORK }).map((f) => basename(f, '.md')));
// @implements DOCS-1
for (const file of globSync('test/examples/api-*.test.ts', { cwd: ROOT })) {
  for (const [, names] of read(ROOT, file).matchAll(/^\s*\/\/ #region (.+)$/gm)) {
    if (!names.trim().split(/\s+/).some((n) => pages.has(n.split('.')[0]))) problems.push(`${file}: region "${names}" names no API page`);
  }
}

// @implements DOCS-1
for (const file of [...new Set([...docsIn(ROOT), ...docsIn(WORK)])].sort()) {
  const committed = read(ROOT, file);
  const generated = read(WORK, file);
  for (const region of file.endsWith('.md') ? regionsOf(generated ?? '') : []) {
    if (region.body.trim() === '') problems.push(`${file}: not rendered: ${region.marker}`);
  }
  if (committed !== generated) {
    problems.push(`${file}: ${committed === undefined ? 'missing' : generated === undefined ? 'has no source any more' : 'differs from its sources'}`);
  }
}

// @implements DOCS-1
if (problems.length > 0) {
  console.error(`\n❌ The documentation does not pass:`);
  for (const problem of problems) console.error(`   ${problem}`);
  console.error(`   The regenerated files are under ${relative(ROOT, WORK)}/.`);
  process.exit(1);
}
rmSync(WORK, { recursive: true, force: true });
console.log(`\n✅ Documentation matches its sources (${regions} embed regions).`);
