/**
 * 文の行き先を確かめるための 4 つの DB と、利用者が手で書いた入口。
 *
 * 4 つの DB に同じ名前の表を置き、どこに行が入ったかを数える。名前の印（`dr` など）は、どこから読んだかを示す。
 */
import { DirectLeaves } from '../../src/scp/emit/direct';
import type { Dialect, Expect, Step, Value } from './model';
import { query, sql, value } from './model';
import { sqlTypeToBcScalar } from '../../src/scp/coltype';
import { plainOf } from './values';

/** 既定の読み取り用・書き込み用、main の読み取り用・書き込み用。 */
export const SITES = ['dr', 'dw', 'mr', 'mw'] as const;
export type Site = (typeof SITES)[number];
/** DB の名前: PostgreSQL は schema、MySQL は database、SQLite は attach した時の名前。 */
export const siteName = (d: Dialect, s: Site): string => (d === 'mysql' ? `scp_confm_${s}` : `confm_${s}`);

const TABLE = 'confm_routes';
const COLUMNS = '(id INT PRIMARY KEY, name VARCHAR(40))';
export const createSites = (d: Dialect): string[] => (d === 'sqlite' ? [] : SITES.flatMap((s) => [`CREATE ${d === 'mysql' ? 'DATABASE' : 'SCHEMA'} ${siteName(d, s)}`, `CREATE TABLE ${siteName(d, s)}.${TABLE} ${COLUMNS}`]));
export const dropSites = (d: Dialect): string[] => (d === 'sqlite' ? [] : SITES.map((s) => (d === 'mysql' ? `DROP DATABASE IF EXISTS ${siteName(d, s)}` : `DROP SCHEMA IF EXISTS ${siteName(d, s)} CASCADE`)));
/** SQLite の 1 つの DB のファイルに作る表。 */
export const SQLITE_SITE = `CREATE TABLE IF NOT EXISTS ${TABLE} ${COLUMNS}`;

/** 4 つの DB を、印の 1 行だけに戻す。 */
export const resetSites = (d: Dialect): Step[] => SITES.flatMap((s) => [sql(`DELETE FROM ${siteName(d, s)}.${TABLE}`), sql(`INSERT INTO ${siteName(d, s)}.${TABLE} (id, name) VALUES (0, '${s}')`)]);
/** それぞれの DB の行の数（印の 1 行を除く）と、印の行の名前。 */
export function landed(d: Dialect, rows: Partial<Record<Site, number>>, names: Partial<Record<Site, string>> = {}): Step {
  const text = (e: string): string => `CAST(${e} AS ${d === 'mysql' ? 'CHAR' : 'TEXT'})`;
  const cells = SITES.flatMap((s) => [`(SELECT ${text('COUNT(*) - 1')} FROM ${siteName(d, s)}.${TABLE}) AS n_${s}`, `(SELECT ${text('name')} FROM ${siteName(d, s)}.${TABLE} WHERE id = 0) AS at_${s}`]);
  return query(`SELECT ${cells.join(', ')}`, [Object.fromEntries(SITES.flatMap((s): [string, Value][] => [[`n_${s}`, String(rows[s] ?? 0)], [`at_${s}`, names[s] ?? s]]))]);
}

// ── 手で書いた入口 ──
interface Hand { readonly write: boolean; readonly db: string | null; readonly name: string; readonly params: readonly { name: string; type: string }[]; readonly returnType: string; readonly body: string; readonly site: string }
const ID_NAME = [{ name: 'id', type: 'Int' }, { name: 'name', type: 'string' }];
const ID_GRP = [{ name: 'id', type: 'Int' }, { name: 'grp', type: 'Int' }];
const HAND_COLUMNS = [{ name: 'id', sqlType: 'INT NOT NULL' }, { name: 'name', sqlType: 'TEXT' }];

/** 列の型の値を、手で書いた宣言に書く時の型。 */
const handType = (declared: string): string => `${{ int: 'Int', float: 'Float', string: 'string', bool: 'boolean', null: 'null' }[sqlTypeToBcScalar(declared)]} | null`;

export function handWritten(d: Dialect): readonly Hand[] {
  return declared(d).entries;
}
/** 入口と、その文の宣言（生成器と同じ物を使う）。 */
function declared(d: Dialect): { readonly entries: readonly Hand[]; readonly leaves: DirectLeaves } {
  const leaves = new DirectLeaves(d);
  const cells = plainOf(d);
  /** `write` を書いた文は書き込み用へ、書かない文は読み取り用へ行く。`db` は、名前付きの DB。 */
  const hand = (name: string, row: 'HandRow' | 'HandValuesRow' | 'HandSummary', text: string, params: Hand['params'], order: readonly string[], write: boolean | null = null, db: string | null = null): Hand => {
    const values = order.map((o) => ({ expr: o, type: params.find((p) => p.name === o)!.type }));
    const statement = { sql: text, values, ...(db === null ? {} : { db }), ...(write === null ? {} : { write: { returning: write } }) };
    const { call, site } = row === 'HandSummary' ? leaves.summary(name, statement, row) : leaves.rows(name, statement, { type: row, count: 'many', columns: row === 'HandRow' ? HAND_COLUMNS : [HAND_COLUMNS[0], ...cells.map((t) => ({ name: t.name, sqlType: t.declared }))] });
    return { name, params, write: write !== null, db, returnType: row === 'HandSummary' ? row : `${row}[]`, body: `return ${call};`, site };
  };
  // MySQL の RETURNING は、主キーを文の終わりの注記で伝える。
  const back = ` RETURNING id, name${d === 'mysql' ? ' /*scp:pk=id;ai=*/' : ''}`;
  const insert = `INSERT INTO ${TABLE} (id, name) VALUES (?, ?)`;
  const withFirst = d === 'mysql'
    ? `WITH picked AS (SELECT 0 AS id) UPDATE ${TABLE} JOIN picked ON ${TABLE}.id = picked.id SET ${TABLE}.name = ?`
    : `WITH given AS (SELECT ${d === 'postgres' ? 'CAST(? AS INT) AS id, CAST(? AS TEXT) AS name' : '? AS id, ? AS name'}) INSERT INTO ${TABLE} (id, name) SELECT id, name FROM given WHERE true`;
  const both = ['id', 'name'];
  const entries = [
    hand('handRead', 'HandRow', `SELECT id, name FROM ${TABLE} WHERE id = ?`, [ID_NAME[0]], ['id']),
    hand('handReadMain', 'HandRow', `SELECT id, name FROM ${TABLE} WHERE id = ?`, [ID_NAME[0]], ['id'], null, 'main'),
    hand('handInsert', 'HandSummary', insert, ID_NAME, both, false),
    hand('handInsertBack', 'HandRow', insert + back, ID_NAME, both, true),
    hand('handUpdate', 'HandSummary', `UPDATE ${TABLE} SET name = ? WHERE id = ?`, ID_NAME, ['name', 'id'], false),
    hand('handUpdateBack', 'HandRow', `UPDATE ${TABLE} SET name = ? WHERE id = ?${back}`, ID_NAME, ['name', 'id'], true),
    hand('handDelete', 'HandSummary', `DELETE FROM ${TABLE} WHERE id = ?`, [ID_NAME[0]], ['id'], false),
    hand('handDeleteBack', 'HandRow', `DELETE FROM ${TABLE} WHERE id = ?${back}`, [ID_NAME[0]], ['id'], true),
    hand('handWith', 'HandSummary', withFirst, d === 'mysql' ? [ID_NAME[1]] : ID_NAME, d === 'mysql' ? ['name'] : both, false),
    hand('handInsertMain', 'HandSummary', insert, ID_NAME, both, false, 'main'),
    hand('handInsertMainBack', 'HandRow', insert + back, ID_NAME, both, true, 'main'),
    // 番号が順でない引数。2 つとも整数なので、取り違えてもエラーにならない。
    ...(d !== 'postgres' ? [] : [
      hand('handNumbered', 'HandRow', 'SELECT id, name FROM confm_items WHERE grp = $2 AND id = $1', ID_GRP, ['id', 'grp']),
      hand('handNumberedSet', 'HandSummary', 'UPDATE confm_items SET grp = $2 WHERE id = $1 AND qty > $1', ID_GRP, ['id', 'grp'], false),
    ]),
    hand('handInsertUnmarked', 'HandRow', `${insert}${d === 'mysql' ? '' : ' RETURNING id, name'}`, ID_NAME, both),
    // 全部の型の値を、1 つの文で書いて読む。
    hand('handValues', 'HandValuesRow', `SELECT id, ${cells.map((t) => t.name).join(', ')} FROM confm_values WHERE k = ? ORDER BY id`, [{ name: 'k', type: 'Int' }], ['k']),
    hand('handValuesInsert', 'HandSummary', `INSERT INTO confm_values (id, k, ${cells.map((t) => t.name).join(', ')}) VALUES (?, ?${', ?'.repeat(cells.length)})`, [ID_NAME[0], { name: 'k', type: 'Int' }, ...cells.map((t) => ({ name: t.name, type: handType(t.declared) }))], ['id', 'k', ...cells.map((t) => t.name)], false),
  ];
  return { entries, leaves };
}
/** 生成器が作った源に、手で書いた入口を足す。 */
export function withHandWritten(source: string, d: Dialect): string {
  const { entries, leaves } = declared(d);
  const at = source.lastIndexOf('}');
  const methods = entries.map((h) => `  @behavior({ nativeCalls: { return: ${h.site} } }) static async ${h.name}(${h.params.map((p) => `${p.name}: ${p.type}`).join(', ')}): Promise<${h.returnType}> {\n    ${h.body}\n  }\n`).join('');
  return `${source.slice(0, at)}${methods}}\ninterface HandRow { id: Int; name: string | null }\ninterface HandSummary { changes: Int; lastInsertRowid: Int }\ninterface HandValuesRow { id: Int; ${plainOf(d).map((t) => `${t.name}: ${handType(t.declared)}`).join('; ')} }\n`
    .replace('class Statements {\n', () => `${leaves.render().replace(/\}$/, '')}\n`);
}

/** 手で書いた、行を返さない入口が返す物。行を返す入口は、件数で形が変わらず、いつも一覧。 */
export const summary = (changes: number): Expect => value({ changes: BigInt(changes) });
