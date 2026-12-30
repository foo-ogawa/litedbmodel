/**
 * The scripts and the workflows the repository checks and releases itself with. A script is run on a small tree of the test's
 * own, since what it is for is what it refuses; a workflow is read, for the steps, the triggers and the permissions it has.
 * That a workflow comes to its end on GitHub is not seen here.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

// js-yaml ships no types.
const { load } = createRequire(__filename)('js-yaml') as { load(text: string): unknown };
const ROOT = resolve(__dirname, '../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
/** The tracked files a pattern of git names; its `*` takes a `/` too. */
const tracked = (...patterns: string[]): string[] => spawnSync('git', ['ls-files', ...patterns], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

interface Step { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown> }
interface Job { if?: string; needs?: string; environment?: string; permissions?: Record<string, string>; env?: Record<string, string>; services?: Record<string, { image: string; ports: string[] }>; steps: Step[] }
interface Workflow { name: string; on: Record<string, unknown>; permissions?: Record<string, string>; jobs: Record<string, Job> }
const workflow = (name: string): Workflow => load(read(`.github/workflows/${name}`)) as Workflow;
const commands = (job: Job): string => job.steps.map((s) => s.run ?? '').join('\n');
/** The commands of the workflows a pull request runs. */
const onPullRequests = (): string =>
  readdirSync(join(ROOT, '.github/workflows'))
    .map(workflow)
    .filter((w) => 'pull_request' in w.on)
    .flatMap((w) => Object.values(w.jobs).map(commands))
    .join('\n');

const trees: string[] = [];
afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true });
});
/** A tree with `files`, and with those of the repository `copied` names. */
function treeOf(files: Record<string, string>, copied: readonly string[] = []): string {
  const tree = mkdtempSync(join(tmpdir(), 'litedbmodel-scripts-'));
  trees.push(tree);
  for (const path of [...copied, ...Object.keys(files)]) mkdirSync(dirname(join(tree, path)), { recursive: true });
  for (const path of copied) copyFileSync(join(ROOT, path), join(tree, path));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(tree, path), text);
  return tree;
}
/** What `node <script> …args` gives in `tree`: its exit code, and all it writes. */
function run(tree: string, script: string, ...args: string[]): { status: number | null; text: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(tree, script), ...args], { cwd: tree, encoding: 'utf8' });
  return { status, text: stdout + stderr };
}

// @verifies CI-2
describe('check-tracked-files', () => {
  const SCRIPT = 'scripts/check-tracked-files.mjs';

  it('passes for the files of the repository, and runs for a pull request', () => {
    expect(run(ROOT, SCRIPT)).toMatchObject({ status: 0 });
    expect(onPullRequests()).toContain('npm run tracked:check');
  });

  it('names build output, an executable, a file the ignore rules cover and a misnamed file', () => {
    const tree = treeOf(
      {
        '.gitignore': 'dist/\n',
        'crate/Cargo.toml': '[package]\n',
        'crate/target/debug/crate.d': 'x: y\n',
        'tool/built': '\u007fELF\u0000',
        'dist/index.js': 'export {};\n',
        'host=localhost port=5433': 'x\n',
        'lib/kept.txt': 'kept\n',
      },
      [SCRIPT],
    );
    const git = (...args: string[]): void => expect(spawnSync('git', args, { cwd: tree }).status, `git ${args.join(' ')}`).toBe(0);
    git('init', '-q');
    git('add', '-f', '.');
    const { status, text } = run(tree, SCRIPT);
    expect(status).toBe(1);
    for (const path of ['crate/target/', 'tool/built', 'dist/index.js', 'host=localhost port=5433']) expect(text).toContain(path);
    expect(text).not.toContain('lib/kept.txt');
  });
});

// @verifies CI-3
describe('the type check of the TypeScript trees', () => {
  it('has every file of src, test, benchmark and embeds in a project', () => {
    const covered = new Set(
      ['tsconfig.json', 'test/tsconfig.json', 'tsconfig.tools.json'].flatMap((project) => {
        const path = join(ROOT, project);
        const { config, error } = ts.readConfigFile(path, ts.sys.readFile);
        expect(error, project).toBeUndefined();
        return ts.parseJsonConfigFileContent(config, ts.sys, dirname(path)).fileNames.map((f) => relative(ROOT, f));
      }),
    );
    const files = tracked('src/*.ts', 'test/*.ts', 'benchmark/*.ts', 'embeds/*.ts');
    expect(files).toContain('src/index.ts');
    expect(files.filter((f) => !covered.has(f))).toEqual([]);
  });

  it('runs for a pull request: the build of src, and the projects of the other trees', () => {
    expect(onPullRequests()).toMatch(/npm run build$/m);
    expect(JSON.parse(read('package.json')).scripts.build).toContain('tsc');
    expect(onPullRequests()).toContain('npm run types:check');
    for (const project of ['test/tsconfig.json', 'tsconfig.tools.json']) expect(read('scripts/check-typechecked-trees.mjs')).toContain(`'${project}'`);
  });
});

/** The format and lint commands of cargo in a text, one on a line, as they are written there. */
const cargo = (text: string): string[] => [...text.matchAll(/^\s*(?:run )?(cargo (?:fmt|clippy) .*)$/gm)].map((m) => m[1].trim()).sort();

// @verifies(ts) CI-4
// @verifies(shell) CI-4, CR-022-01
describe('the format and the lint of hand-written code', () => {
  it('run for a pull request: ESLint of src, gofmt, and the format and clippy of every crate', () => {
    const all = onPullRequests();
    expect(all).toContain('npm run lint');
    expect(JSON.parse(read('package.json')).scripts.lint).toBe('eslint src');
    expect(all).toContain('npm run go:fmt:check');
    const members = /members\s*=\s*\[([^\]]*)\]/.exec(read('rust/Cargo.toml'))![1];
    const manifests = tracked('rust/*/Cargo.toml');
    expect(manifests).toContain('rust/litedbmodel_runtime/Cargo.toml');
    for (const manifest of manifests) {
      const crate = manifest.split('/')[1];
      const ofCrate = (c: string): boolean =>
        members.includes(`"${crate}"`) ? c.includes(`-p ${crate} `) || c.startsWith('cargo fmt --all') : c.includes(`--manifest-path ${crate}/Cargo.toml`);
      const own = cargo(all).filter(ofCrate);
      expect(own.filter((c) => c.startsWith('cargo fmt') && c.endsWith('-- --check')), `${crate}: fmt`).toHaveLength(1);
      expect(own.filter((c) => c.startsWith('cargo clippy') && c.endsWith('-- -D warnings')), `${crate}: clippy`).toHaveLength(1);
    }
  });

  it('verify-rust-lints.sh runs the commands of the workflow', () => {
    expect(cargo(read('scripts/verify-rust-lints.sh'))).toEqual(cargo(onPullRequests()));
  });

  it('the files gofmt is not asked of are those bc writes', () => {
    const generated = tracked('go/*.go').filter((f) => read(f).split('\n', 3).some((l) => l.includes('GENERATED by behavior-contracts')));
    const exempt = /const GENERATED = \[([^\]]*)\]/.exec(read('scripts/check-go-fmt.mjs'))![1];
    expect([...exempt.matchAll(/'([^']+)'/g)].map((m) => `go/${m[1]}`).sort()).toEqual(generated.sort());
  });
});

// @verifies(ts) CR-007-01, CI-1-01
// @verifies(rust) CR-007-01
describe('the tests of a pull request', () => {
  const SCRIPT = 'scripts/check-reachable-test-gates.mjs';
  const WORKFLOW = '.github/workflows/conformance.yml';
  const SUITES = ['ts:test', 'py:test', 'php:test', 'go:test', 'rust:test'];
  const { on, jobs } = workflow('conformance.yml');

  it('[CR-007-01] run in the five languages with PostgreSQL and MySQL started and no test skipped', () => {
    expect(on).toHaveProperty('pull_request');
    for (const suite of SUITES) {
      const job = jobs[`conformance-${suite.split(':')[0]}`];
      expect(job).toHaveProperty('timeout-minutes', 15);
      expect(job.services!.postgres).toMatchObject({ image: expect.stringMatching(/^postgres:/), ports: [`${job.env!.TEST_DB_PORT}:5432`] });
      expect(job.services!.mysql).toMatchObject({ image: expect.stringMatching(/^mysql:/), ports: [`${job.env!.TEST_MYSQL_PORT}:3306`] });
      expect(commands(job).split('\n').map((line) => line.trim()), suite).toContain(`npm run ${suite}`);
      const gate = JSON.parse(read('package.json')).scripts[suite].replace('node ', '');
      expect(read(gate), gate).toMatch(/^const (SKIP|IGNORE)_BUDGET = 0;$/m);
    }
    // It fails for a language and a database without a scenario that passes.
    expect(commands(jobs['conformance-py'])).toContain('npm run conformance:livedb -- --leg python');
    expect(commands(jobs['conformance-php'])).toContain('npm run conformance:livedb -- --leg php');
    expect(commands(jobs['conformance-matrix'])).toContain('npx tsx conformance/matrix/run.ts');
    expect(commands(jobs['conformance-livedb'])).toContain('npm run conformance:gen:livedb');
    // The script fails when a suite, or the failure of one, would not fail the job.
    expect(run(ROOT, SCRIPT)).toMatchObject({ status: 0 });
    expect(onPullRequests()).toContain('npm run gates:check');
  });

  describe('check-reachable-test-gates', () => {
    /** The check on the workflow as `changed` gives it. The gates are read from the tests: one file names them all. */
    const checked = (changed: (text: string) => string): { status: number | null; text: string } => {
      const text = changed(read(WORKFLOW));
      return run(treeOf({ 'test/gates.test.ts': read('livedb-gates.env'), [WORKFLOW]: text }, tracked('.github/workflows/*', 'scripts/*', 'package.json', 'livedb-gates.env', '*/Cargo.toml')), SCRIPT);
    };

    it('passes for the workflow as it is', () => {
      expect(checked((text) => text)).toMatchObject({ status: 0 });
    });

    it.each(SUITES)('[CR-007-01] fails when %s is not run, and when its failure is passed over', (suite) => {
      const step = `run: npm run ${suite}\n`;
      expect(read(WORKFLOW)).toContain(step);
      for (const instead of ['run: true\n', `run: npm run ${suite} || true\n`, `continue-on-error: true\n        ${step}`]) {
        expect(checked((text) => text.replace(step, instead)), instead).toMatchObject({ status: 1 });
      }
    });
  });
});

// @verifies CI-5
describe('verify-local', () => {
  const SCRIPT = 'scripts/verify-local.mjs';

  it('has every npm script a pull request runs', () => {
    const steps = [...read(SCRIPT).matchAll(/\{ npm: '([^']+)'/g)].map((m) => m[1]);
    const ours = Object.keys(JSON.parse(read('package.json')).scripts);
    const gates = [...onPullRequests().matchAll(/npm run ([a-z0-9:._-]+)/g)].map((m) => m[1]).filter((s) => ours.includes(s));
    expect(gates).toContain('ts:test');
    expect(gates.filter((s) => !steps.includes(s))).toEqual([]);
  });

  it('fails before it runs anything when a gate of a workflow is not in its list', () => {
    const tree = treeOf(
      {
        'package.json': JSON.stringify({ scripts: { lint: 'node ran.js', 'new:gate': 'node ran.js' } }),
        '.github/workflows/ci.yml': 'on:\n  pull_request:\njobs:\n  ci:\n    steps:\n      - run: npm run lint\n      - run: npm run new:gate\n',
      },
      tracked('scripts/*.mjs').concat('livedb-gates.env'),
    );
    const { status, text } = run(tree, SCRIPT);
    expect(status).toBe(1);
    expect(text).toContain('npm run new:gate');
    expect(text).not.toContain('npm run lint');
  });
});

// @verifies(ts) DEP-1
describe('npm-audit-remediate', () => {
  const { on, permissions, jobs } = workflow('npm-audit-remediate.yml');
  const { remediate, 'publish-fix': publish } = jobs;

  it('runs each day', () => {
    expect(on.schedule).toEqual([{ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/) }]);
  });

  it('installs and runs the dependencies with read permissions only, and changes nothing but a lockfile', () => {
    expect(permissions).toEqual({ contents: 'read' });
    expect(remediate.permissions).toEqual({ contents: 'read' });
    expect(remediate.steps.find((s) => s.uses?.startsWith('actions/checkout'))!.with).toMatchObject({ 'persist-credentials': false });
    expect(commands(remediate)).toContain('npm audit fix --package-lock-only --ignore-scripts');
    expect(commands(remediate)).toContain("git diff --exit-code -- '*package.json'");
    expect(commands(remediate)).not.toMatch(/git push|gh (issue|pr)/);
  });

  it('writes in another job, which runs no dependency, takes nothing but a lockfile and never forces the push', () => {
    expect(publish.needs).toBe('remediate');
    expect(publish.permissions).toEqual({ contents: 'write', issues: 'write' });
    expect(publish.steps.every((s) => s.uses === undefined || /^actions\/(checkout|download-artifact)@/.test(s.uses))).toBe(true);
    const shell = commands(publish);
    expect(shell).not.toMatch(/^\s*(npm|npx|node) /m);
    expect(shell).toContain('[ "$(basename "$f")" = package-lock.json ] && continue');
    const pushes = shell.split('\n').filter((l) => l.includes('git push'));
    expect(pushes.length).toBeGreaterThan(0);
    for (const push of pushes) expect(push).not.toMatch(/--force|-f\b|\+/);
  });

  it('opens an issue for the fix, and for what a lockfile cannot fix', () => {
    expect(commands(publish).match(/gh issue create/g)).toHaveLength(2);
    expect(publish.steps.find((s) => s.name === 'Report advisories that no lockfile change can reach')!.run).toContain('residual.md');
  });
});

// @verifies DEP-2
describe('check-no-local-deps', () => {
  const SCRIPT = 'scripts/check-no-local-deps.mjs';
  /** A manifest of every language with a dependency by a path, from the root of the tree as `to` gives it. */
  const manifests = (to: string): Record<string, string> => ({
    'package.json': JSON.stringify({ dependencies: { npm_dep: `file:./${to}npm_dep` } }),
    'rust/crate/Cargo.toml': `[dependencies]\ncargo_dep = { path = "../../${to}cargo_dep" }\n`,
    'go/go.mod': `module m\n\nreplace example.com/dep => ../${to}go_dep\n`,
    'php/composer.json': JSON.stringify({ repositories: [{ type: 'path', url: `../${to}php_dep` }] }),
    'python/pyproject.toml': `[tool.x]\npath = "../${to}python_dep"\n`,
  });

  it('passes for the repository, and runs for a pull request', () => {
    expect(run(ROOT, SCRIPT)).toMatchObject({ status: 0 });
    expect(onPullRequests()).toContain('npm run deps:check');
  });

  it('fails on a path outside the repository in the manifest of every language, and on none inside', () => {
    const outside = run(treeOf(manifests('../'), [SCRIPT]), SCRIPT);
    expect(outside.status).toBe(1);
    for (const dep of ['npm_dep', 'cargo_dep', 'go_dep', 'php_dep', 'python_dep']) expect(outside.text).toContain(dep);
    expect(run(treeOf(manifests(''), [SCRIPT]), SCRIPT)).toMatchObject({ status: 0 });
  });
});

// @verifies DEP-3
describe('check-installed-deps', () => {
  const SCRIPT = 'scripts/check-installed-deps.mjs';
  const other = process.platform === 'win32' ? 'linux' : 'win32';
  const lock = JSON.stringify({
    packages: {
      '': { dependencies: { a: '1' }, optionalDependencies: { here: '1', elsewhere: '1' } },
      'node_modules/a': {},
      'node_modules/here': { optional: true, os: [process.platform] },
      'node_modules/elsewhere': { optional: true, os: [other] },
    },
  });
  const installed = (...names: string[]): string =>
    treeOf({ 'package-lock.json': lock, ...Object.fromEntries(names.map((n) => [`node_modules/${n}/package.json`, '{}'])) }, [SCRIPT]);

  it('passes for what the lockfile gives this platform', () => {
    expect(run(installed('a', 'here'), SCRIPT)).toMatchObject({ status: 0 });
  });

  it('fails on a missing package, an optional one included', () => {
    const optional = run(installed('a'), SCRIPT);
    expect(optional.status).toBe(1);
    expect(optional.text).toContain('node_modules/here');
    expect(optional.text).not.toContain('node_modules/elsewhere');
    expect(run(installed('here'), SCRIPT)).toMatchObject({ status: 1, text: expect.stringContaining('node_modules/a') });
  });

  it('runs before the build of a pull request', () => {
    const steps = workflow('conformance.yml').jobs['release-discipline'].steps.map((s) => s.run ?? '');
    const at = steps.findIndex((s) => s.includes('npm run deps:installed'));
    expect(at).toBeGreaterThan(-1);
    expect(steps.findIndex((s) => s.includes('npm run build'))).toBeGreaterThan(at);
  });
});

// @verifies(ts) PUB-1
describe('the release workflows', () => {
  const release = workflow('release.yml');
  const shell = commands(release.jobs.release);

  it('a push to main creates the release and the Go tag of the version of package.json, each once', () => {
    expect(release.on).toMatchObject({ push: { branches: ['main'] } });
    expect(shell).toContain(`VERSION=$(node -p "require('./package.json').version")`);
    expect(shell).toContain('echo "tag=v$VERSION"');
    expect(shell).toContain('echo "gotag=go/v$VERSION"');
    const { steps } = release.jobs.release;
    expect(steps.find((s) => s.run?.includes('gh release create'))!.if).toBe("steps.tag.outcome == 'failure'"); // the version has no tag yet
    const goTag = steps.find((s) => s.name?.startsWith('Tag Go submodule'))!.run!;
    expect(goTag).toMatch(/^if git ls-remote --exit-code --tags origin/);
    expect(goTag).toMatch(/git push origin "\$\{\{ steps\.pkg\.outputs\.gotag \}\}"/);
  });

  it.each([
    ['publish.yml', 'npm publish'],
    ['publish-pypi.yml', 'twine upload'],
    ['publish-crates.yml', 'cargo publish -p litedbmodel_runtime'],
  ])('%s starts on a published release, on a manual dispatch and after the release workflow', (name, upload) => {
    const { on, jobs } = workflow(name);
    expect(on).toEqual({ release: { types: ['published'] }, workflow_run: { workflows: [release.name], types: ['completed'], branches: ['main'] }, workflow_dispatch: null });
    const { publish } = jobs;
    // After another workflow: only after release.yml of this repository, when it passed.
    for (const check of [
      "github.event.workflow_run.conclusion == 'success'",
      'github.event.workflow_run.head_repository.full_name == github.repository',
      "github.event.workflow_run.path == '.github/workflows/release.yml'",
    ]) expect(publish.if).toContain(check);
    // Nothing is uploaded when the registry has the version.
    expect(publish.steps.find((s) => s.id === 'need')!.run).toContain('publish=false');
    const uploads = publish.steps.filter((s) => s.run?.startsWith(upload) && !s.run.includes('--dry-run'));
    expect(uploads.map((s) => s.if)).toEqual(["steps.need.outputs.publish == 'true'"]);
    expect(publish.environment).toBe('release');
  });
});

// @verifies PUB-2, CR-022-01
describe('sync-versions', () => {
  const SCRIPT = 'scripts/sync-versions.mjs';
  const TARGETS = [
    'python/pyproject.toml', 'python/litedbmodel_runtime/__init__.py', 'rust/litedbmodel_runtime/Cargo.toml', 'rust/litedbmodel_runtime/src/lib.rs',
    'rust/Cargo.lock', 'rust/orm_bench/Cargo.lock', 'go/litedbmodel_runtime/runtime.go', 'php/src/Runtime.php',
  ];

  it('every runtime has the version of package.json, and a pull request is checked for it', () => {
    expect(run(ROOT, SCRIPT, '--check')).toMatchObject({ status: 0 });
    expect(onPullRequests()).toContain('npm run sync:versions:check');
  });

  it('copies the version into the manifest and the source of every runtime', () => {
    const tree = treeOf({ 'package.json': JSON.stringify({ version: '9.8.7' }) }, [SCRIPT, ...TARGETS]);
    const drifted = run(tree, SCRIPT, '--check');
    expect(drifted.status).toBe(1);
    for (const target of TARGETS) expect(drifted.text).toContain(target);
    expect(run(tree, SCRIPT)).toMatchObject({ status: 0 });
    for (const target of TARGETS) expect(readFileSync(join(tree, target), 'utf8'), target).toContain('9.8.7');
    expect(run(tree, SCRIPT, '--check')).toMatchObject({ status: 0 });
  });
});

// @verifies PUB-3
describe('the entries of the npm package', () => {
  it('a pull request loads every entry with require and with import, from an installed tarball', () => {
    const { exports } = JSON.parse(read('package.json')) as { exports: Record<string, Record<string, string>> };
    const script = read('scripts/check-package-entrypoints.mjs');
    const loaded = [...script.matchAll(/path: '(\.[^']*)',\s*cjs: true,\s*esm: true/g)].map((m) => m[1]);
    expect(loaded.length).toBeGreaterThan(0);
    // The one entry the script does not load is below.
    expect([...loaded, './eslint-plugin'].sort()).toEqual(Object.keys(exports).sort());
    for (const path of loaded) {
      expect('require' in exports[path] || 'default' in exports[path], `${path}: require`).toBe(true);
      expect('import' in exports[path] || 'default' in exports[path], `${path}: import`).toBe(true);
    }
    expect(script).toContain("run('npm', ['pack',");
    expect(script).toContain("run('npm', ['install',");
    expect(onPullRequests()).toContain('npm run pkg:check');
  });

  it('the ESLint plugin, a file nothing builds, is loaded with both too', () => {
    for (const load of ["require('./eslint-plugin/index.js')", "import('./eslint-plugin/index.js')"]) {
      const { status, stdout, stderr } = spawnSync(process.execPath, ['-e', `Promise.resolve(${load}).then((m) => console.log(Object.keys((m.default ?? m).rules).length))`], { cwd: ROOT, encoding: 'utf8' });
      expect(status, stderr).toBe(0);
      expect(Number(stdout), load).toBeGreaterThan(0);
    }
  });
});

// @verifies DOCS-1-01, FR-015-01
describe('check-docs', () => {
  const SCRIPT = 'scripts/check-docs.mjs';
  /** `npx` of the check: `embedoc build` writes the text of `source/<id>` into each block, and the other commands do nothing. */
  const NPX = `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
if (process.argv.slice(2).join(' ') === 'embedoc build') {
  const block = /(<!--@embedoc:text id="(\\w+)"-->\\n)[^]*?(<!--@embedoc:end-->)/g;
  writeFileSync('README.md', readFileSync('README.md', 'utf8').replace(block, (_, start, id, end) => start + (existsSync('source/' + id) ? readFileSync('source/' + id, 'utf8') : '') + end));
}
`;
  const README = '# Title\n\n<!--@embedoc:text id="what"-->\nWhat it is.\n<!--@embedoc:end-->\n\n```bash\nnpm install litedbmodel\n```\n';
  const checked = (files: Record<string, string>): { status: number | null; text: string } => {
    const tree = treeOf({ 'README.md': README, 'source/what': 'What it is.\n', 'src/index.ts': 'export {};\n', 'bin/npx': NPX, ...files }, [SCRIPT]);
    chmodSync(join(tree, 'bin/npx'), 0o755);
    for (const args of [['init', '-q'], ['add', '.']]) expect(spawnSync('git', args, { cwd: tree }).status).toBe(0);
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(tree, SCRIPT)], { cwd: tree, encoding: 'utf8', env: { ...process.env, PATH: `${join(tree, 'bin')}:${process.env.PATH}` } });
    return { status, text: stdout + stderr };
  };

  it('passes for a document that is what its sources say, with a heading and an install line outside the blocks', () => {
    expect(checked({})).toMatchObject({ status: 0 });
  });

  it.each([
    ['a changed source of a block', { 'source/what': 'What it is now.\n' }, 'README.md: differs from its sources'],
    ['a block without a source', { 'README.md': README.replace('id="what"', 'id="none"') }, 'README.md: not rendered'],
    ['a line written by hand outside the blocks', { 'README.md': `${README}\nBy hand.\n` }, 'README.md:11: hand-written line'],
    ['a code block written by hand', { 'README.md': `${README}\n\`\`\`ts\nUser.find([]);\n\`\`\`\n` }, 'README.md: 1 hand-written code block(s)'],
    ['an example in a comment of the sources', { 'src/index.ts': '/**\n * @example User.find([])\n */\nexport {};\n' }, 'src/index.ts:2: hand-written @example'],
    ['a fault in the SSOT', { 'bin/npx': `${NPX}if (process.argv.slice(2).join(' ') === 'speckeeper ssot validate --strict') { console.error('no such item'); process.exit(1); }\n` }, 'no such item'],
  ])('fails for %s', (_what, files, problem) => {
    const { status, text } = checked(files as Record<string, string>);
    expect(status).toBe(1);
    expect(text).toContain(problem);
  });

  describe('on the SSOT, with embedoc and the embeds of the repository', () => {
    const SSOT = 'ssot/design/explanation.yaml';
    const EMBEDOC = join(ROOT, 'node_modules/.bin/embedoc');
    const CONFIG = 'version: "1.0"\ntargets:\n  - pattern: "./README.md"\n    comment_style: html\nembeds_dir: "./embeds"\ntemplates_dir: "./embeds/templates"\n';
    /** `npx` of the check: `embedoc` is the installed one, and the other commands do nothing. */
    const NPX = `#!${process.execPath}
const [command, ...args] = process.argv.slice(2);
if (command === 'embedoc') process.exitCode = require('node:child_process').spawnSync(${JSON.stringify(EMBEDOC)}, args, { stdio: 'inherit' }).status;
`;
    it('[FR-015-01] passes for a document written from it, and fails when a letter of it changes', () => {
      const tree = treeOf(
        { 'README.md': '# Title\n\n<!--@embedoc:explanation id="DOC-1"-->\n<!--@embedoc:end-->\n', 'embedoc.config.yaml': CONFIG, 'src/index.ts': 'export {};\n', 'bin/npx': NPX },
        [SCRIPT, SSOT, ...tracked('embeds/*'), 'benchmark/orm-series.ts', 'benchmark/stats.mjs', 'benchmark/crosslang/libs/tables.ts', ...tracked('benchmark/crosslang/*.ts'), 'package.json'],
      );
      chmodSync(join(tree, 'bin/npx'), 0o755);
      symlinkSync(join(ROOT, 'node_modules'), join(tree, 'node_modules'), 'dir');
      const env = { ...process.env, PATH: `${join(tree, 'bin')}:${process.env.PATH}` };
      const check = () => {
        const { status, stdout, stderr } = spawnSync(process.execPath, [join(tree, SCRIPT)], { cwd: tree, encoding: 'utf8', env });
        return { status, text: stdout + stderr };
      };
      for (const [command, ...args] of [[EMBEDOC, 'build'], ['git', 'init', '-q'], ['git', 'add', 'README.md']]) expect(spawnSync(command, args, { cwd: tree }).status).toBe(0);
      expect(check()).toMatchObject({ status: 0 });

      const written = readFileSync(join(tree, SSOT), 'utf8');
      const word = /[A-Za-z]{5,}/.exec(readFileSync(join(tree, 'README.md'), 'utf8').split('-->\n')[1])![0];
      const changed = written.replace(word, `${word.slice(0, -1)}_`);
      expect(changed).not.toBe(written);
      writeFileSync(join(tree, SSOT), changed);
      expect(check()).toMatchObject({ status: 1, text: expect.stringContaining('README.md: differs from its sources') });
    }, 60000);

    it('[FR-015-01] runs for a pull request', () => {
      const step = workflow('conformance.yml').jobs['conformance-docs'].steps.find((s) => s.run?.includes('npm run docs:check'))!;
      expect(step).not.toHaveProperty('if');
      expect(step).not.toHaveProperty('continue-on-error');
      expect(JSON.parse(read('package.json')).scripts['docs:check']).toBe(`node ${SCRIPT}`);
    });
  });
});
