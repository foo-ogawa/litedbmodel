/**
 * litedbmodel v2 SCP — what a DECLARATION gives as a function: a relation's `where` and `order`, a model's `filter`.
 *
 * The emitter writes its values into the statement, so each value must be written in the declaration
 * itself. The function is read as source text next to what it gave: a value that text does not
 * show (a variable, a property, a call) is rejected by name, and nothing is emitted.
 */

import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type * as TS from 'typescript';
import { isColumn, isOrCond, isOrderColumn, SKIP, type Conds } from '../../Column';
import { DBExists, DBParentRef, DBSubquery, type ColumnRef } from '../../DBValues';
import { isAnySqlFragment } from '../../SqlFragment';
import { getColumnMeta } from '../../decorators';
import type { ModelClassLike } from '../decorator-adapter';

/** The library's value helpers: a call of one is written out when its arguments are. */
const HELPERS = new Set(['dbNull', 'dbNotNull', 'dbTrue', 'dbFalse', 'dbNow', 'dbIn', 'dbDynamic', 'dbRaw', 'dbImmediate', 'dbCast', 'dbUuid', 'dbCastIn', 'dbUuidIn', 'dbTupleIn', 'BigInt']);

const SUBQUERIES = new Set(['inSubquery', 'notInSubquery', 'exists', 'notExists']);

/** What to write instead, by the option that is rejected. */
const INSTEAD = {
  order: () => 'Write the order itself there.',
  where: (model: string) => `Write the value itself there ('live' for STATUS.live), or take the condition out of the relation, and read ${model} by an endpoint of its own, with the condition as a 'where' with a 'param'.`,
  filter: (model: string) =>
    `Write the value itself there ('live' for STATUS.live), or take the condition out of the filter, and give it to each endpoint of ${model} as a 'where' with a 'param' (updateMany and deleteMany have no 'where': declare an update or a delete).`,
} as const;

/** The compiler `bc generate --from` needs as well, of the application that generates. */
let compiler: typeof TS | undefined;
function typescript(): typeof TS {
  for (const from of [process.cwd(), dirname(resolve(process.argv[1] ?? '.'))]) {
    if (compiler !== undefined) return compiler;
    try {
      compiler = createRequire(resolve(from, 'package.json'))('typescript') as typeof TS;
    } catch (e) {
      if ((e as { code?: unknown }).code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  if (compiler === undefined) throw new Error(`emit: 'typescript' is not found from '${process.cwd()}'. 'bc generate' needs it too: install it (npm install --save-dev typescript), and generate in the folder of the application.`);
  return compiler;
}

/**
 * @param what The option of the declaration.
 * @param declared The function of the declaration.
 * @param given What it gives.
 * @param model The model its columns are of.
 * @param at What names the declaration in the error.
 * @throws When a value of it is not written in the function.
 */
export function assertWritten(what: keyof typeof INSTEAD, declared: () => unknown, given: unknown, model: ModelClassLike, at: string): void {
  const ts = typescript();

  const reject = (value: string): never => {
    throw new Error(`emit: ${at}: ${value} is not written in the declaration itself, and the generated statement would keep the one it has now. ${INSTEAD[what](model.name)}`);
  };
  const quoted = (e: TS.Node): string => `'${e.getText().replace(/\s+/g, ' ').slice(0, 80)}'`;

  const bare = (e: TS.Expression): TS.Expression => {
    // `(0, lib.dbNull)()`: how a compiled module calls what it imports.
    while (ts.isParenthesizedExpression(e) || (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken && ts.isNumericLiteral(e.left))) e = ts.isParenthesizedExpression(e) ? e.expression : e.right;
    return e;
  };
  /** `Post.id`, `models_1.Post.id`, `this.id` of a static getter. */
  const isName = (e: TS.Expression): boolean => ts.isIdentifier(e) || e.kind === ts.SyntaxKind.ThisKeyword || (ts.isPropertyAccessExpression(e) && isName(bare(e.expression)));
  const lastName = (e: TS.Expression): string => (ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : '');
  /** The name of what `e` calls, by a name. */
  const called = (e: TS.Expression): string => (ts.isCallExpression(e) && isName(bare(e.expression)) ? lastName(bare(e.expression)) : '');

  const columns: [string, { columnName: string }][] = [...(getColumnMeta(model) ?? [])];
  /** Is it the name of the column it gave, and not one that holds a column? */
  const isColumnName = (e: TS.Expression, column: string | ColumnRef): boolean => {
    const { columnName, propertyName } = typeof column === 'string' ? { columnName: column, propertyName: undefined } : (column as ColumnRef & { propertyName?: string });
    const name = lastName(e);
    return ts.isPropertyAccessExpression(e) && isName(e) && (name === columnName || name === propertyName || columns.some(([property, c]) => property === name && c.columnName === columnName));
  };

  const isWritten = (value: TS.Expression): boolean => {
    const e = bare(value);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isNumericLiteral(e) || ts.isBigIntLiteral(e)) return true;
    if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind) || (ts.isIdentifier(e) && e.text === 'undefined')) return true;
    if (ts.isPrefixUnaryExpression(e)) return isWritten(e.operand);
    if (ts.isVoidExpression(e)) return isWritten(e.expression);
    if (ts.isBinaryExpression(e)) return e.operatorToken.kind === ts.SyntaxKind.PlusToken && isWritten(e.left) && isWritten(e.right);
    if (ts.isArrayLiteralExpression(e)) return e.elements.every(isWritten);
    if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && isWritten(p.initializer));
    if (ts.isNewExpression(e)) return lastName(bare(e.expression)) === 'Date' && (e.arguments?.length ?? 0) > 0 && e.arguments!.every(isWritten);
    return ts.isCallExpression(e) && HELPERS.has(called(e)) && e.arguments.every(isWritten);
  };

  /**
   * A text with holes. `text` is what it gave: a hole is a value that is written, or a column or a table by its own name (a
   * model's is written like a class: `Post`).
   */
  const template = (t: TS.TemplateLiteral, text: string, tagged: boolean): void => {
    if (ts.isNoSubstitutionTemplateLiteral(t)) return;
    const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = new RegExp(`^${escaped(t.head.text)}${t.templateSpans.map((s) => `([\\s\\S]*?)${escaped(s.literal.text)}`).join('')}$`).exec(text) ?? [];
    t.templateSpans.forEach(({ expression }, i) => {
      const e = bare(expression);
      const [, table, column] = /^(?:(.*)\.)?([^.]*)$/.exec(found[i + 1] ?? '') ?? [];
      if (isWritten(e) || (column !== undefined && table === undefined && isColumnName(e, column))) return;
      const isTable = /^[\w.]+$/.test(found[i + 1] ?? '') && found[i + 1] !== 'NULL' && !columns.some(([, c]) => c.columnName === found[i + 1]);
      if (isName(e) && isTable && (lastName(e) === 'TABLE_NAME' || (tagged && /^[A-Z]\w*[a-z]/.test(lastName(e))))) return;
      const [of] = ts.isCallExpression(e) && e.arguments.length === 1 ? e.arguments : [];
      const name = called(e);
      if (of !== undefined && ((name === 'raw' && isWritten(of)) || ((name === 'ref' || name === 'parentRef') && column !== undefined && isColumnName(bare(of), column)))) return;
      reject(quoted(expression));
    });
  };

  const list = (written: TS.Expression, conds: Conds): void => {
    const e = bare(written);
    if (!ts.isArrayLiteralExpression(e) || e.elements.length !== conds.length) return reject(quoted(e));
    e.elements.forEach((x, i) => condition(bare(x), conds[i]));
  };
  const condition = (e: TS.Expression, cond: Conds[number]): void => {
    if (cond === SKIP && lastName(e) === 'SKIP') return;
    if (isOrCond(cond) && ts.isCallExpression(e) && called(e) === 'or' && e.arguments.length === cond.conditions.length) {
      return e.arguments.forEach((group, i) => list(group, cond.conditions[i] as Conds));
    }
    if (isAnySqlFragment(cond) && ts.isTaggedTemplateExpression(e)) return template(e.template, cond.sql, true);
    if (Array.isArray(cond) && (cond[1] instanceof DBSubquery || cond[1] instanceof DBExists) && ts.isCallExpression(e) && SUBQUERIES.has(called(e))) return subquery(e, cond[1]);
    if (!Array.isArray(cond) || !ts.isArrayLiteralExpression(e) || e.elements.length !== cond.length) return reject(quoted(e));
    key(bare(e.elements[0]), cond[0]);
    if (e.elements.length > 1 && !isWritten(e.elements[1])) reject(quoted(e.elements[1]));
  };
  const key = (e: TS.Expression, column: unknown): void => {
    if (isColumn(column) && isColumnName(e, column)) return;
    if (Array.isArray(column) && ts.isArrayLiteralExpression(e) && e.elements.length === column.length) return e.elements.forEach((x, i) => key(bare(x), column[i]));
    if (isAnySqlFragment(column) && ts.isTaggedTemplateExpression(e)) return template(e.template, column.sql, true);
    if (typeof column === 'string' && ts.isTemplateExpression(e)) return template(e, column, false);
    if (!isWritten(e)) reject(quoted(e));
  };

  /** `Post.inSubquery([[Post.id, Note.post_id]], [[Note.kind, 'x']])`, `Post.exists([[Note.post_id, parentRef(Post.id)]])`. */
  const subquery = (e: TS.CallExpression, of: DBSubquery | DBExists): void => {
    const pairsOf = (x: TS.Expression | undefined): [TS.Expression, TS.Expression][] => {
      if (x === undefined) return [];
      const all = bare(x);
      if (!ts.isArrayLiteralExpression(all)) return reject(quoted(all));
      return all.elements.map((p) => {
        const pair = bare(p);
        return ts.isArrayLiteralExpression(pair) && pair.elements.length === 2 ? [bare(pair.elements[0]), bare(pair.elements[1])] : reject(quoted(pair));
      });
    };
    const named = (x: TS.Expression, column: ColumnRef | undefined): void => void ((column !== undefined && isColumnName(x, column)) || reject(quoted(x)));
    const args = [...e.arguments];
    if (of instanceof DBSubquery) {
      const keys = args.shift();
      const one = keys === undefined ? undefined : bare(keys);
      const isOne = one !== undefined && ts.isArrayLiteralExpression(one) && one.elements.length === 2 && !ts.isArrayLiteralExpression(bare(one.elements[0]));
      const pairs = isOne ? [[bare(one.elements[0]), bare(one.elements[1])] as [TS.Expression, TS.Expression]] : pairsOf(keys);
      if (pairs.length !== of.parentColumns.length) reject(quoted(e));
      pairs.forEach(([parent, target], i) => (named(parent, of.parentColumns[i]), named(target, of.selectColumns[i])));
    }
    // A condition that is left out is in none of the conditions the subquery has.
    const conditions = pairsOf(args[0]).filter(([, value]) => lastName(value) !== 'SKIP');
    if (conditions.length !== of.conditions.length) reject(quoted(e));
    conditions.forEach(([column, value], i) => {
      const { column: ref, value: bound } = of.conditions[i];
      named(column, ref);
      if (bound instanceof DBParentRef && ts.isCallExpression(value) && called(value) === 'parentRef' && value.arguments.length === 1) named(bare(value.arguments[0]), bound);
      else if (!isWritten(value)) reject(quoted(value));
    });
  };

  /** `Post.id.desc()`, or a list of them. */
  const order = (e: TS.Expression, given: unknown): void => {
    if (Array.isArray(given) && ts.isArrayLiteralExpression(e) && e.elements.length === given.length) return e.elements.forEach((x, i) => order(bare(x), given[i]));
    if (typeof given === 'string' && ts.isTemplateExpression(e)) return template(e, given, false);
    if (isWritten(e)) return;
    const of = ts.isCallExpression(e) && e.arguments.length === 0 ? bare(e.expression) : undefined;
    if (!isOrderColumn(given) || of === undefined || !ts.isPropertyAccessExpression(of) || !/^(asc|desc)(Nulls(First|Last))?$/.test(of.name.text) || !isColumnName(bare(of.expression), given.columnName)) reject(quoted(e));
  };

  // A function is an expression as it is, and a method or a getter is one in an object.
  const text = String(declared);
  const source = [`(${text})`, `({${text}})`]
    .map((s) => ts.createSourceFile('declared.js', s, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS))
    .find((s) => (s as unknown as { parseDiagnostics: readonly unknown[] }).parseDiagnostics.length === 0);
  const find = (n: TS.Node): TS.FunctionLikeDeclaration | undefined => (ts.isFunctionLike(n) ? (n as TS.FunctionLikeDeclaration) : ts.forEachChild(n, find));
  const body = source === undefined ? undefined : find(source)?.body;
  const only = body !== undefined && ts.isBlock(body) ? (body.statements.length === 1 && ts.isReturnStatement(body.statements[0]) ? body.statements[0].expression : undefined) : (body as TS.Expression | undefined);
  if (only === undefined) return reject(`a function that is not one 'return'`);
  if (what === 'order') order(bare(only), given);
  else if ((given !== undefined && given !== null) || !isWritten(only)) list(only, given as Conds);
}
