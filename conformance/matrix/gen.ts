/**
 * 宣言のソースを書き、試す相手の生成器で 5 言語の生成コードを作る。DB ごとに 1 つの process で動かす（モデルの登録が混ざらないように）。
 *
 *   tsx gen.mjs <出力のフォルダ> <dialect>
 *
 * 出力: `decl/<dialect>.ts`、`ts/`・`py/`・`php/`・`go/`・`rust/src/` の生成コード。1 つでも生成できなければ 1 で終わる。
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { declarationSource, behaviorOf } from './declare';
import type { Dialect } from './model';

const T = process.env.MATRIX_TARGET ?? process.cwd();
const [out, dialect] = [resolve(process.argv[2]), process.argv[3] as Dialect];

const LANGS = ['typescript', 'python', 'php', 'go', 'rust'] as const;
const path = (lang: (typeof LANGS)[number], name: string): string => ({
  typescript: join(out, 'ts', `${name}.ts`),
  python: join(out, 'py', `matrix_${name}.py`),
  php: join(out, 'php', `${name}.php`),
  go: join(out, 'go', name, 'behaviors.go'),
  rust: join(out, 'rust', 'src', `${name}.rs`),
}[lang]);

async function main(): Promise<void> {
  const decl = join(out, 'decl');
  mkdirSync(decl, { recursive: true });
  writeFileSync(join(decl, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'commonjs', moduleResolution: 'node', experimentalDecorators: true, strict: true, skipLibCheck: true, baseUrl: T, paths: { 'behavior-contracts/runtime': ['./node_modules/behavior-contracts/dist/runtime.d.ts'] } },
  }));
  const source = join(decl, `${dialect}.ts`);
  writeFileSync(source, declarationSource(dialect, join(T, 'src'), join(T, 'node_modules', 'behavior-contracts')));
  const generate = (await import(join(T, 'src', 'scp', 'emit', 'generate.ts'))) as { generateModule(spec: object, out: string, how: object): Promise<unknown> };
  const specs: { name: string; spec: object }[] = [{ name: dialect, spec: { source, behavior: behaviorOf(dialect), dialect, leafImport: join(T, 'src', 'scp', 'leaf-transport.js') } }];
  const failed: string[] = [];
  for (const { name, spec } of specs) {
    for (const lang of LANGS) {
      try {
        // TypeScript は、実行時がモデルを引く形（generateBehaviors と同じ `models`）で作る。
        const module = (await generate.generateModule({ ...spec, lang }, path(lang, name), { models: lang === 'typescript' })) as { from: string; skipped?: { name: string; why: string }[]; bound?: { name: string; result: string }[]; records?: readonly string[]; asRead?: string };
        // TypeScript の実行役は、binding と同じ式で行をモデルにする。
        if (lang === 'typescript') {
          // 今の版の binding と同じ組み立て: 行の変換の定数（records）を持ち、葉には asRead を渡す。
          const made = (module.records ?? []).join('\n');
          writeFileSync(join(out, 'ts', `${name}.results.ts`), `export const leaves = (g: any) => {\n${made}\nreturn g.leaves(${module.asRead ?? '{}'});\n};\nexport const results = (g: any) => {\n${made}\nreturn {\n${(module.bound ?? []).map((b) => `  ${b.name}: ${b.result || '(v: unknown) => v'},`).join('\n')}\n};\n};\n`);
        }
        for (const s of module.skipped ?? []) failed.push(`${name}/${lang}: ${s.name}: ${s.why}`);
        // 生成した源の入口と型（実行役が引数の順と型を引く）。
        copyFileSync(module.from, join(decl, `${name}.${lang}.lowered.ts`));
      } catch (e) {
        failed.push(`${name}/${lang}: ${(e as Error).message}`);
      }
    }
  }
  if (failed.length > 0) console.log(failed.join('\n'));
  console.log(`gen ${dialect}: ${failed.length === 0 ? 'ok' : `${failed.length} failed`}`);
  if (failed.length > 0) process.exitCode = 1;
}

void main();
