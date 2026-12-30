import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DBModel, type GenerateSpec } from '../../src';
import { bc, bcOptions, generateBehaviors, generateModule } from '../../src/scp/emit/generate';

const targets = {
  typescript: ['h.query<Probe>(', '["id"]: bigint', '["label"]: (string | null)', 'row[p0]', 'row[p1]', 'src/scp/leaves.ts', 'const typed = read(', 'function run_selected('],
  go: ['litedbmodel_runtime.Query[Probe](ctx, ', 'Id int64', 'Label *string', 'r.Int(0)', 'r.Text(1)', 'go/litedbmodel_runtime/query.go', 'v, err := read(r)', 'func Selected('],
  rust: ['litedbmodel_runtime::generated::query::<Probe>(', 'pub id: i64', 'pub label: Option<String>', 'r.int(0)', 'r.text(1)', 'rust/litedbmodel_runtime/src/query.rs', '(self.read)(&Reader', 'pub fn selected('],
  python: ['_bc_leaf_query(', 'id: int', 'label: str | None', 'row[p0]', 'row[p1]', 'python/litedbmodel_runtime/leaves.py', 'made = read(', 'def selected('],
  php: ['\\LiteDbModel\\Runtime\\Leaves::query(', 'public int $id', 'public ?string $label', '$row[$p0]', '$row[$p1]', 'php/src/Leaves.php', 'return $read(', 'public static function selected('],
} satisfies Record<GenerateSpec['lang'], string[]>;
const dialects = ['sqlite', 'postgres', 'mysql'] as const;
// 生成は 1 つの DB で流す。DB で替わる事（FR-012-01）は、commit 済みのベンチの生成物を 3 DB 分見る。
const dialect = 'postgres';
const read = (path: string) => readFileSync(path, 'utf8');
const source = resolve('test/scp/contract-model.ts');
const behavior = 'ProbeReads';
const count = (s: string, token: string) => s.split(token).length - 1;

// commit 済みのベンチの生成物の module。先頭が呼び出しを書く file で、残りは行の型と口。
const benchModule = (lang: GenerateSpec['lang'], d: string): string[] => {
  const go = 'go/lm_bench/lm_orm_native/gen/bench' + d;
  return {
    typescript: ['benchmark/crosslang/ts-cell/bench_' + d + '/behaviors.ts'],
    go: [go + '/behaviors.go', go + '/behaviors_rows.go', go + '/models/models.go'],
    rust: ['rust/orm_bench/src/gen/' + d + '/behaviors.rs', 'rust/orm_bench/src/gen/' + d + '.rs'],
    python: ['_behaviors_' + d + '_behaviors', '_behaviors_' + d + '_rows', 'behaviors_' + d].map(n => 'python/orm_bench/' + n + '.py'),
    php: ['/behaviors.php', '/rows.php', '.php'].map(n => 'php/orm_bench/behaviors_' + d + n),
  }[lang];
};
// ベンチの関連の読み（posts の一覧）で、SQL を汎用 query に渡す呼び出し。
const benchQuery: Record<GenerateSpec['lang'], RegExp> = {
  typescript: /h\.query(?:Rows)?<Post>\("(?:\/\*v\*\/)?SELECT /,
  go: /litedbmodel_runtime\.Query(?:Rows)?\[(?:models\.)?Post\]\(ctx, "(?:\/\*v\*\/)?SELECT /,
  rust: /generated::query(?:_rows)?::<(?:super::data::)?Post>\("(?:\/\*v\*\/)?SELECT /,
  python: /_bc_leaf_query(?:_rows)?\("(?:\/\*v\*\/)?SELECT /,
  php: /Leaves::query(?:Rows)?\("(?:\/\*v\*\/)?SELECT /,
};
const extension: Record<GenerateSpec['lang'], string> = {typescript:'ts', go:'go', rust:'rs', python:'py', php:'php'};

/** 生成物が宣言していて、宣言の行の他で使っていない内部の型。 */
const unusedTypes = (s: string) => {
  const declared = Array.from(s.matchAll(/^[ \t]*(?:export[ \t]+)?(?:pub(?:\([^)]*\))?[ \t]+)?(?:final[ \t]+)?(?:(?:type|interface|class|struct)[ \t]+((?:_|F__)\w+)|(_[A-Z]\w*)[ \t]*(?::[ \t]*TypeAlias[ \t]*)?=)/gm), m => m[1] ?? m[2]);
  // 別名の宣言は右辺にも同じ名前を書くので、宣言の行を除いた残りで参照を探す。
  const lines = s.split('\n');
  return [...new Set(declared)].filter(name => {
    const own = new RegExp(`(?:type|interface|class|struct)[ \\t]+${name}\\b|^[ \\t]*${name}[ \\t]*(?::[ \\t]*TypeAlias[ \\t]*)?=`);
    const use = new RegExp(`\\b${name}\\b`);
    return !lines.some(line => !own.test(line) && use.test(line));
  });
};
// NFR-007-01 は TypeScript・Go・Python で未達。残る使わない型の名前を書き、その一覧と違えば（増えても減っても）失敗する。
// 生成器の後の版で無くし、その時に一覧を消す。
const notYet: Partial<Record<GenerateSpec['lang'], { reads: readonly string[]; related: readonly string[] }>> = (() => {
  const go = ['F__ExecOptions', 'F__CastColumns', 'F__CapGuard', 'F__StatementPart', 'F__PartItem'];
  return {
    typescript: { reads: ['_ExecOptions'], related: ['_ExecOptions', '_WrittenKeys'] },
    go: { reads: go, related: [...go, 'F__WrittenKeys', 'F__KeyRead'] },
    python: { reads: ['_ExecOptions'], related: ['_ExecOptions', '_WrittenKeys'] },
  };
})();
const noUnusedTypes = (s: string, known: readonly string[] = []) =>
  check(s, s + '\ntype _Unused = string;', t => unusedTypes(t).sort().join() === [...known].sort().join());

// 破損はメモリ上の写しだけに加え、検査が破損前後を区別できることも確かめる。
function check(s: string, broken: string, accepts: (value: string) => boolean) {
  expect(broken !== s, '破損の対象が見つからない').toBe(true);
  expect(accepts(broken), '破損した写しを受理した').toBe(false);
  expect(accepts(s), '基準版の出力が条件と不一致').toBe(true);
}

// NFR-001-01 の見る範囲は生成したコード。driver の値を実行部が変換する段は含まない。
// @verifies(ts) CR-001-01, CR-020-01, FR-012-01, FR-014-01, NFR-001-01, NFR-004-01, NFR-005-01, NFR-007-01, NFR-009-01
// @verifies(go) CR-001-01, CR-020-01, FR-012-01, FR-014-01, NFR-001-01, NFR-004-01, NFR-005-01, NFR-007-01, NFR-009-01
// @verifies(python) CR-001-01, CR-020-01, FR-012-01, FR-014-01, NFR-001-01, NFR-004-01, NFR-005-01, NFR-007-01, NFR-009-01
// @verifies(php) CR-001-01, CR-020-01, FR-012-01, FR-014-01, NFR-001-01, NFR-004-01, NFR-005-01, NFR-007-01, NFR-009-01
// @verifies(rust) CR-001-01, CR-020-01, FR-012-01, FR-014-01, NFR-001-01, NFR-004-01, NFR-005-01, NFR-007-01, NFR-009-01
describe('要求の生成物の検査', () => {
  for (const lang of Object.keys(targets) as GenerateSpec['lang'][]) {
    describe(lang + ' ' + dialect, () => {
      const [leaf, key, label, idRead, labelRead, runtime, consume, method] = targets[lang];
      // パラメーターは handler がドライバへ渡す時に採番する。
      const sql = 'SELECT * FROM probe_rows WHERE id = ?';
      // BC の出力は関数の終端を宣言と同じ字下げに置く。別の関数の呼び出しは含めない。
      const methods = lang === 'typescript' ? [method, 'async function async_selected('] : [method];
      const bodies = (s: string) => methods.map(start => {
        const begin = s.indexOf(start);
        if (begin === -1) return '';
        const end = s.indexOf(lang === 'python' ? '\n\n' : lang === 'php' ? '\n        }' : '\n}', begin);
        return end < 0 ? '' : s.slice(begin,end);
      });
      let dir: string, out: string, code: string, from: string;
      beforeAll(async () => {
        DBModel.setConfig({driver:'sqlite', database:':memory:'});
        dir = mkdtempSync(resolve('node_modules/probe-'));
        out = join(dir, 'behaviors.' + lang);
        ({from} = await generateModule({source, behavior, lang, dialect, leafImport:resolve('src/scp/leaf-transport.js')}, out));
        code = read(out);
      }, 60000);
      afterAll(() => { if (dir) rmSync(dir, {recursive:true}); });

      it('CR-001-01 BC の直接出力とバイト単位で一致する', async () => {
        const reference = join(dir, 'reference.' + lang);
        await bc(source, ['generate','--from',from,'--behavior',behavior,'--out',reference,...bcOptions(lang)]);
        const expected = read(reference);
        check(code, code.replace('probe_rows', 'broken_rows'), s => s === expected);
      }, 60000);

      it('CR-003-01 BC の check が生成物だけを受理する', async () => {
        const verify = (path: string) => bc(source, ['check','--from',from,'--behavior',behavior,'--out',path,...bcOptions(lang)]);
        const broken = join(dir, 'broken.' + lang);
        writeFileSync(broken, code + '\nextra_layer()\n');
        await verify(out);
        await expect(verify(broken)).rejects.toThrow();
      }, 60000);

      it('CR-016-01 生成コードの問い合わせをライブラリの leaf に限定する', () => {
        check(code, code.replace(leaf, 'driver.query('), s => s.includes(leaf) &&
          !/(?:[.>]|::)(?:query|Query|execute|Execute|prepare|exec)\s*[(<]/.test(s.replaceAll(leaf, '')));
      });

      it('CR-020-01 モデルの主キーと nullable な文字列が生成型に反映される', () => {
        expect(read(source)).toMatch(/@column\.bigint\(.+id\?: bigint;[\s\S]+@column\.text\(\) label\?: string/);
        const compact = code.replace(/\s+/g,' ');
        check(compact, compact.replaceAll(label, 'label: broken'), s => s.includes(key) && s.includes(label));
      });

      it('FR-012-01 生成時に方言を解決し汎用 query に SQL を渡す', () => {
        const fragments = { sqlite:'json_each(?)', postgres:'ANY(?::bigint[])', mysql:'IN (/*[*/?/*]*/)' };
        for (const d of dialects) {
          const bench = read(benchModule(lang, d)[0]);
          check(bench, bench.replaceAll(fragments[d], 'broken'), s =>
            s.split('\n').some(line => benchQuery[lang].test(line) && line.includes(fragments[d]) && line.includes('benchmark_posts')));
        }
        const statement = leaf + JSON.stringify(sql);
        check(code, code.replace(sql, 'SELECT 0'), s => count(s, statement) === (lang === 'typescript' ? 2 : 1)
          && !/\b(?:switch\s*\(\s*dialect|if\s*\(?\s*dialect|match dialect)\b/i.test(s));
      });

      it('FR-014-01 生成メソッドの本体から実行用 leaf を呼ぶ', () => {
        const connected = (s: string) => bodies(s).every(body => count(body,leaf) === 1);
        check(code, code.replace(leaf,'other(') + '\n' + leaf, connected);
      });

      it('NFR-001-01 各フィールドを一度だけ取り出して型付き行を作る', () => {
        const conversion = /\b(?:BigInt|Number|String|int|str|intval|strval|parseInt|int64|float|bool|convert|materializeCell)\(\s*\$?(?:v[01]\b|row\[|r\.(?:int|Int|Text|text)\()|\.to_(?:string|owned)\(\)/;
        const once = (s: string) => count(s,idRead) === 1 && count(s,labelRead) === 1 && !conversion.test(s);
        check(code, code.replace(idRead, 'BigInt(v0) + ' + idRead), once);
        if (lang === 'rust') check(code, code.replace(labelRead, labelRead + '.to_owned()'), once);
      });

      it('NFR-004-01 宣言済みフィールドの位置を実行時に名前で検索しない', () => {
        const lookup = /(?:row|fields|columns|pos)\s*(?:\[["'](?:id|label)["']\]|[.](?:get|indexOf|find|position)\(["'](?:id|label)["'])|\b(?:getattr|Reflect\.get)\(\s*(?:row|model|fields|columns)\s*,|FieldByName\(/;
        check(code, code.replace(idRead,'row["id"]'), s => !lookup.test(s));
        check(code, code.replace(idRead,'getattr(row, "id")'), s => !lookup.test(s));
      });

      it('NFR-005-01 静的な引数と行を汎用値に変換しない', () => {
        const erased = /(?:\[\]any\{|(?:as|:)\s*(?:any|unknown|mixed|Any)\b|\b(?:WireValue|serde_json::Value|any|mixed|interface\{\})(?:\W|$))/;
        const generic = {typescript:'const tmp: unknown = v0;',go:'var tmp any = id',rust:'let tmp: serde_json::Value = id.into();',
          python:'tmp: Any = id',php:'$tmp = (mixed) $id;'}[lang];
        const broken = code.replace(/^.*$/gm, line => line.includes(leaf) ? generic + '\n' + line : line);
        expect(bodies(broken).some(body => body.includes(generic) && erased.test(body))).toBe(true);
        // leaf は引数を汎用の値で受けると宣言しているので、leaf の呼び出しの []any は除く（GEN-17 の例外）。
        for (const body of bodies(code)) {
          expect(body).toContain(leaf);
          const rest = body.split('\n').map(line => line.includes(leaf) ? line.replaceAll('[]any{', '{') : line).join('\n');
          expect(rest.match(erased)?.[0], rest).toBeUndefined();
        }
      });

      it('NFR-007-01 読み取りだけのモジュールに未使用機能を生成しない（TypeScript・Go・Python は未達。残る名前を固定）', () => {
        const unused = /\b(?:write_?sql|write_?returning|run_?sql|run_?in_?transaction|attach_?one|pair_?many|batches|page_?count)\b/i;
        check(code, code + '\nfunction writeReturning() {}', s => !unused.test(s));
        noUnusedTypes(code, notYet[lang]?.reads);
        noUnusedTypes(benchModule(lang, dialect).map(read).join('\n'), notYet[lang]?.related);
      });

      it('NFR-009-01 読み取りの途中で行集合の複製や再直列化をしない', () => {
        const copy = /\b(?:rows|values)\.(?:slice\(\)|copy\(\)|to_vec\(\)|clone\(\)|map\(\s*\(?row\)?\s*=>\s*row\))|\[\.\.\.rows\]|\b(?:array_values|array_merge|list|deepcopy|structuredClone|copy|Array\.from|JSON\.stringify|json_encode)\(\$?rows\)/;
        const leaves = read(runtime);
        expect(leaves).toContain(consume);
        check(code + leaves, code + leaves.replace(consume,'rows.copy(); ' + consume), s => !copy.test(s));
      });
    });
  }

  for (const lang of Object.keys(targets) as GenerateSpec['lang'][]) {
    describe(lang + ' ' + dialect + ' 関連と書き込み', () => {
      let dir: string, code: string;
      beforeAll(async () => {
        DBModel.setConfig({driver:'sqlite', database:':memory:'});
        dir = mkdtempSync(resolve('node_modules/probe-'));
        const out = join(dir, 'behaviors.' + extension[lang]);
        const typesIn = lang === 'go' ? {typesIn:'example.com/app/probe'} : {};
        await generateModule({source, behavior:'ProbeMore', lang, dialect, leafImport:resolve('src/scp/leaf-transport.js'), ...typesIn}, out);
        // 関連のある行の型は、本体と別の file に出るので、出力の全部を 1 つにして照らす。
        code = readdirSync(dir, {recursive:true, withFileTypes:true}).filter(e => e.isFile()).map(e => read(join(e.parentPath, e.name))).join('\n');
      }, 60000);
      afterAll(() => { if (dir) rmSync(dir, {recursive:true}); });

      // TypeScript の呼び出しは、生成した module の外の結び付けのファイルを通る。
      if (lang === 'typescript') it('NFR-004-01 キーを返す書き込みで、モデルを名前で引かない', async () => {
        const bound = join(dir, 'bound.ts');
        await generateBehaviors({source, behavior:'ProbeMore', lang, dialect, out:bound, leafImport:resolve('src/scp/leaf-transport.js')});
        const binding = read(bound);
        // 要求は実行の時の引き直しを禁じる。module の読み込みの時の 1 回（先頭の定数に持つ）は数えず、呼び出しのたびの参照は 0。
        const perCall = (s: string) => s.split('\n').filter(l => /\bg\.keys\(/.test(l) && !/^const \w+ = g\.keys\("\w+"\);$/.test(l));
        check(binding, binding + '\n  const k = g.keys("ProbeModel");', s => perCall(s).length === 0);
      }, 60000);

      it('NFR-007-01 使わない型を生成しない（TypeScript・Go・Python は未達。残る名前を固定）', () => {
        noUnusedTypes(code, notYet[lang]?.related);
      });

      it('NFR-009-01 関連の読みで、組の一覧を途中に作らない', () => {
        const pairs = /\b(?:PairMany|PairOne|pair_many|pair_one|pairMany|pairOne|_Pair)\b/;
        check(code, code + '\nPairMany', s => !pairs.test(s));
      });
    });
  }
});
