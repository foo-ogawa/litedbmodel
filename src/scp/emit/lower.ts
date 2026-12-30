/**
 * litedbmodel v2 SCP — `@behavior` methods written with `User.find` / `create` / … → the module `bc generate` reads.
 *
 * ```
 * @behavior static async findByEmail(email: string) { return await User.findOne([[User.email, email]]); }
 *    ↓  lowerBehaviors — reads the SOURCE with the TypeScript compiler; the method is not run
 * @behavior static findByEmail(email: string): User | null { … Db.executeSQL("SELECT …", [email], …) … }
 *    ↓  bc generate --from
 * go / rust / python / php / typescript
 * ```
 *
 * The method is read, not recorded: running it once with stand-in arguments would take one side of every `?:`, and leave
 * the other out of the generated code without a word.
 *
 * A call of the library ({@link EmitContext}) is replaced by the statement it runs. Its arguments are evaluated: `User.id`,
 * `sql`, `User.or(…)`, `parentRef(…)` are the library's own, called here, and an argument of the method is a {@link Dyn}
 * they take as a value. So the SQL is built where `DBModel` builds it. The expressions around the calls are carried over as
 * written; which of them the other languages have is for `bc` to say.
 *
 * What has no form in the generated code fails, all places at once, each with its file, line and what to write instead.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as TS from 'typescript';
import { DBModel } from '../../DBModel';
import { columnIn, conditionOn, conditionsIn, isColumn, isOrCond, SKIP, type Column, type Conds, type OrCond } from '../../Column';
import { isAnySqlFragment, sql } from '../../SqlFragment';
import { getColumnMeta } from '../../decorators';
import { dbDynamic, dbFalse, dbImmediate, dbIn, dbNotNull, dbNow, dbNull, dbRaw, DBToken, dbTrue, NotAValue, parentRef, dbCast, dbCastIn, dbUuid, dbUuidIn, typeHoldsList } from '../../DBValues';
import { checkValue } from '../../value-types';
import type { LimitConfig } from '../../types';
import type { DialectName } from '../dialect';
import { declaredClass, EmitContext, isPrimaryKey, TRANSACTION_OPTIONS, type BatchRows, type Keys, type LaterRow, type Model, type Relations, type SelectArgs, type TargetLanguage } from './emitter';
import { ABSENT, COLUMN_LAST, GIVEN } from '../makesql/json-array';
import { Dyn, elementOf, expr, nonNull, Optional, orNull, type Expr, type PType, type RowType } from './value';
import { SubqueryWithOptional, withOptional } from './subquery';
import { allSaid, saidBy, says, STATICS, type Said } from '../said';
import { Unsupported } from '../unsupported';

// @implements GEN-1, GEN-10
export interface LowerSpec {
  /** The path of the TypeScript file that declares the class. */
  readonly source: string;
  /** The class, whose `@behavior static` methods are read. */
  readonly behavior: string;
  /** The database the generated code runs on. */
  readonly dialect: DialectName;
  /** The language the module is generated for. Default `typescript`. */
  readonly language?: TargetLanguage;
  /** Where the module imports `Db` from, as seen from its own file. Default `litedbmodel/scp`. */
  readonly leafImport?: string;
  /** The limit the application gives `DBModel.setConfig`: it is part of the generated statements. Default: what the models have now. */
  readonly findHardLimit?: number | null;
  /** The same, for a `hasMany` relation without a `hardLimit` of its own. */
  readonly hasManyHardLimit?: number | null;
}

/** The module `bc generate --from` reads, for the methods of one class. */
// @implements GEN-1
export async function lowerBehaviors(spec: LowerSpec): Promise<{ readonly source: string }> {
  const { source } = await lowerModule(spec);
  return { source };
}

/** What the application's own class is told of a generated method ({@link import('../../behaviors').bindBehaviors}). */
// @implements GEN-8
export interface Bound {
  readonly name: string;
  /** `(id, name) => run.rename({ id, name })`: the call of the generated method. */
  readonly run: string;
  /** `(a0) => a0 === undefined`: does a call give no value where the type of the argument has none? Absent when every type does. */
  readonly asWritten?: string;
  /** `(v) => g.rows(UserModel, v)`: what it gives, as the method gives it. */
  readonly result: string;
}

/** A model, the row limits it was read with, and the module that exports it, when one does. */
// @implements GEN-8
export interface ReadModel {
  readonly model: Model;
  readonly limits: LimitConfig;
  readonly from?: { readonly module: string; readonly name: string };
}

// @implements GEN-1, GEN-8, GEN-9
export interface LoweredModule {
  readonly source: string;
  /** The names of the types the application meets. */
  readonly types: readonly string[];
  readonly bound: readonly Bound[];
  /** The methods left as they are, and why. */
  readonly skipped: readonly { readonly name: string; readonly why: string }[];
  /** `const User = g.record("UserModel", …);`: what {@link Bound.result} names. */
  readonly records: readonly string[];
  /** `{ User }`: the types whose rows are made into models as they are read, for `g.leaves`. */
  readonly asRead: string;
  /** The models the statements depend on. */
  readonly models: readonly ReadModel[];
  /** What their declarations say with a value that may change, by {@link saidBy}: no statement has it. */
  readonly changing: readonly string[];
  /** The module with the types of the rows, which `source` imports from {@link ROWS}: absent when no row has a relation. */
  readonly rowTypes?: string;
  /** The rows the application meets, of a language whose rows read their relations when they are used. */
  readonly rows: readonly LaterRow[];
  /** The relations they have no method for, by `User.posts`, and why. */
  readonly notRead: ReadonlyMap<string, string>;
}

/**
 * {@link lowerBehaviors}, with what its callers need to know of the result.
 *
 * @param models The generated code gives rows, and the caller makes the models: a method that cannot be generated is
 *   left out, for the application to go on with its own.
 */
// @implements GEN-1, GEN-9, GEN-10
export async function lowerModule(spec: LowerSpec, models = false): Promise<LoweredModule> {
  const ts = await compiler();
  const file = resolvePath(spec.source);
  const program = programOf(ts, file);
  const source = program.getSourceFile(file);
  if (source === undefined) throw new Error(`lowerBehaviors: cannot read '${file}'`);
  const decl = source.statements.find((s): s is TS.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === spec.behavior);
  if (decl === undefined) throw new Error(`lowerBehaviors: '${file}' declares no class '${spec.behavior}'`);
  const methods = decl.members.filter((m): m is TS.MethodDeclaration => ts.isMethodDeclaration(m) && isBehavior(ts, m));
  if (methods.length === 0) throw new Error(`lowerBehaviors: class '${spec.behavior}' has no @behavior method`);

  const values = new ModuleValues(ts, program);
  await values.load(methods);
  const emit = new EmitContext({ behavior: spec.behavior, dialect: spec.dialect, language: spec.language ?? 'typescript', leafImport: spec.leafImport ?? 'litedbmodel/scp', databaseOf: (name) => values.databaseOf(name), notNull: (name, property) => values.notNull(name, property), holds: (name, property) => values.holds(name, property), keeps: (model, what) => reader.keeps(model, what), stays: (model, what) => reader.stays(model, what), models });
  let reader!: MethodReader;
  const bound: Bound[] = [];
  const skipped: { name: string; why: string }[] = [];
  const failures: string[] = [];
  const limits = DBModel.getLimitConfig();
  const { findHardLimit = limits.findHardLimit, hasManyHardLimit = limits.hasManyHardLimit } = spec;
  DBModel.setLimitConfig({ findHardLimit, hasManyHardLimit });
  let read: LoweredModule['models'] = [];
  let changing: LoweredModule['changing'] = [];
  try {
    for (const m of methods) {
      try {
        reader = new MethodReader(ts, program.getTypeChecker(), values, emit, m, spec.behavior);
        bound.push(reader.read());
      } catch (e) {
        if (!(e instanceof Failures)) throw new Error(`lowerBehaviors: ${spec.behavior}.${m.name.getText()}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        if (!models) {
          failures.push(...e.places);
          continue;
        }
        const name = m.name.getText();
        emit.drop(name);
        skipped.push(...e.places.map((why) => ({ name, why })));
      }
    }
    const used = [...new Set([...emit.used].map(declaredClass))].map((model) => ({ model, limits: (model as unknown as typeof DBModel).getLimitConfig() }));
    changing = models ? used.flatMap(({ model }) => reader.changing(model)) : [];
    read = models ? await Promise.all(used.map(async (m) => ({ ...m, from: await values.exportOf(m.model) }))) : used;
  } finally {
    DBModel.setLimitConfig(limits);
  }
  if (bound.length === 0) failures.push(...skipped.map((s) => s.why));
  if (failures.length > 0) throw new Error(`lowerBehaviors: ${failures.length} place(s) cannot be generated\n${failures.map((f) => `  ${f}`).join('\n')}`);
  const rows = emit.readsLater ? emit.relationReads() : [];
  return { ...emit.render(rows), rows, notRead: emit.notRead, types: emit.types(), bound, skipped, ...emit.recorded(), models: read, changing };
}

/** The compiler of TypeScript. From version 7, `typescript` has none for a program to call, and `@typescript/typescript6` has it. */
// @implements GEN-1
export async function compiler(load: (name: string) => Promise<unknown> = (name) => import(/* @vite-ignore */ name)): Promise<typeof TS> {
  const found: string[] = [];
  for (const name of ['typescript', '@typescript/typescript6']) {
    const module = (await load(name).catch((e: { code?: unknown; message?: unknown }) => {
      if (String(e.code).endsWith('MODULE_NOT_FOUND') && String(e.message).includes(name)) return undefined;
      throw e;
    })) as { default?: typeof TS } | undefined;
    if (module === undefined) continue;
    const ts = module.default ?? (module as typeof TS);
    if (typeof ts.createProgram === 'function') return ts;
    found.push(`${name} ${ts.version}`);
  }
  throw new Error(
    `generateBehaviors needs the compiler API of TypeScript 5 or 6 (found: ${found.join(', ') || 'none'}). ` +
      'Install it with "npm install --save-dev typescript@6", or keep TypeScript 7 and add "npm install --save-dev @typescript/typescript6".',
  );
}

/** What a constant is written as; in `as const`, an object in it is `readonly` too. */
// @implements GEN-19-1
interface Held {
  readonly e: TS.Expression;
  readonly readonly: boolean;
}

/** What cannot be generated in one method. */
// @implements GEN-1
class Failures extends Error {
  // @implements GEN-1
  constructor(readonly places: readonly string[]) {
    super(places.join('\n'));
  }
}

/** A value that may be another at another call: it is told wherever it is met. */
// @implements GEN-19-1
class Changing extends Failures {}

// @implements GEN-1
const programs = new Map<string, TS.Program>();

// @implements GEN-1
function programOf(ts: typeof TS, file: string): TS.Program {
  const found = ts.findConfigFile(dirname(file), existsSync);
  const config = found === undefined ? {} : (ts.readConfigFile(found, (p) => ts.sys.readFile(p)).config as { compilerOptions?: object });
  const { options } = found === undefined ? { options: {} } : ts.parseJsonConfigFileContent(config, ts.sys, dirname(found));
  const program = ts.createProgram([file], { ...options, noEmit: true, strictNullChecks: true }, undefined, programs.get(file));
  programs.set(file, program);
  return program;
}

// @implements GEN-1
function isBehavior(ts: typeof TS, m: TS.MethodDeclaration): boolean {
  return (ts.getDecorators(m) ?? []).some((d) => {
    const e = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
    return ts.isIdentifier(e) && e.text === 'behavior';
  });
}

// @implements REL-2
const RELATIONS = new Set(['hasMany', 'belongsTo', 'hasOne']);

/** The arguments of the decorators of `of` that `names` has. */
// @implements GEN-19-1
function decorated(ts: typeof TS, of: TS.ClassDeclaration | TS.ClassElement, names: ReadonlySet<string>): readonly TS.Expression[] {
  return (ts.canHaveDecorators(of) ? (ts.getDecorators(of) ?? []) : []).flatMap(({ expression: e }) => {
    if (!ts.isCallExpression(e)) return [];
    const name = ts.isPropertyAccessExpression(e.expression) ? e.expression.name : e.expression;
    return names.has(name.getText()) ? [...e.arguments] : [];
  });
}

// @implements GEN-19-1
const MODEL = new Set(['model']);

/** Everything a class says of its statements. */
// @implements GEN-19-1
function saysOf(ts: typeof TS, c: TS.ClassDeclaration): TS.Node[] {
  const statics = new Set<string>(Object.values(STATICS));
  return [
    ...decorated(ts, c, MODEL),
    ...(c.heritageClauses ?? []).flatMap((h) => h.types.map((t) => t.expression)),
    ...c.members.flatMap((m): readonly TS.Node[] => {
      if (m.name === undefined || !statics.has(m.name.getText())) return decorated(ts, m, RELATIONS);
      const given = ts.isPropertyDeclaration(m) ? m.initializer : ts.isGetAccessorDeclaration(m) ? m.body : undefined;
      return given === undefined ? [] : [given];
    }),
  ];
}

/** The values the names of a module stand for: the models, `sql`, `SKIP`, …, from the modules that declare them. */
// @implements GEN-1
class ModuleValues {
  private readonly modules = new Map<string, Record<string, unknown>>();

  // @implements GEN-1
  constructor(private readonly ts: typeof TS, private readonly program: TS.Program) {}

  /** Import every module the methods (and the functions they call) take a name from. */
  // @implements GEN-1
  async load(roots: readonly TS.Node[]): Promise<void> {
    const seen = new Set<TS.Node>();
    const queue: TS.Node[] = [...roots];
    const wanted = new Set<string>();
    const checker = this.program.getTypeChecker();
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      if (seen.has(node) || this.ts.isTypeNode(node) || this.ts.isDecorator(node)) continue;
      seen.add(node);
      if (this.ts.isIdentifier(node)) {
        const at = this.moduleOf(node);
        if (at !== undefined) wanted.add(at.module);
        // What a constant is made of is read where it is written.
        const named = checker.getSymbolAtLocation(node);
        const d = (named !== undefined && (named.flags & this.ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(named) : named)?.valueDeclaration;
        if (d !== undefined && this.ts.isVariableDeclaration(d) && d.initializer !== undefined) queue.push(d.initializer);
        if (d !== undefined && this.ts.isClassDeclaration(d) && !d.getSourceFile().isDeclarationFile) queue.push(...saysOf(this.ts, d));
      }
      if (this.ts.isCallExpression(node)) {
        const d = checker.getResolvedSignature(node)?.declaration;
        if (d !== undefined && !d.getSourceFile().isDeclarationFile && this.ts.isMethodDeclaration(d)) queue.push(d);
      }
      this.ts.forEachChild(node, (c) => void queue.push(c));
    }
    for (const m of wanted) {
      if (!this.modules.has(m)) this.modules.set(m, (await import(/* @vite-ignore */ isAbsolute(m) ? pathToFileURL(m).href : m)) as Record<string, unknown>);
    }
  }

  /** The module that declares `id` at its top level, and the name it exports it by. */
  // @implements GEN-1
  private moduleOf(id: TS.Identifier): { module: string; name: string } | undefined {
    const ts = this.ts;
    const checker = this.program.getTypeChecker();
    const symbol = checker.getSymbolAtLocation(id);
    const d = symbol?.declarations?.[0];
    if (symbol === undefined || d === undefined) return undefined;
    // `import { A } from`, `import A from` and `import * as A from`: its export, its default, all of it.
    const clause = ts.isImportSpecifier(d) ? d.parent.parent : ts.isNamespaceImport(d) ? d.parent : ts.isImportClause(d) ? d : undefined;
    if (clause !== undefined) {
      const from = clause.parent.moduleSpecifier as TS.StringLiteral;
      const name = ts.isImportSpecifier(d) ? (d.propertyName ?? d.name).text : ts.isNamespaceImport(d) ? '*' : 'default';
      const at = d.getSourceFile().fileName;
      if (!from.text.startsWith('.')) return { module: createRequire(at).resolve(from.text), name };
      const target = checker.getSymbolAtLocation(from)?.declarations?.[0]?.getSourceFile().fileName;
      return target === undefined ? undefined : { module: target, name };
    }
    let declared: TS.Node = d;
    while (ts.isBindingElement(declared)) declared = declared.parent.parent;
    const top = ts.isVariableDeclaration(declared) ? declared.parent.parent : d;
    if (top.parent !== undefined && ts.isSourceFile(top.parent) && (ts.isVariableStatement(top) || ts.isClassDeclaration(top) || ts.isEnumDeclaration(top) || ts.isModuleDeclaration(top)) && !top.parent.isDeclarationFile) {
      return { module: top.parent.fileName, name: symbol.name };
    }
    return undefined;
  }

  /**
   * The name of the database a model is in, when its base is one of `createDBBase()`: the variable the base is kept in
   * (`const CmsDB = DBModel.createDBBase(…)` → `CmsDB`), by which the other languages register the connection.
   */
  // @implements GEN-6
  databaseOf(name: string): string | undefined {
    const { ts } = this;
    for (const found of this.classesNamed(name)) {
      const base = found.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0].expression;
      if (base !== undefined && ts.isIdentifier(base)) return this.baseOf(base);
    }
    return undefined;
  }

  /** The variable that keeps the base `e` names, or that the class `e` names extends. */
  // @implements GEN-6
  baseOf(e: TS.Expression): string | undefined {
    const { ts } = this;
    const checker = this.program.getTypeChecker();
    const at = checker.getSymbolAtLocation(e);
    const d = (at !== undefined && (at.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(at) : at)?.declarations?.[0];
    if (d === undefined) return undefined;
    if (ts.isClassDeclaration(d)) return d.name === undefined || d.getSourceFile().isDeclarationFile ? undefined : this.databaseOf(d.name.text);
    const made = ts.isVariableDeclaration(d) && d.initializer !== undefined && ts.isCallExpression(d.initializer) ? d.initializer.expression : undefined;
    return made !== undefined && ts.isPropertyAccessExpression(made) && made.name.text === 'createDBBase' ? (d as TS.VariableDeclaration).name.getText() : undefined;
  }

  /** Whether a property of a model is declared to hold no null: `text!: string`, without the `?` of `text?: string`. */
  // @implements GEN-16
  notNull(name: string, property: string): boolean {
    const { ts } = this;
    const checker = this.program.getTypeChecker();
    const declared = this.classesNamed(name).map((c) => checker.getTypeAtLocation(c).getProperty(property));
    return declared.length > 0 && declared.every((p) => {
      if (p === undefined || (p.flags & ts.SymbolFlags.Optional) !== 0) return false;
      const type = checker.getTypeOfSymbol(p);
      const none = ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown;
      return !(type.isUnion() ? type.types : [type]).some((t) => (t.flags & none) !== 0);
    });
  }

  /** What a property of a model is declared to hold: bytes (a `Uint8Array`), other values, or none its type tells (`unknown`). */
  // @implements GEN-12-5
  holds(name: string, property: string): 'bytes' | 'values' | 'unknown' {
    const { TypeFlags: T } = this.ts;
    const checker = this.program.getTypeChecker();
    const held = this.classesNamed(name).flatMap((c) => {
      const p = checker.getTypeAtLocation(c).getProperty(property);
      const type = p === undefined ? undefined : checker.getTypeOfSymbol(p);
      if (type === undefined || (type.flags & (T.Any | T.Unknown)) !== 0) return ['unknown' as const];
      const some = checker.getNonNullableType(type);
      return (some.isUnion() ? some.types : [some]).map((t) => (checker.getPropertyOfType(t, 'BYTES_PER_ELEMENT') === undefined ? ('values' as const) : ('bytes' as const)));
    });
    return held.length > 0 && held.every((h) => h === held[0]) ? held[0] : 'unknown';
  }

  // @implements GEN-19-1
  isPlain(type: TS.Type): boolean {
    const { TypeFlags: T } = this.ts;
    return (type.isUnion() ? type.types : [type]).every((t) => (t.flags & (T.StringLike | T.NumberLike | T.BigIntLike | T.BooleanLike | T.Null | T.Undefined)) !== 0);
  }

  // @implements GEN-6, GEN-16
  classesNamed(name: string): TS.ClassDeclaration[] {
    const { ts } = this;
    return this.program.getSourceFiles().filter((file) => !file.isDeclarationFile)
      .flatMap((file) => file.statements.filter((s): s is TS.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === name));
  }

  /** The module that exports `model`, and by what name: another module may have a model of the same name. */
  // @implements GEN-8
  async exportOf(model: Model): Promise<ReadModel['from']> {
    const own = declaredClass(model);
    for (const file of new Set(this.classesNamed(DBModel._nameOfModel(own as unknown as typeof DBModel)).map((c) => c.getSourceFile().fileName))) {
      const found = Object.entries((await import(/* @vite-ignore */ pathToFileURL(file).href)) as Record<string, unknown>).find(([, v]) => v === own);
      if (found !== undefined) return { module: file, name: found[0] };
    }
    return undefined;
  }

  /** The value of `id`, or `undefined` when it is not a module's. */
  // @implements GEN-1
  of(id: TS.Identifier): { value: unknown } | undefined {
    const at = this.moduleOf(id);
    if (at === undefined) return undefined;
    const module = this.modules.get(at.module);
    if (module === undefined) return undefined;
    // A CommonJS module is its `default`.
    const common = module.default as Record<string, unknown> | undefined;
    const whole = typeof common === 'object' && common !== null && '__esModule' in common ? common : module;
    const exported = at.name === '*' ? whole : at.name in whole ? whole[at.name] : at.name in module ? module[at.name] : common?.[at.name];
    if (exported !== undefined) return { value: exported };
    // A model of the file that it does not export: `@model` registered its class, `const User = UserModel as …` names it.
    const { ts } = this;
    const d = this.program.getTypeChecker().getSymbolAtLocation(id)?.declarations?.[0];
    let named = d !== undefined && ts.isVariableDeclaration(d) ? d.initializer : undefined;
    while (named !== undefined && (ts.isAsExpression(named) || ts.isParenthesizedExpression(named))) named = named.expression;
    const model = DBModel._getModelByName(named !== undefined && ts.isIdentifier(named) ? named.text : at.name);
    return model === undefined ? undefined : { value: model };
  }
}

/** The row of a `findOne`, or of `const [row] = …`: read when it is used, since how it is used says what a missing one does. */
// @implements GEN-4
interface OneRow {
  /** The rows it is the first of. */
  readonly list: Expr;
  readonly name: string;
  /** The row, or `null`. */
  nullable?: Expr;
  /** The row; a missing one has failed. */
  required?: Expr;
  /** `if (!row) return null;` is behind: it is there. */
  present: boolean;
}

/** What a `create` / `update` / `delete` gives back. */
// @implements GEN-5
interface Written {
  readonly op: string;
  /** The primary keys it wrote, with `returning: true`. */
  readonly keys: Keys | undefined;
}

// @implements GEN-1
type Binding =
  | { readonly kind: 'expr'; readonly expr: Expr }
  | { readonly kind: 'one'; readonly row: OneRow }
  | { readonly kind: 'written'; readonly written: Written }
  /** A constant of the method, or an argument of a function read in place: evaluated where it is used. */
  | { readonly kind: 'node'; readonly node: TS.Expression }
  | { readonly kind: 'value'; readonly value: unknown }
  /** What `DBModel.execute(…)` gives: the number of its rows. */
  | { readonly kind: 'executed'; readonly rowCount: Expr }
  /** What could not be read: its place is reported already, and its uses say no more. */
  | { readonly kind: 'failed' }
  /** `rows.slice(i, i + size)` of a loop over `rows`. */
  | { readonly kind: 'chunk'; readonly rows: TS.Expression; readonly size: number };

// @implements GEN-19
/** What to write instead of a call that has no form, by the name it is called by. */
const INSTEAD: Readonly<Record<string, string>> = {
  add: 'write the conditions, or the values, as a list ([[User.name, name]]), and leave one out with [[User.name, name ?? SKIP]]',
  build: 'write the list where it is used',
  withQuery: "its SQL is a constant here, one literal and not joined with '+': pass what changes in the params, or write a method for each query",
  reload: 'read the row again (await User.findOne([[User.id, id]]))',
  buildSelectSQL: 'use inSubquery() or exists(), or write the SQL in Model.withQuery()',
  dbTupleIn: 'write [[User.tenant_id, User.id], [[tenantId, id]]]',
  filter: 'write the test as a condition of the read',
};
const EACH = 'write a method for each';
/** The conditions of one `or()` a call may leave out: there is a condition for each set of them. */
// @implements GEN-4
const MOST_LEFT_OUT = 4;
const WITH_NO_TYPE = 'execute() gives rows of no declared type; use Model.query(…) for its rows, and only rowCount of its result';
// @implements GEN-1
const READS = new Set(['find', 'findOne', 'findById', 'count', 'query']);
// @implements GEN-1
const WRITES = new Set(['create', 'createMany', 'update', 'updateMany', 'delete']);

/** `DBModel.transaction(async () => { … })`, `DBModel.withWriter(async () => { … })`. */
// @implements GEN-3
interface Scope {
  readonly op: 'transaction' | 'withWriter';
  /** What it is called on: `DBModel`, a base of `createDBBase()`, a model. */
  readonly on: TS.Expression;
  readonly body: TS.ArrowFunction | TS.FunctionExpression;
  readonly options: TS.Expression | undefined;
}

/** What was so when a read ran. */
// @implements REL-1, GEN-2
interface ReadAt {
  readonly scope: object | undefined;
  readonly writes: number;
}

// @implements REL-1, GEN-2
const WITH_ITS_ROWS = 'the generated code reads a relation with the rows it belongs to';

/** Reads one method and writes its generated form. */
// @implements GEN-1
class MethodReader {
  private bound = new Map<TS.Symbol, Binding>();
  private readonly places: string[] = [];
  /** The relations each read loads, by the call that reads. */
  private readonly loads = new Map<TS.Node, Relations>();
  /** `this` in a function read in place. */
  private readonly self: unknown[] = [];
  /** The writes so far. */
  private writes = 0;
  private steps = 0;
  /** The functions run once per row (`rows.map(…)`) around what is read. */
  private rows = 0;
  /** The {@link Scope} around what is read. */
  private scope: object | undefined;
  private readonly readsAt = new Map<TS.Node, ReadAt>();
  /** The relations read by now. */
  private readonly loaded = new Set<Relations>();
  /** The sides of `? :`, `&&`, … around what is read, which run in some calls only. */
  private sides = 0;

  // @implements GEN-1
  constructor(
    private readonly ts: typeof TS,
    private readonly checker: TS.TypeChecker,
    private readonly values: ModuleValues,
    private readonly emit: EmitContext,
    private readonly method: TS.MethodDeclaration,
    private readonly behavior: string,
  ) {}

  // @implements GEN-1
  private get name(): string {
    return (this.method.name as TS.Identifier).text;
  }

  // @implements GEN-1, GEN-8
  read(): Bound {
    const { ts, method } = this;
    if (method.body === undefined) return this.no(method, 'the method has no body');
    const params: { name: string; type: PType }[] = [];
    for (const p of method.parameters) {
      if (!ts.isIdentifier(p.name) || p.dotDotDotToken !== undefined || p.initializer !== undefined) {
        this.fail(p, `an argument is a name and a type here; write it as 'name: type'`);
        continue;
      }
      const type = this.tryRead(p, () => this.typeOf(this.checker.getTypeAtLocation(p), p, p.name.getText(), p.questionToken !== undefined));
      if (type === undefined) continue;
      params.push({ name: p.name.text, type });
      this.bind(p.name, { kind: 'expr', expr: expr(p.name.text, type) });
    }
    this.emit.begin(this.name, [...params.map((p) => p.name), ...localNames(ts, method.body)]);
    this.findLoads(method.body);
    const result = this.emit.end(params, this.body(method.body.statements));
    if (this.places.length === 0) this.nothingLeftOut(method.body);
    if (this.places.length > 0) throw new Failures(this.places);
    const given = params.map(({ name, type }, i) => `${name}: ${givenText(`a${i}`, type, this.emit)}`);
    const names = params.map((_, i) => `a${i}`);
    const needed: string[] = [];
    let lastRequired = 0;
    const checked = names.map((name, i) => {
      if (this.mayBeLeftOut(method.parameters[i])) return `_${name}`;
      needed.push(name);
      lastRequired = i + 1;
      return name;
    });
    const signature = this.checker.getSignatureFromDeclaration(method)!;
    const returned = this.checker.getAwaitedType(signature.getReturnType()) ?? signature.getReturnType();
    return {
      name: this.name,
      run: `(${names.join(', ')}) => run.${this.name}(${given.length === 0 ? '' : `{ ${given.join(', ')} }`})`,
      ...(needed.length === 0 ? {} : { asWritten: `(${checked.slice(0, lastRequired).join(', ')}) => ${needed.map((a) => `${a} === undefined`).join(' || ')}` }),
      result: !this.emit.passesRows ? '' : (returned.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) !== 0 ? '() => undefined' : `(v) => (${this.made(result.type, returned, 'v')})`,
    };
  }

  /** Does the type of an argument have `undefined`? */
  // @implements GEN-4
  private mayBeLeftOut(p: TS.ParameterDeclaration): boolean {
    const { ts } = this;
    const type = this.checker.getTypeAtLocation(p);
    return p.questionToken !== undefined || (type.isUnion() ? type.types : [type]).some((t) => (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0);
  }

  /** `v`, a value of the generated method, as the method of the application gives it. `as` is its type there. */
  // @implements GEN-8
  private made(type: PType, as: TS.Type, v: string): string {
    const { ts, checker } = this;
    if (typeof type === 'string') return type === 'int' && (checker.getNonNullableType(as).flags & ts.TypeFlags.NumberLike) !== 0 ? `Number(${v})` : v;
    if ('opt' in type) {
      const x = this.made(type.opt, checker.getNonNullableType(as), v);
      return x === v ? v : `${v} === null ? null : ${x}`;
    }
    if ('arr' in type) {
      const { arr } = type;
      if (typeof arr === 'object' && 'obj' in arr && arr.model !== undefined && this.emit.passesRows) return `g.rows(${this.emit.modelRecord(arr)}, ${v})`;
      const element = checker.isArrayType(as) ? checker.getTypeArguments(as as TS.TypeReference)[0] : as;
      const x = this.made(arr, element, 'x');
      return x === 'x' ? v : `${v}.map((x) => (${x}))`;
    }
    if (type.model !== undefined && type.keys === undefined && this.emit.passesRows) return `g.row(${this.emit.modelRecord(type)}, ${v})`;
    if (type.keys !== undefined) return `${this.emit.keysRecord(type)}(${v})`;
    if (type.model !== undefined) throw new Failures([`${this.place(this.method)}: a row made of one a find gave is not a ${type.model}; return the row, or the fields of it`]);
    const fields = Object.entries(type.obj).map(([k, t]) => {
      const p = as.getProperty(k);
      const at = `${v}.${k}`;
      return [k, p === undefined ? at : this.made(t, checker.getTypeOfSymbolAtLocation(p, this.method), at)] as const;
    });
    // An object as the method makes one: the generated code gives an instance of a class.
    return `{ ${fields.map(([k, x]) => `${k}: ${x}`).join(', ')} }`;
  }

  /** The statements, to the value they return: none is `null`, as a write without `returning` gives. */
  // @implements GEN-1
  private body(statements: readonly TS.Statement[]): Expr {
    const { ts } = this;
    for (const [i, s] of statements.entries()) {
      const rest = statements.slice(i + 1);
      if (ts.isReturnStatement(s)) {
        if (rest.length > 0) this.fail(rest[0], 'the statements after a return are never run');
        return (s.expression === undefined ? undefined : this.tryRead(s, () => this.returned(s.expression!))) ?? expr('null', 'null');
      }
      if (ts.isIfStatement(s)) return this.tryRead(s, () => this.guarded(s, rest)) ?? expr('null', 'null');
      this.tryRead(s, () => this.statement(s));
    }
    return expr('null', 'null');
  }

  /** The calls of the library that are in the generated code. */
  private readonly carried = new Set<TS.Node>();
  /** The constants that are not read (yet): what they are given is written where they are. */
  private readonly unread = new Set<Binding>();

  /** Nothing the method does is left out: every call of the library is made, and no other call is given to a name that nothing reads. */
  // @implements GEN-19
  private nothingLeftOut(body: TS.Node): void {
    const { ts } = this;
    const visit = (n: TS.Node): void => {
      if (ts.isCallExpression(n) && !this.carried.has(n) && (this.libraryCall(n) !== undefined || this.scopeOf(n) !== undefined || this.executes(n))) {
        this.fail(n, `the generated code would not make this call: ${this.whyNot(n)}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
    if (this.places.length > 0) return;
    const calls = (n: TS.Node): boolean => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.forEachChild(n, calls) === true;
    for (const b of this.unread) if (b.kind === 'node' && calls(b.node)) this.fail(b.node, 'nothing reads what this gives, so the generated code would not run it; leave it out, or do it where the method is called');
  }

  /** `DBModel.execute(…)`. */
  // @implements GEN-19
  private executes(e: TS.CallExpression): boolean {
    return this.ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'execute' && isModel(this.knownValue(e.expression.expression)?.value, true);
  }

  // ── failures ──────────────────────────────────────────────────────────────────────────────

  // @implements GEN-1
  private place(node: TS.Node): string {
    const file = node.getSourceFile();
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart());
    return `${file.fileName}:${line + 1}:${character + 1} ${this.behavior}.${this.name}${this.saying === undefined ? '' : ` (${this.saying.name})`}`;
  }

  // @implements GEN-1
  private fail(node: TS.Node, why: string): void {
    this.places.push(`${this.place(node)}: ${why}`);
  }

  // @implements GEN-1
  private no(node: TS.Node, why: string): never {
    throw new Failures([`${this.place(node)}: ${why}`]);
  }

  // @implements GEN-1
  private tryRead<T>(node: TS.Node, read: () => T): T | undefined {
    try {
      return read();
    } catch (e) {
      if (e instanceof Failures) this.places.push(...e.places);
      else if (e instanceof Unsupported || e instanceof NotAValue) this.fail(node, e.message);
      else throw e;
      return undefined;
    }
  }

  // @implements GEN-1
  private tryQuietly<T>(read: () => T, tell = false): T | undefined {
    try {
      return read();
    } catch (e) {
      if (e instanceof Failures && !(e instanceof Changing && tell)) return undefined;
      throw e;
    }
  }

  // ── what a declaration says ───────────────────────────────────────────────────────────────────

  /** What is said by a declaration that is being read. */
  private saying: { readonly name: string; readonly model: Model; readonly said: Said } | undefined;

  /** Fails where what the declaration of `model` says may be another at another call: the generated code would keep it. */
  // @implements GEN-19-1
  keeps(model: Model, said: Said): void {
    // The query of `withQuery(…)` is read where it is written.
    if (declaredClass(model) !== model && said.option === 'query' && Object.hasOwn(model, STATICS.query)) return;
    const name = DBModel._nameOfModel(declaredClass(model) as unknown as typeof DBModel);
    const outer = this.saying;
    this.saying = { name: `'${saidBy(name, said)}'`, model, said };
    this.self.push(model);
    try {
      const all = this.values.classesNamed(name).flatMap((c) => this.saidIn(c, said) ?? []);
      if (all.length === 0 && says(model, said)) this.no(this.method, 'its declaration is not found here: write it in the decorator, or in the class, of a model whose source the application has');
      for (const e of all) if (!this.isLiteral(e)) this.value(e);
    } finally {
      this.self.pop();
      this.saying = outer;
    }
  }

  /** {@link keeps}, without failing. */
  // @implements GEN-19-1
  stays(model: Model, said: Said): boolean {
    return this.tryQuietly(() => (this.keeps(model, said), true)) !== undefined;
  }

  /** What the declaration of `model` says with a value that may change. */
  // @implements GEN-8
  changing(model: Model): string[] {
    return allSaid(model).filter((said) => !this.stays(model, said))
      .map((said) => saidBy(DBModel._nameOfModel(declaredClass(model) as unknown as typeof DBModel), said));
  }

  /** What `c`, or the class it extends, says: what the function of the option gives, or what the static is set to. */
  // @implements GEN-19-1
  private saidIn(c: TS.ClassDeclaration, said: Said): TS.Expression | undefined {
    const { ts } = this;
    const options = 'relation' in said ? c.members.filter((m) => m.name?.getText() === said.relation).flatMap((m) => decorated(ts, m, RELATIONS)) : decorated(ts, c, MODEL);
    const given = options.length < 2 ? undefined : this.member({ e: options[1], readonly: false }, said.option, false);
    const option = given === 'unread' ? given : given?.e;
    if (option === 'unread') return this.no(options[1], `write '${said.option}' in the options of the decorator, or leave it out of them`);
    if (option !== undefined && !this.isNothing(option)) return this.givenBy(option);
    if (!('relation' in said)) {
      const own = c.members.find((m) => m.name?.getText() === STATICS[said.option]);
      if (own !== undefined && ts.isPropertyDeclaration(own) && own.initializer !== undefined) return own.initializer;
      if (own !== undefined && ts.isGetAccessorDeclaration(own)) return this.returnOf(own);
    }
    const base = c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0].expression;
    if (base === undefined || (ts.isIdentifier(base) && this.values.of(base)?.value === DBModel)) return undefined;
    const at = this.checker.getSymbolAtLocation(base);
    const d = (at !== undefined && (at.flags & ts.SymbolFlags.Alias) !== 0 ? this.checker.getAliasedSymbol(at) : at)?.valueDeclaration;
    return d !== undefined && ts.isClassDeclaration(d) && !d.getSourceFile().isDeclarationFile ? this.saidIn(d, said) : undefined;
  }

  /** What `f`, a function written there or kept in a constant, gives. */
  // @implements GEN-19-1
  private givenBy(f: TS.Expression): TS.Expression {
    const { ts } = this;
    const e = this.bare(f);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return this.returnOf(e);
    const set = ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) ? this.definition(e) : undefined;
    return set === undefined || set === 'enum' ? this.no(f, `write the function here ('() => …')`) : this.givenBy(set);
  }

  // @implements GEN-19-1
  private returnOf(f: TS.ArrowFunction | TS.FunctionExpression | TS.GetAccessorDeclaration): TS.Expression {
    const { ts } = this;
    const { body } = f;
    if (body === undefined) return this.no(f, 'the function has no body');
    if (!ts.isBlock(body)) return body;
    const [only, ...rest] = body.statements;
    return only !== undefined && rest.length === 0 && ts.isReturnStatement(only) && only.expression !== undefined ? only.expression : this.no(f, `a function of a declaration is read here only when it is one 'return'`);
  }

  // ── names and types ───────────────────────────────────────────────────────────────────────

  // @implements GEN-1
  private bind(name: TS.Identifier, b: Binding): void {
    this.bound.set(this.checker.getSymbolAtLocation(name)!, b);
  }

  // @implements GEN-1
  private symbolOf(id: TS.Identifier): TS.Symbol | undefined {
    return this.ts.isShorthandPropertyAssignment(id.parent) ? this.checker.getShorthandAssignmentValueSymbol(id.parent) : this.checker.getSymbolAtLocation(id);
  }

  // @implements GEN-1
  private binding(id: TS.Identifier): Binding | undefined {
    const symbol = this.symbolOf(id);
    const b = symbol === undefined ? undefined : this.bound.get(symbol);
    if (b !== undefined) this.unread.delete(b);
    return b;
  }

  /** The type of an argument of the method. A type with no name of its own is `name`: after the type it is in, or after the method. */
  // @implements GEN-11
  private typeOf(t: TS.Type, node: TS.Node, at: string, optional = false, name = `${cap(this.name)}${cap(at.replace(/\W+/g, '_'))}`): PType {
    const { ts, checker } = this;
    const parts = t.isUnion() ? t.types : [t];
    const rest = parts.filter((p) => (p.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0);
    const wrap = (p: PType): PType => (optional || rest.length !== parts.length ? orNull(p) : p);
    const alias = t.aliasSymbol?.name ?? checker.getNonNullableType(t).aliasSymbol?.name;
    if (alias === 'Int') return wrap('int');
    if (alias === 'Float') return wrap('float');
    const all = (flag: TS.TypeFlags): boolean => rest.length > 0 && rest.every((p) => (p.flags & flag) !== 0);
    if (all(ts.TypeFlags.StringLike)) return wrap('string');
    if (all(ts.TypeFlags.BooleanLike)) return wrap('bool');
    if (all(ts.TypeFlags.BigIntLike)) return wrap('int');
    if (all(ts.TypeFlags.NumberLike)) return this.no(node, `'${at}' is a number, which does not say whether it is an integer; declare it bigint (or Int, for limit / offset), or Float`);
    if (rest.length === 1) {
      const [only] = rest;
      if (checker.isTupleType(only)) return this.no(node, `'${at}' is a tuple: declare an object with a name for each value ({ tenant_id: bigint; id: bigint })`);
      // In TypeScript the method runs as it is written: DBModel gives the driver the bytes themselves.
      if (!this.emit.passesRows && checker.getPropertyOfType(only, 'BYTES_PER_ELEMENT') !== undefined) return wrap('bytes');
      if (checker.isArrayType(only)) return wrap({ arr: this.typeOf(checker.getTypeArguments(only as TS.TypeReference)[0], node, at, false, name) });
      if (only.symbol?.name === 'Date') return wrap('time');
      if ((only.flags & ts.TypeFlags.Object) !== 0 && only.getCallSignatures().length === 0) {
        const own = only.aliasSymbol?.name ?? (only.symbol?.name.startsWith('__') ? undefined : only.symbol?.name) ?? name;
        const obj: Record<string, PType> = {};
        const [omits, gaps]: [string[], string[]] = [[], []];
        for (const p of only.getProperties()) {
          const of = checker.getTypeOfSymbolAtLocation(p, node);
          const has = (flag: TS.TypeFlags): boolean => (of.isUnion() ? of.types : [of]).some((x) => (x.flags & flag) !== 0);
          if ((p.flags & ts.SymbolFlags.Optional) !== 0 || has(ts.TypeFlags.Undefined)) (has(ts.TypeFlags.Null) ? gaps : omits).push(p.name);
          obj[p.name] = this.typeOf(of, node, `${at}.${p.name}`, (p.flags & ts.SymbolFlags.Optional) !== 0, `${own}_${p.name}`);
        }
        return wrap({ obj, name: own, ...(omits.length > 0 ? { omits } : {}), ...(gaps.length > 0 ? { gaps } : {}) });
      }
    }
    return this.no(node, `the type '${checker.typeToString(t)}' of '${at}' has no form in the other languages${all(ts.TypeFlags.Unknown) ? '; declare bytes as Uint8Array, and any other value by its type' : ''}`);
  }

  // ── the relations each read loads ───────────────────────────────────────────────────────────

  /** Every `row.relation` in the method, collected under the read `row` comes from: one statement per relation and level. */
  // @implements REL-1
  private findLoads(body: TS.Node): void {
    const visit = (n: TS.Node): void => {
      if (this.ts.isPropertyAccessExpression(n)) this.originOf(n);
      this.ts.forEachChild(n, visit);
    };
    visit(body);
  }

  /** The read an expression's rows come from, and the relations from there to it (which it records as loaded). */
  // @implements REL-1
  private originOf(e: TS.Node): { model: Model; into: Relations; read: TS.Node } | undefined {
    const { ts } = this;
    e = this.bare(e as TS.Expression);
    const scope = this.scopeOf(e);
    if (scope !== undefined) {
      // The rows it gives are those of its last statement.
      const { body } = scope.body;
      const last = ts.isBlock(body) ? body.statements[body.statements.length - 1] : undefined;
      const given = last !== undefined && ts.isReturnStatement(last) ? last.expression : ts.isBlock(body) ? undefined : body;
      return given === undefined ? undefined : this.originOf(given);
    }
    if (ts.isCallExpression(e)) {
      const call = this.libraryCall(e);
      if (call === undefined || !READS.has(call.op) || call.op === 'count') return undefined;
      let into = this.loads.get(e);
      if (into === undefined) this.loads.set(e, (into = new Map()));
      return { model: call.model, into, read: e };
    }
    if (ts.isIdentifier(e)) {
      const d = this.checker.getSymbolAtLocation(e)?.declarations?.[0];
      if (d === undefined) return undefined;
      if (ts.isBindingElement(d) && ts.isArrayBindingPattern(d.parent)) {
        const init = (d.parent.parent as TS.VariableDeclaration).initializer;
        const all = init === undefined ? undefined : this.allOf(init);
        if (all !== undefined) return this.originOf(all[d.parent.elements.indexOf(d)]);
        return init === undefined ? undefined : this.originOf(init);
      }
      if (ts.isVariableDeclaration(d)) {
        if (ts.isForOfStatement(d.parent.parent)) return this.originOf(d.parent.parent.expression);
        return d.initializer === undefined ? undefined : this.originOf(d.initializer);
      }
      if (ts.isParameter(d) && ts.isArrowFunction(d.parent) && ts.isCallExpression(d.parent.parent)) {
        const callee = d.parent.parent.expression;
        if (ts.isPropertyAccessExpression(callee) && d.parent.parent.arguments[0] === d.parent) return this.originOf(callee.expression);
      }
      return undefined;
    }
    if (ts.isPropertyAccessExpression(e)) {
      const from = this.originOf(e.expression);
      const target = from === undefined ? undefined : this.emit.relationTarget(from.model, e.name.text);
      if (from === undefined || target === undefined) return undefined;
      let into = from.into.get(e.name.text);
      if (into === undefined) from.into.set(e.name.text, (into = new Map()));
      return { model: target, into, read: from.read };
    }
    return undefined;
  }

  /** Is `e` a relation of a row (`user.posts`)? It fails here where `DBModel` would read it later than the row, or elsewhere. */
  // @implements REL-1, GEN-2
  private relation(e: TS.Expression): boolean {
    const from = this.ts.isPropertyAccessExpression(this.bare(e)) ? this.originOf(e) : undefined;
    if (from === undefined || this.loaded.has(from.into)) return from !== undefined;
    const at = this.readsAt.get(from.read);
    if (at !== undefined && at.scope !== this.scope) this.no(e, `load the relations in the function (of transaction() or withWriter()) that reads the rows: ${WITH_ITS_ROWS}`);
    if (at !== undefined && at.writes !== this.writes) this.no(e, `load the relations before the write: ${WITH_ITS_ROWS}`);
    this.loaded.add(from.into);
    return true;
  }

  /** `e` without `await`, parentheses, `!` and type assertions. */
  // @implements GEN-1
  private bare(e: TS.Expression): TS.Expression {
    const { ts } = this;
    while (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    return e;
  }

  /** The elements of `Promise.all([…])`. */
  // @implements GEN-1
  private allOf(e: TS.Expression): readonly TS.Expression[] | undefined {
    const { ts } = this;
    const call = this.bare(e);
    if (!ts.isCallExpression(call) || call.expression.getText() !== 'Promise.all') return undefined;
    const list = this.bare(call.arguments[0]);
    return ts.isArrayLiteralExpression(list) ? list.elements : undefined;
  }

  /** `Model.find(…)` and the like: the model and the operation. */
  // @implements GEN-1
  private libraryCall(e: TS.Node): { model: Model; op: string } | undefined {
    const { ts } = this;
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return undefined;
    const { name, expression } = e.expression;
    if (!READS.has(name.text) && !WRITES.has(name.text)) return undefined;
    const model = this.modelOf(expression);
    return model === undefined ? undefined : { model, op: name.text };
  }

  // @implements GEN-3
  private scopeOf(e: TS.Node): Scope | undefined {
    const { ts } = this;
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return undefined;
    const { name, expression: on } = e.expression;
    if ((name.text !== 'transaction' && name.text !== 'withWriter') || !isModel(this.knownValue(on)?.value, true)) return undefined;
    const [body, options] = e.arguments;
    return body !== undefined && (ts.isArrowFunction(body) || ts.isFunctionExpression(body)) ? { op: name.text, on, body, options } : undefined;
  }

  // @implements GEN-1
  private modelOf(e: TS.Expression): Model | undefined {
    const { ts } = this;
    e = this.bare(e);
    if (ts.isIdentifier(e)) {
      const d = this.checker.getSymbolAtLocation(e)?.declarations?.[0];
      if (d !== undefined && ts.isVariableDeclaration(d) && d.initializer !== undefined && d.getSourceFile() === this.method.getSourceFile() && d.pos > this.method.pos && d.end < this.method.end) {
        return this.modelOf(d.initializer);
      }
      const own = isModel(this.lookedUp(e)?.value) ? this.knownValue(e)?.value : undefined;
      return isModel(own) ? own : undefined;
    }
    if (ts.isCallExpression(e)) {
      const v = this.tryQuietly(() => this.value(e), true);
      return isModel(v) ? v : undefined;
    }
    return undefined;
  }

  // ── statements ──────────────────────────────────────────────────────────────────────────────

  // @implements GEN-1
  private statement(s: TS.Statement): void {
    const { ts } = this;
    if (ts.isVariableStatement(s)) {
      if ((s.declarationList.flags & ts.NodeFlags.Const) === 0) return this.no(s, `declare it with 'const'`);
      for (const d of s.declarationList.declarations) this.declaration(d);
      return;
    }
    if (ts.isExpressionStatement(s)) {
      const all = this.allOf(s.expression);
      if (all !== undefined) return all.forEach((one) => this.done(one));
      return this.done(s.expression);
    }
    if (ts.isForOfStatement(s)) return this.loadOnly(s);
    if (ts.isForStatement(s)) return this.chunks(s);
    return this.no(s, 'this statement has no form in the generated code; compute it where the method is called, and pass it');
  }

  /** An expression whose value is not used. */
  // @implements GEN-1, RAW-2
  private done(e: TS.Expression): void {
    const { ts } = this;
    const x = this.bare(e);
    if (this.libraryCall(x) !== undefined) return void this.call(x as TS.CallExpression, undefined);
    const scope = this.scopeOf(x);
    if (scope !== undefined) return void this.emit.given('done', this.scoped(scope));
    if (ts.isCallExpression(x) && this.executes(x)) return void this.execute(x, undefined);
    if (this.relation(x)) return;
    this.no(e, this.whyNot(x));
  }

  // @implements RAW-2-3
  private execute(e: TS.CallExpression, name: string | undefined): Binding {
    this.writes++;
    this.carried.add(e);
    return { kind: 'executed', rowCount: this.emit.execute(this.rawSql(e.arguments[0], e.arguments[1]), this.databaseIn((e.expression as TS.PropertyAccessExpression).expression), name) };
  }

  /** The database of `CmsDB.execute(…)`, a base class of `createDBBase()`, or of a model's `execute(…)`. */
  // @implements GEN-6
  private databaseIn(e: TS.Expression): string | undefined {
    const on = this.knownValue(e)?.value;
    if (on === DBModel || !isModel(on)) return undefined;
    const model = DBModel._getModelByName(DBModel._nameOfModel(on as unknown as typeof DBModel));
    return model === undefined ? this.emit.baseNamed(this.values.baseOf(this.bare(e)) ?? e.getText(), on) : this.emit.databaseOf(on);
  }

  // ── transaction() and withWriter() ──────────────────────────────────────────────────────────────

  /** The function is a method of its own, which the leaf runs, and runs again when the transaction is retried. */
  // @implements GEN-3
  private scoped({ op, on, body, options }: Scope): Expr {
    const { ts } = this;
    this.carried.add(body.parent);
    const { body: does } = body;
    const outer = this.scope;
    this.scope = {};
    try {
      return this.emit.scope(op, this.step([does], () => (ts.isBlock(does) ? this.body(does.statements) : this.returned(does))), this.databaseIn(on), this.scopeOptions(options));
    } finally {
      this.scope = outer;
    }
  }

  // @implements GEN-3
  private scopeOptions(e: TS.Expression | undefined): Record<string, unknown> {
    const given = e === undefined ? {} : this.value(e);
    if (!isPlainObject(given)) return this.no(e!, `write the options out ({ retryLimit: 3 })`);
    const other = Object.keys(given).find((name) => !TRANSACTION_OPTIONS.includes(name));
    if (other === 'connection') return this.no(e!, `a connection is of the process that runs, and has no form in the generated code; open the transaction where the method is called`);
    if (other !== undefined) return this.no(e!, `'${other}' is no option of transaction()`);
    return given;
  }

  /** What a scope gave, by a name. */
  // @implements GEN-3
  private received(name: TS.Identifier, scope: Expr): Binding {
    const held = this.emit.given(name.text, scope);
    if (held.type === 'null') return { kind: 'written', written: { op: 'transaction', keys: undefined } };
    const keys = this.emit.keysOfRows(held);
    if (keys !== undefined && nonNull(held.type) === held.type) return { kind: 'written', written: { op: 'transaction', keys } };
    const base = nonNull(held.type);
    if (base !== held.type && typeof base === 'object' && 'obj' in base && base.model !== undefined) {
      return { kind: 'one', row: { list: expr('', { arr: base }), name: name.text, nullable: held, present: false } };
    }
    return { kind: 'expr', expr: this.keysOut(held) };
  }

  /** The keys a step gave, as the application gets them. */
  // @implements GEN-3, GEN-5
  private keysOut(e: Expr): Expr {
    const keys = this.emit.keysOfRows(e);
    if (keys === undefined || this.scope !== undefined) return e;
    const result = this.emit.pkeyResult(keys);
    return nonNull(e.type) === e.type ? result : expr(`(${e.text} === null ? null : ${result.text})`, orNull(result.type));
  }

  /** `await user.posts;`, and a loop of nothing else: the read of `user` loads them. */
  // @implements REL-1
  private loadOnly(s: TS.Statement): void {
    const { ts } = this;
    if (ts.isForOfStatement(s)) {
      if (this.libraryCall(this.bare(s.expression)) !== undefined) this.no(s.expression, `give the rows a name first ('const users = await User.find(…)')`);
      if (!this.relation(s.expression) && this.originOf(s.expression) === undefined) {
        this.no(s.expression, `a loop here only loads relations of the rows a find gave ('for (const user of users) await user.posts;'); for other work use rows.map(…)`);
      }
      this.loadOnly(s.statement);
      return;
    }
    if (ts.isBlock(s)) return s.statements.forEach((x) => this.loadOnly(x));
    if (ts.isExpressionStatement(s) && this.relation(s.expression)) return;
    if (ts.isVariableStatement(s) && s.declarationList.declarations.every((d) => d.initializer !== undefined && this.relation(d.initializer))) return;
    this.no(s, `a loop here only loads relations ('await user.posts;'); a statement per row is written as createMany / updateMany, or returned with rows.map(…)`);
  }

  /** `for (let i = 0; i < rows.length; i += SIZE) { const chunk = rows.slice(i, i + SIZE); await User.updateMany(chunk, …); }` */
  // @implements CRUD-8
  private chunks(s: TS.ForStatement): void {
    const { ts } = this;
    const [first, ...rest] = ts.isBlock(s.statement) ? s.statement.statements : [];
    const d = first !== undefined && ts.isVariableStatement(first) && first.declarationList.declarations.length === 1 ? first.declarationList.declarations[0] : undefined;
    const slice = d?.initializer === undefined ? undefined : this.bare(d.initializer);
    const step = s.incrementor !== undefined && ts.isBinaryExpression(s.incrementor) && s.incrementor.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ? s.incrementor.right : undefined;
    const flat = (n: TS.Node | undefined): string => n?.getText().replace(/\s+/g, '') ?? '';
    const i = s.initializer !== undefined && ts.isVariableDeclarationList(s.initializer) ? s.initializer.declarations[0].name.getText() : '';
    const wholeList = (rows: TS.Expression, [from, to, ...more]: readonly TS.Expression[]): boolean =>
      flat(s.initializer) === `let${i}=0` && flat(s.condition) === `${i}<${flat(rows)}.length` && flat(s.incrementor) === `${i}+=${flat(step)}` && flat(from) === i && flat(to) === `${i}+${flat(step)}` && more.length === 0;
    if (d === undefined || step === undefined || rest.length !== 1 || slice === undefined || !ts.isIdentifier(d.name) || !ts.isCallExpression(slice) || !ts.isPropertyAccessExpression(slice.expression) || slice.expression.name.text !== 'slice' || !wholeList(slice.expression.expression, slice.arguments)) {
      return this.no(s, `a counting loop here writes a list in chunks: 'for (let i = 0; i < rows.length; i += SIZE) { const chunk = rows.slice(i, i + SIZE); await User.createMany(chunk…); }', with one write in it`);
    }
    const size = this.value(step);
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) this.no(step, 'the size of a chunk is a constant here');
    const chunk: Binding = { kind: 'chunk', rows: slice.expression.expression, size: size as number };
    this.unread.add(chunk);
    this.bind(d.name, chunk);
    this.statement(rest[0]);
    if (this.unread.has(chunk)) this.no(rest[0], `write the chunk here ('${d.name.text}'): what a loop writes besides is written once`);
  }

  /**
   * `if (!row) return null;`, and what follows it: `row === null ? null : …`. When a statement follows, it is a method of
   * its own, which runs only when the row is there.
   */
  // @implements GEN-4
  private guarded(s: TS.IfStatement, rest: readonly TS.Statement[]): Expr {
    const { ts } = this;
    const then = ts.isBlock(s.thenStatement) && s.thenStatement.statements.length === 1 ? s.thenStatement.statements[0] : s.thenStatement;
    const returnsNull = ts.isReturnStatement(then) && (then.expression === undefined || then.expression.kind === ts.SyntaxKind.NullKeyword);
    const missing = returnsNull && s.elseStatement === undefined ? this.missing(this.bare(s.expression)) : undefined;
    if (missing === undefined) {
      return this.no(s, `an 'if' here is 'if (!row) return null;' for the row of a findOne, or 'if (keys.values.length === 0) return null;' for a write; choose a value with '? :', and leave a condition out with SKIP; for other work, ${EACH}`);
    }
    const { row } = missing;
    if (row !== undefined) row.present = true;
    const [only] = rest;
    // Of a row passed on as it is, the columns are read where it is known to be there: in a step.
    const reads = this.emit.passesRows && !(rest.length === 1 && ts.isReturnStatement(only) && only.expression !== undefined && ts.isIdentifier(this.bare(only.expression)));
    const after = reads || rest.some((r) => this.runs(r)) ? this.step(rest, () => this.body(rest)) : this.body(rest);
    if (row !== undefined) row.present = false;
    return after.text === 'null' ? after : expr(`${missing.text} ? null : ${after.text}`, orNull(after.type));
  }

  /** What a guard tests, as the generated code tests it. */
  // @implements GEN-4
  private missing(c: TS.Expression): { text: string; row?: OneRow } | undefined {
    const { ts } = this;
    const K = ts.SyntaxKind;
    const equals = ts.isBinaryExpression(c) && (c.operatorToken.kind === K.EqualsEqualsEqualsToken || c.operatorToken.kind === K.EqualsEqualsToken) ? c : undefined;
    if (equals !== undefined && equals.right.getText() === '0') {
      const length = this.bare(equals.left);
      const values = ts.isPropertyAccessExpression(length) && length.name.text === 'length' ? this.bare(length.expression) : undefined;
      const of = values !== undefined && ts.isPropertyAccessExpression(values) && values.name.text === 'values' ? this.bare(values.expression) : undefined;
      const b = of !== undefined && ts.isIdentifier(of) ? this.binding(of) : undefined;
      return b?.kind === 'written' && b.written.keys !== undefined ? { text: `${b.written.keys.text}.length === 0` } : undefined;
    }
    const tested = ts.isPrefixUnaryExpression(c) && c.operator === K.ExclamationToken ? this.bare(c.operand) : equals?.right.kind === K.NullKeyword ? this.bare(equals.left) : undefined;
    const b = tested !== undefined && ts.isIdentifier(tested) ? this.binding(tested) : undefined;
    return b?.kind === 'one' ? { text: `${this.nullable(b.row).text} === null`, row: b.row } : undefined;
  }

  /** Does `n` run a statement (loading a relation is part of the read before it)? */
  // @implements GEN-1
  private runs(n: TS.Node): boolean {
    if (this.ts.isCallExpression(n) && (this.libraryCall(n) !== undefined || /\.execute$/.test(n.expression.getText()))) return true;
    return this.ts.forEachChild(n, (c) => this.runs(c) || undefined) === true;
  }

  /** `nodes`, which `read` reads, as a method of their own, taking what they use of this one. */
  // @implements GEN-1
  private step(nodes: readonly TS.Node[], read: () => Expr): Expr {
    const outer = this.bound;
    const name = `${this.name}_${++this.steps}`;
    const params: { name: string; type: PType }[] = [];
    const args: string[] = [];
    const inner = new Map(outer);
    const take = (param: string, value: Expr): string => {
      if (!params.some((p) => p.name === param)) {
        params.push({ name: param, type: value.type });
        args.push(value.text);
      }
      return param;
    };
    const seen = new Set<TS.Node>();
    const visit = (n: TS.Node): void => {
      if (seen.has(n)) return;
      seen.add(n);
      if (this.ts.isIdentifier(n)) {
        const symbol = this.symbolOf(n);
        const b = symbol === undefined ? undefined : outer.get(symbol);
        if (b?.kind === 'node') visit(b.node);
        if (b?.kind === 'chunk') visit(b.rows);
        if (b?.kind === 'expr' && /[A-Za-z_]/.test(b.expr.text)) inner.set(symbol!, { kind: 'expr', expr: { ...b.expr, text: take(/^\w+$/.test(b.expr.text) ? b.expr.text : n.text, b.expr) } });
        if (b?.kind === 'one') {
          const row = this.nullable(b.row);
          const text = take(row.text, b.row.present ? { ...row, type: nonNull(row.type) } : row);
          inner.set(symbol!, { kind: 'one', row: { ...b.row, list: expr('', b.row.list.type), nullable: { ...row, text }, required: b.row.present ? { ...row, text, type: nonNull(row.type) } : undefined } });
        }
        if (b?.kind === 'written' && b.written.keys !== undefined) {
          const keys = b.written.keys.text;
          inner.set(symbol!, { kind: 'written', written: { ...b.written, keys: { ...b.written.keys, text: take(keys, expr(keys, { arr: b.written.keys.row })), typed: true } } });
        }
      }
      this.ts.forEachChild(n, visit);
    };
    nodes.forEach(visit);
    this.bound = inner;
    this.emit.begin(name, [...params.map((p) => p.name), ...localNames(this.ts, this.method.body!)], true);
    const result = this.emit.end(params, read());
    this.bound = outer;
    return expr(this.emit.stepCall(name, args), result.type);
  }

  // @implements GEN-1
  private declaration(d: TS.VariableDeclaration): void {
    const { ts } = this;
    const names: TS.Identifier[] = [];
    const visit = (n: TS.BindingName): void => (ts.isIdentifier(n) ? void names.push(n) : n.elements.forEach((e) => ts.isBindingElement(e) && visit(e.name)));
    visit(d.name);
    try {
      this.declared(d);
    } catch (e) {
      for (const n of names) this.bind(n, { kind: 'failed' });
      throw e;
    }
  }

  // @implements GEN-1
  private declared(d: TS.VariableDeclaration): void {
    const { ts } = this;
    if (d.initializer === undefined) return this.no(d, 'a constant needs its value');
    if (ts.isArrayBindingPattern(d.name)) {
      const names = d.name.elements.map((e) => {
        if (!ts.isBindingElement(e)) return undefined;
        return ts.isIdentifier(e.name) && e.dotDotDotToken === undefined && e.initializer === undefined ? e.name : this.no(e, `take each value out by a plain name ('const [a, b] = …')`);
      });
      const all = this.allOf(d.initializer);
      if (all !== undefined) return void all.forEach((e, i) => this.named(names[i], e));
      const call = this.bare(d.initializer);
      const op = this.libraryCall(call)?.op;
      const [first, ...rest] = names;
      if ((op === 'findById' || op === 'find') && first !== undefined && rest.length === 0) {
        return this.bind(first, this.call(call as TS.CallExpression, first.text, true));
      }
      return this.no(d, `only the first row is taken out this way ('const [user] = await User.findById(…)')`);
    }
    if (!ts.isIdentifier(d.name)) return this.no(d, 'take the fields where they are used (row.name)');
    this.named(d.name, d.initializer);
  }

  // @implements GEN-1
  private named(name: TS.Identifier | undefined, init: TS.Expression): void {
    const e = this.bare(init);
    if (this.ts.isSpreadElement(e)) return this.no(e, 'write the calls out');
    if (this.libraryCall(e) !== undefined) {
      const b = this.call(e as TS.CallExpression, name?.text);
      if (name !== undefined) this.bind(name, b);
      return;
    }
    if (name === undefined) return this.done(init);
    const scope = this.scopeOf(e);
    if (scope !== undefined) return this.bind(name, this.received(name, this.scoped(scope)));
    if (this.ts.isCallExpression(e) && this.executes(e)) return this.bind(name, this.execute(e, name.text));
    const b: Binding = { kind: 'node', node: init };
    if (!this.relation(e)) this.unread.add(b);
    this.bind(name, b);
  }

  // @implements GEN-5, GEN-17
  private returned(e: TS.Expression): Expr {
    const x = this.bare(e);
    const scope = this.scopeOf(x);
    if (scope !== undefined) {
      const given = this.scoped(scope);
      return this.emit.keysOfRows(given) === undefined ? given : this.keysOut(this.emit.given('written', given));
    }
    const b = this.libraryCall(x) !== undefined ? this.call(x as TS.CallExpression, undefined) : this.ts.isIdentifier(x) ? this.binding(x) : undefined;
    if (b?.kind === 'one') return this.nullable(b.row);
    if (b?.kind === 'written') return b.written.keys === undefined ? expr('null', 'null') : this.scope !== undefined ? this.emit.keyRows(b.written.keys) : this.emit.pkeyResult(b.written.keys);
    if (b?.kind === 'expr') return b.expr;
    if (b?.kind === 'failed') throw new Failures([]);
    return this.text(e);
  }

  // @implements GEN-1
  private whyNot(e: TS.Expression): string {
    const { ts } = this;
    const callee = ts.isCallExpression(e) ? e.expression.getText() : '';
    if (/\.(transaction|withWriter)$/.test(callee)) return `write the function in its place ('await ${callee}(async () => { … })'), as a statement, a return or the value of a const`;
    if (/\.execute$/.test(callee)) return WITH_NO_TYPE;
    if (this.libraryCall(e) !== undefined) {
      let at: TS.Node = e.parent;
      while (ts.isAwaitExpression(at) || ts.isParenthesizedExpression(at)) at = at.parent;
      return ts.isConditionalExpression(at) ? `which read is sent is not chosen by the call here; ${EACH}` : `give the result a name first ('const x = await ${callee}(…)')`;
    }
    // `Model.withQuery(…).find([])` is of the first call that has another way to write it.
    const instead = (x: TS.Expression): string | undefined => {
      if (!ts.isCallExpression(x)) return undefined;
      const by = x.expression;
      const said = ts.isPropertyAccessExpression(by) ? (INSTEAD[by.name.text] ?? instead(by.expression)) : INSTEAD[by.getText()];
      // A function that gives a model chooses its query.
      return said ?? (this.checker.getTypeAtLocation(x).getProperty('withQuery') !== undefined ? INSTEAD.withQuery : undefined);
    };
    const own = instead(e);
    const sql = this.checker.getTypeAtLocation(e).symbol?.name.startsWith('DB') === true ? 'write its SQL in a sql template' : undefined;
    return `'${e.getText().slice(0, 60)}' has no form in the generated code; ${own ?? sql ?? 'compute it where the method is called, and pass it'}`;
  }

  // ── the row of a findOne ──────────────────────────────────────────────────────────────────────

  // @implements GEN-17
  private nullable(row: OneRow): Expr {
    return (row.nullable ??= this.emit.first(row.list, row.name));
  }

  /** The row where a column of it is read without asking whether it is there: a missing one fails, as in TypeScript. */
  // @implements GEN-4
  private required(row: OneRow): Expr {
    if (row.present) return expr(this.nullable(row).text, nonNull(this.nullable(row).type));
    if (row.required === undefined && row.list.text === '') throw new Unsupported(`'${row.name}' may be null here; write 'if (!${row.name}) return null;' before this`);
    return (row.required ??= this.emit.one(row.list, row.name));
  }

  // ── a call of the library ─────────────────────────────────────────────────────────────────────

  // @implements GEN-2, GEN-9
  private call(e: TS.CallExpression, name: string | undefined, first = false): Binding {
    const { model, op } = this.libraryCall(e)!;
    this.carried.add(e);
    if ((model as unknown as Record<string, unknown>)[op] !== (DBModel as unknown as Record<string, unknown>)[op]) {
      return this.no(e, `${DBModel._nameOfModel(model as unknown as typeof DBModel)} has a '${op}' of its own, which the generated code does not call; write it as a method of another name, or as the filter of @model`);
    }
    if (WRITES.has(op)) return { kind: 'written', written: { op, keys: this.writeCall(e, model, op, name) } };
    this.readsAt.set(e, { scope: this.scope, writes: this.writes });
    const [a, b] = e.arguments;
    const relations = this.loads.get(e) ?? new Map();
    const one = first || op === 'findOne';
    if (op === 'count') return { kind: 'expr', expr: this.emit.count(model, this.conditions(a, model), { op, name }) };
    const call = { op, name: one ? `${name ?? 'row'}List` : name };
    if (op === 'query') return { kind: 'expr', expr: this.emit.query(model, this.rawSql(a, b), relations, call) };
    const given = this.selectArgs(b === undefined ? {} : (this.value(b) as Record<string, unknown>), b);
    const args: SelectArgs = op === 'findById' ? { ...given, byKey: true } : given;
    const read = op === 'findById' ? this.byId(a, model) : this.conditions(a, model);
    const conds = args.join === undefined || op === 'findById' ? read : read.flatMap((c) => this.orNone(c));
    const none = op === 'findById' ? this.noKeys(a) : undefined;
    const rows = this.emit.select(model, conds, op === 'findOne' ? { ...args, limit: 1 } : args, relations, call, none, op === 'findById' && this.isOneRow(model, conds, args) ? true : undefined);
    return one ? { kind: 'one', row: { list: rows, name: name ?? 'row', present: false } } : { kind: 'expr', expr: rows.row === undefined ? rows : expr(this.emit.const(name ?? 'rows', this.emit.typed(rows.type), rows.text), rows.type) };
  }

  // @implements RAW-1, RAW-2
  private rawSql(text: TS.Expression, params: TS.Expression | undefined): { sql: string; params: readonly unknown[] } {
    const t = this.value(text);
    if (isAnySqlFragment(t)) return { sql: t.sql, params: [...t.params] };
    if (typeof t !== 'string') return this.no(text, 'the SQL is a constant; pass what changes in the params');
    const p = params === undefined ? [] : this.value(params);
    if (!Array.isArray(p)) return this.no(params!, 'write the params as a list ([a, b])');
    return { sql: t, params: p };
  }

  // @implements GEN-2
  private selectArgs(o: Record<string, unknown>, at: TS.Node | undefined): SelectArgs {
    return this.options('find', o, ['order', 'select', 'group', 'forUpdate', 'forShare', 'append', 'join', 'tableName', 'cte'], ['limit', 'offset', 'joinParams'], at) as SelectArgs;
  }

  /** The options of a call: each is one the generated code has, and is known here, but for those `given` at the call. */
  // @implements GEN-19
  private options(op: string, o: Record<string, unknown>, known: readonly string[], given: readonly string[], at: TS.Node | undefined): Record<string, unknown> {
    for (const [k, v] of Object.entries(o)) {
      if (given.includes(k)) continue;
      const own = k === 'tableName' ? '; declare a model of that table' : k === 'conflict' ? '; use onConflict with onConflictIgnore or onConflictUpdate, or write the statement with execute()' : '';
      if (!known.includes(k)) this.no(at!, `${op} has no option '${k}' in the generated code${own}`);
      if (v instanceof Dyn || v instanceof Optional) this.no(at!, `'${k}' is a constant here: a statement is written once, for every call, and a text in it as one literal, not joined with '+'; ${EACH}`);
    }
    return o;
  }

  /**
   * A condition of a joined read on a list: with no element it is DBModel's `1 = 0`. The column of the other form may be of
   * two tables of the read, which the database refuses also for no element.
   */
  // @implements COND-3, GEN-4
  private orNone<C>(c: C): (C | Optional)[] {
    if (!Array.isArray(c) || !(c[1] instanceof Dyn) || !c[1].isList) return [c];
    const none = `${c[1].expr.text}.length === 0`;
    return [new Optional(`!(${none})`, [c[0], []], true), new Optional(none, c, true)];
  }

  /** Is `conds`, of a `findById`, one key of a table? */
  // @implements CRUD-1, REL-1
  private isOneRow(model: Model, conds: readonly unknown[], args: SelectArgs): boolean {
    const keys = this.emit.primaryKey(model);
    const [, value] = conds[0] as [unknown, unknown];
    return keys.length === 1 && isPrimaryKey(model, keys.map((k) => k.columnName)) && model._resolveQuery() === null && args.tableName === undefined && args.cte === undefined && args.join === undefined && args.append === undefined
      && !Array.isArray(value) && !(value instanceof Dyn && value.isList);
  }

  /** The list `findById` takes its keys from, when its length is known only at the call: without a key it sends nothing. */
  // @implements CRUD-7, GEN-4
  private noKeys(e: TS.Expression): string | undefined {
    const { ts } = this;
    const given = this.bare(e);
    const b = ts.isIdentifier(given) ? this.binding(given) : undefined;
    if (b?.kind === 'written' && b.written.keys !== undefined) return b.written.op === 'create' ? undefined : `${b.written.keys.text}.length === 0`;
    const values = ts.isObjectLiteralExpression(given) ? given.properties.find((p): p is TS.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === 'values')?.initializer : undefined;
    const mapped = values === undefined ? undefined : this.mapped(this.bare(values));
    return mapped === undefined ? undefined : `${mapped.source.text}.length === 0`;
  }

  /** `findById({ values: … })`, or the keys a write gave back. */
  // @implements CRUD-1, SQL-2
  private byId(e: TS.Expression, model: Model): Conds {
    const { ts } = this;
    const keys = this.emit.primaryKey(model);
    const given = this.bare(e);
    const b = ts.isIdentifier(given) ? this.binding(given) : undefined;
    if (b?.kind === 'written' && b.written.keys !== undefined) return [this.emit.writtenKeys(b.written.keys)];
    const values = ts.isObjectLiteralExpression(given)
      ? given.properties.find((p): p is TS.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === 'values')?.initializer
      : undefined;
    if (values === undefined) return this.no(e, `write findById({ values: [[id]] }), or give it the result of a write with returning: true`);
    if (keys.length > 1 || this.mapped(this.bare(values)) !== undefined) {
      return [this.keysIn(keys, values, model) ?? this.no(values, `write the keys as [[id]], or ids.map((id) => [id])`)];
    }
    const rows = this.value(values);
    if (!Array.isArray(rows) || !rows.every((r) => Array.isArray(r) && r.length === keys.length)) {
      return this.no(values, `write the keys as [[id]], or ids.map((id) => [id])`);
    }
    const key = this.boundTo([keys[0], rows.length === 1 ? (rows[0] as unknown[])[0] : this.listOf(rows.map((r) => (r as unknown[])[0]), keys[0])]);
    if (key[1] instanceof Dyn) key[1].absent = { null: false, undefined: false }; // a key is in a list: null is no row
    return [key as never];
  }

  /** The model whose conditions are read. */
  private reading: Model | undefined;

  /** The model that reads `column`: the one of `withQuery(…)`, where the conditions are its, has the columns of the model it is made of. */
  // @implements QM-1, SQL-2
  private readerOf(column: Column): Model {
    const own = (column as { modelClass?: Model }).modelClass!;
    return this.reading !== undefined && declaredClass(this.reading) === own ? this.reading : own;
  }

  /** `[[User.tenant, User.id], rows]`: the keys of `rows`, with an argument in them; `undefined` when they are all known here, or are no keys. */
  // @implements COND-1
  private keysIn(keys: readonly Column[], at: TS.Expression, model = this.readerOf(keys[0])): Conds[number] | undefined {
    const { ts } = this;
    const e = this.bare(at);
    const own = ts.isIdentifier(e) ? this.binding(e) : undefined;
    if (own?.kind === 'node') return this.keysIn(keys, own.node, model);
    const wrong = (n: TS.Node): never => this.no(n, `one value per key column (${keys.map((k) => k.columnName).join(', ')})`);
    const mapped = this.mapped(e);
    if (mapped !== undefined) {
      const row = this.bare(mapped.body);
      if (!ts.isArrayLiteralExpression(row) || row.elements.length !== keys.length) return wrong(row);
      return this.emit.keyTuples(model, keys, [mapped.within(() => row.elements.map((x) => this.text(x)))], { rows: mapped.source, param: mapped.param });
    }
    const rows = this.value(e);
    if (rows instanceof Dyn) return this.no(e, `write the keys as rows.map((r) => [${keys.map((k) => `r.${k.propertyName}`).join(', ')}])`);
    if (!Array.isArray(rows) || rows.length === 0 || !rows.every((r) => Array.isArray(r) && !r.some((x) => isColumn(x)))) return undefined;
    const cells = (rows as unknown[][]).flat();
    if (cells.some((x) => x instanceof Optional || x === SKIP || (x instanceof Dyn && x.absent.undefined))) return this.no(e, 'every value of a key is given in every call');
    if (!cells.some((x) => x instanceof Dyn)) return [keys, rows] as never;
    return this.emit.keyTuples(model, keys, (rows as unknown[][]).map((r) => (r.length === keys.length ? r.map((x, i) => (x instanceof Dyn ? x.expr : this.emit.constant(x, this.emit.sqlTypeOf(keys[i])))) : wrong(e))));
  }

  /** The conditions of a find / count / update / delete. */
  // @implements GEN-4, COND-6
  private conditions(e: TS.Expression, model: Model): (Conds[number] | Optional | SubqueryWithOptional)[] {
    const outer = this.reading;
    this.reading = model;
    let v: unknown;
    try {
      v = this.value(e);
    } finally {
      this.reading = outer;
    }
    const list = isPlainObject(v) ? conditionsIn(v, model).map(([on, x]) => this.boundTo([typeof on === 'string' && /^\w+$/.test(on) ? columnIn(model, on) ?? on : on, x])) : v;
    if (!Array.isArray(list)) return this.no(e, `write the conditions as a list of [column, value], or as { ...User.age.gt(18) }`);
    for (const c of list as unknown[]) if (Array.isArray(c) && typeof c[0] === 'string') this.bindAll(c[1], columnIn(model, c[0]));
    return list.flatMap((c: unknown): (Conds[number] | Optional | SubqueryWithOptional)[] => {
      if (c === SKIP) return [];
      if (c instanceof SubqueryWithOptional) return [c];
      if (c instanceof Optional && c.value instanceof SubqueryWithOptional) return this.no(e, `a subquery with SKIP inside is not left out as a whole too: write the read with the subquery and the read without it as two methods`);
      if (c instanceof Optional) return [new Optional(c.skipped, c.value)];
      if (Array.isArray(c) && c[1] === SKIP) return [];
      if (Array.isArray(c) && c[1] instanceof Optional) return [new Optional(c[1].skipped, this.boundTo([c[0], c[1].value]))];
      if (Array.isArray(c) && isColumn(c[0]) && c[1] instanceof Dyn && c[1].mayBeNull) {
        // `null` is IS NULL, as DBModel writes it: which of the two stays is known at the call.
        const text = c[1].expr.text;
        c[1].absent = { null: false, undefined: false };
        return [new Optional(`${text} === null`, c, true), new Optional(`${text} !== null`, [c[0], null], true)];
      }
      if (isOrCond(c as never) && hasOptional((c as OrCond).conditions)) return this.eitherOr(c as OrCond, model, e);
      if (hasOptional(c)) return this.no(e, `SKIP stands for a whole condition, or for its value`);
      return [c as Conds[number]];
    });
  }

  /**
   * An `or()` with conditions some calls leave out: one condition for each set of them that may be left, of which a call has
   * one. Its text is the one DBModel writes for that call.
   */
  // @implements COND-3, COND-6, GEN-4
  private eitherOr(or: OrCond, model: Model, at: TS.Node): Optional[] {
    const flags = new Set<string>();
    const collect = (v: unknown): void => {
      if (v instanceof Optional) flags.add(v.skipped);
      else if (Array.isArray(v)) v.forEach(collect);
      else if (isPlainObject(v)) Object.values(v).forEach(collect);
    };
    collect(or.conditions);
    const all = [...flags];
    if (all.length > MOST_LEFT_OUT) return this.no(at, `an or() has at most ${MOST_LEFT_OUT} conditions to leave out; ${EACH}`);
    const kept = (v: unknown, gone: ReadonlySet<string>): unknown => (v instanceof Optional ? (gone.has(v.skipped) ? SKIP : kept(v.value, gone)) : v);
    const group = (given: unknown, gone: ReadonlySet<string>): unknown[] => {
      const g = kept(given, gone);
      return (g === SKIP ? [] : isPlainObject(g) ? conditionsIn(g, model) : (g as unknown[])).map((c) => {
        const one = kept(c, gone);
        return Array.isArray(one) && one.length === 2 ? this.boundTo([one[0], kept(one[1], gone)]) : one;
      });
    };
    const sets = Array.from({ length: 2 ** all.length }, (_, set) => new Set(all.filter((_flag, i) => (set & (1 << i)) !== 0)));
    const left = sets.map((gone) => ({ gone, conditions: or.conditions.map((g) => group(g, gone)) })).filter(({ conditions }) => conditions.some((g) => g.some((c) => c !== SKIP && !(Array.isArray(c) && c[1] === SKIP))));
    return left.map(({ gone, conditions }) => {
      const here = all.map((flag) => (gone.has(flag) ? `(${flag})` : `!(${flag})`)).join(' && ');
      return new Optional(`!(${here})`, { ...or, conditions }, left.length === sets.length);
    });
  }

  // @implements GEN-2, CRUD-2
  private writeCall(e: TS.CallExpression, model: Model, op: string, name: string | undefined): Keys | undefined {
    const [a, b, c] = e.arguments;
    const optsAt = op === 'update' ? c : b;
    const known = op === 'updateMany' ? ['keyColumns', 'returning'] : op === 'update' || op === 'delete' ? ['returning'] : ['onConflict', 'onConflictUpdate', 'onConflictIgnore', 'returning'];
    const opts = this.options(op, optsAt === undefined ? {} : (this.value(optsAt) as Record<string, unknown>), known, [], optsAt);
    const returning = opts.returning === true;
    const call = { op, name };
    this.writes++;
    switch (op) {
      case 'create':
        return this.emit.insert(model, this.pairs(a), opts, returning, call);
      case 'update':
        return this.emit.update(model, this.conditions(a, model), this.pairs(b), returning, call);
      case 'delete':
        return this.emit.remove(model, this.conditions(a, model), returning, call);
      case 'createMany':
        return this.emit.insertMany(model, this.batch(a), opts, returning, call);
      default:
        return this.emit.updateMany(model, this.batch(a), columnsIn(opts.keyColumns), returning, call);
    }
  }

  /** `[[User.name, name], …]` of a create / update. A value that is `undefined` or `SKIP` is not written. */
  // @implements COND-6, GEN-4
  private pairs(e: TS.Expression): (readonly [Column, unknown])[] {
    const v = this.value(e);
    if (!Array.isArray(v) || !v.every((p) => Array.isArray(p) && isColumn(p[0]))) return this.no(e, 'write the values as a list of [column, value]');
    return [...this.columns(v as [Column, unknown][], e)];
  }

  /** What `pairs` write: of a column written twice, the last. */
  // @implements WRITE-1
  private columns(pairs: readonly (readonly [Column, unknown])[], at: TS.Node): Map<Column, unknown> {
    const out = new Map<Column, unknown>();
    for (const [column, given] of pairs) {
      const value = this.written(given, at);
      if (value === SKIP) continue;
      if (value instanceof Optional && out.has(column)) this.no(at, `'${column.propertyName}' is written twice, and the second value is left out in some calls: write it once, with what stands for it ('x ?? "…"')`);
      out.set(column, value);
    }
    return out;
  }

  /** A value to write: one that is left out in some calls is an {@link Optional}, in all of them `SKIP`. */
  // @implements GEN-4
  private written(value: unknown, at: TS.Node): unknown {
    if (value === undefined || value === SKIP) return SKIP;
    if (!(value instanceof Dyn) || !value.absent.undefined) return value;
    if (value.absent.null) {
      this.no(at, `'${value.expr.text}' may be null (write NULL) and undefined (do not write it), and the other languages have one of the two; declare it with one, or say which with '?? SKIP'`);
    }
    return new Optional(`${value.expr.text} === null`, value);
  }

  /** The records of a createMany / updateMany. */
  // @implements CRUD-8
  private batch(e: TS.Expression): BatchRows {
    const { ts } = this;
    const at = this.bare(e);
    const own = ts.isIdentifier(at) ? this.binding(at) : undefined;
    if (own?.kind === 'chunk') return { ...this.batch(own.rows), size: own.size };
    if (own?.kind === 'node') return this.batch(own.node);
    const mapped = this.mapped(at);
    if (mapped === undefined) {
      const v = this.value(e);
      if (!Array.isArray(v)) return this.no(e, `write the records as rows.map((r) => [[User.name, r.name], …])`);
      return { records: v.map((r: unknown) => this.record((r as [Column, unknown][]), e)) };
    }
    const row = this.bare(mapped.body);
    if (!ts.isArrayLiteralExpression(row)) return this.no(row, `write a record as [[User.name, r.name], …]`);
    const pairs = mapped.within(() => row.elements.map((p) => this.value(p)));
    if (!pairs.every((p) => Array.isArray(p) && isColumn(p[0]))) return this.no(row, 'write a value as [column, value]');
    return { source: { rows: mapped.source, param: mapped.param }, records: [this.record(pairs as [Column, unknown][], row)], ...(mapped.size === undefined ? {} : { size: mapped.size }) };
  }

  // @implements GEN-4
  private record(pairs: readonly (readonly [Column, unknown])[], at: TS.Node): ReadonlyMap<Column, unknown> {
    const written = this.columns(pairs, at);
    // The records of a batch have the same columns: one that is never written is said to be.
    return new Map(pairs.map(([column]) => [column, written.has(column) ? written.get(column) : new Optional('true', null)]));
  }

  /** `list.map((x) => body)`. */
  // @implements GEN-1
  private mapped(e: TS.Expression): { source: Expr; param: string; body: TS.Expression; size?: number; within<T>(read: () => T): T } | undefined {
    const { ts } = this;
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression) || e.expression.name.text !== 'map') return undefined;
    const f = this.bare(e.arguments[0]);
    if (e.arguments.length !== 1 || !ts.isArrowFunction(f) || ts.isBlock(f.body) || f.parameters.length !== 1) return undefined;
    const [parameter] = f.parameters;
    if (!ts.isIdentifier(parameter.name) || parameter.initializer !== undefined || parameter.dotDotDotToken !== undefined) return undefined;
    const list = this.bare(e.expression.expression);
    const chunk = ts.isIdentifier(list) ? this.binding(list) : undefined;
    const source = this.text(chunk?.kind === 'chunk' ? chunk.rows : list);
    const element = elementOf(source.type);
    if (element === undefined) return undefined;
    const p = parameter.name;
    return {
      source,
      param: p.text,
      body: f.body,
      ...(chunk?.kind === 'chunk' ? { size: chunk.size } : {}),
      within: (read) => {
        this.bind(p, { kind: 'expr', expr: expr(p.text, element) });
        this.rows++;
        try {
          return read();
        } finally {
          this.rows--;
        }
      },
    };
  }

  // ── the arguments of a library call: their values ───────────────────────────────────────────────

  // @implements GEN-1
  private dyn(e: Expr): Dyn {
    return new Dyn(e, this.emit.dialect);
  }

  /** `[column, value]`: the value is of the column's type. A list with an argument in it is one list value. */
  // @implements COND-12, GEN-4-1
  private boundTo(pair: readonly [unknown, unknown]): [unknown, unknown] {
    const [column, raw] = pair;
    if (!isColumn(column)) return [column, raw];
    const value = Array.isArray(raw) && raw.some((x) => x instanceof Dyn) ? this.listOf(raw, column) : raw;
    if (value instanceof Dyn) value.bindTo(this.emit.sqlTypeOf(column));
    return [column, value];
  }

  // @implements SQL-2, COND-10-1
  private listOf(items: readonly unknown[], column: Column): unknown {
    if (!items.some((x) => x instanceof Dyn)) return items;
    const sqlType = this.emit.sqlTypeOf(column);
    // SQL in a list is written where it stands, so each argument of the list is a value of its own.
    const { family, columnName } = column;
    for (const x of items) if (x instanceof Dyn) this.emit.argument(x, column, 'list'); else if (family !== undefined && !(x instanceof DBToken)) checkValue(family, columnName, x, this.emit.dialect);
    if (items.some((x) => x instanceof DBToken && !(x instanceof Dyn))) return items.map((x) => (x instanceof Dyn ? x.bindTo(sqlType) : x));
    const cells = items.map((x) => (x instanceof Dyn ? x.bindTo(sqlType).expr : this.emit.constant(x, sqlType)));
    return this.dyn(expr(`[${cells.map((c) => c.text).join(', ')}]`, { arr: cells.find((c) => c.type !== 'null')?.type ?? 'null' }));
  }

  /** The value an expression has: a constant, one of the library's objects, or a {@link Dyn}. */
  // @implements GEN-1, COND-6
  private value(e: TS.Expression): unknown {
    const { ts } = this;
    const given = e;
    e = this.bare(e);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isNumericLiteral(e)) return Number(e.text);
    if (ts.isBigIntLiteral(e)) return BigInt(e.text.slice(0, -1));
    if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (e.kind === ts.SyntaxKind.NullKeyword) return null;
    if (e.kind === ts.SyntaxKind.ThisKeyword && this.self.length > 0) return this.self[this.self.length - 1];
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken) {
      const v = this.value(e.operand);
      if (typeof v === 'number' || typeof v === 'bigint') return -v;
    }
    if (ts.isArrayLiteralExpression(e)) {
      const [first, second] = e.elements;
      const keys = e.elements.length === 2 && ts.isArrayLiteralExpression(this.bare(first)) ? this.value(first) : undefined;
      if (Array.isArray(keys) && keys.length > 1 && keys.every((k) => isColumn(k))) {
        const tuples = this.keysIn(keys as Column[], second);
        if (tuples !== undefined) return tuples;
      }
      const items = e.elements.map((x) => (ts.isSpreadElement(x) ? this.no(x, 'write the list out, and leave a condition out with [[User.name, name ?? SKIP]]') : this.value(x)));
      return items.length === 2 ? this.pair(items as [unknown, unknown]) : items;
    }
    if (ts.isObjectLiteralExpression(e)) {
      const out: Record<string, unknown> = {};
      for (const p of e.properties) {
        const key = this.saying !== undefined && ts.isPropertyAssignment(p) && ts.isComputedPropertyName(p.name) ? this.value(p.name.expression) : undefined;
        if (key !== undefined && (isColumn(key) || isConstant(key))) out[String(key)] = this.value((p as TS.PropertyAssignment).initializer);
        else if (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)) out[(p.name as TS.Identifier).text] = this.value(p.initializer);
        else if (ts.isShorthandPropertyAssignment(p)) out[p.name.text] = this.value(p.name);
        else if (ts.isSpreadAssignment(p)) Object.assign(out, this.spread(p.expression));
        else return this.no(p, 'write the option out (name: value)');
      }
      return out;
    }
    if (ts.isIdentifier(e)) {
      if (e.text === 'undefined') return undefined;
      const b = this.binding(e);
      if (b?.kind === 'node') return this.value(b.node);
      if (b?.kind === 'value') return b.value instanceof Dyn ? b.value.again() : b.value;
      if (b?.kind === 'failed') throw new Failures([]);
      if (b !== undefined) return this.argument(e, given);
      const v = this.knownValue(e);
      if (v !== undefined) return this.constantValue(v.value);
      return this.value(this.constantOf(e));
    }
    if (ts.isConditionalExpression(e)) {
      const [yes, no] = [this.isSkip(e.whenTrue), this.isSkip(e.whenFalse)];
      if (no) return new Optional(this.negated(e.condition), this.value(e.whenTrue));
      if (yes) return new Optional(this.holds(e.condition), this.value(e.whenFalse));
      try {
        return this.argument(e, given);
      } catch (x) {
        if (!(x instanceof Failures) || x instanceof Changing || ![e.whenTrue, e.whenFalse].some((side) => this.namesModel(side))) throw x;
        return this.no(e, `a statement is written once, for every call: leave a condition out with [[User.name, name ?? SKIP]], and for another order or query, ${EACH}`);
      }
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && this.isSkip(e.right)) {
      const left = this.value(e.left);
      if (!(left instanceof Dyn)) return left ?? SKIP;
      left.absent = { null: false, undefined: false };
      return new Optional(`${left.expr.text} === null`, left);
    }
    if (ts.isTaggedTemplateExpression(e)) return this.tagged(e);
    if (ts.isTemplateExpression(e)) {
      // `${User.age} > ?`: a text of columns and constants.
      const holes = e.templateSpans.map((s) => this.knownValue(s.expression)?.value);
      if (holes.every((h) => isColumn(h) || isConstant(h))) return e.head.text + e.templateSpans.map((s, i) => String(holes[i]) + s.literal.text).join('');
    }
    if (ts.isPropertyAccessExpression(e)) {
      const on = this.lookedUp(e.expression);
      if (on !== undefined && on.value !== null && (typeof on.value === 'object' || typeof on.value === 'function') && !(on.value instanceof Dyn)) {
        return this.constantValue(this.knownValue(e)!.value);
      }
    }
    if (ts.isElementAccessExpression(e)) {
      const v = this.knownValue(e);
      if (v?.value !== undefined) return this.constantValue(v.value);
    }
    if (ts.isCallExpression(e) && e.expression.getText() === 'BigInt' && this.isLiteral(e)) return BigInt(this.value(e.arguments[0]) as string);
    if (ts.isCallExpression(e)) return this.called(e);
    if (ts.isNewExpression(e) && e.expression.getText() === 'Date' && e.arguments?.length === 1) {
      const v = this.value(e.arguments[0]);
      if (typeof v === 'string' || typeof v === 'number') return this.constantValue(new Date(v));
    }
    // A declaration is outside the method: it has no argument, and a constant its module does not export is read where it is written.
    const set = this.saying !== undefined && (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) ? this.definition(e) : undefined;
    return set !== undefined && set !== 'enum' ? this.value(set) : this.argument(e, given);
  }

  /** Is a model named in `e`: is it a condition, an order or a query, and not a value? */
  // @implements GEN-19
  private namesModel(e: TS.Node): boolean {
    return (this.ts.isIdentifier(e) && isModel(this.lookedUp(e)?.value)) || this.ts.forEachChild(e, (x) => this.namesModel(x) || undefined) === true;
  }

  /** A constant of the module. A Date is written in the time zone the code runs in, not in the one it is generated in. */
  // @implements GEN-4-1
  private constantValue(v: unknown): unknown {
    if (v instanceof Date) return this.dyn(expr(JSON.stringify(v.toISOString()), 'time'));
    return Array.isArray(v) && v.some((x) => x instanceof Date) ? v.map((x) => this.constantValue(x)) : v;
  }

  /** `...User.age.gt(min)`. */
  // @implements COND-10
  private spread(e: TS.Expression): Record<string, unknown> {
    const v = this.value(e);
    return isPlainObject(v) ? v : this.no(e, `what '...' adds is known here, not at the call; for a condition that is left out write [[column, x ?? SKIP]]`);
  }

  /** An expression with an argument in it, and what it may be besides its value. `given` is as written. */
  // @implements GEN-4
  private argument(e: TS.Expression, given: TS.Expression): Dyn {
    const { ts } = this;
    if (this.saying !== undefined && !this.isLiteral(e)) return this.changes(e);
    const out = this.dyn(this.text(e));
    const nothing = (x: TS.Expression): Dyn['absent'] => {
      const type = this.checker.getTypeAtLocation(x);
      const has = (flag: TS.TypeFlags): boolean => (type.isUnion() ? type.types : [type]).some((t) => (t.flags & flag) !== 0);
      return { null: has(ts.TypeFlags.Null), undefined: has(ts.TypeFlags.Undefined) };
    };
    const is = nothing(e);
    // A column that holds NULL gives null, whatever its property's type says; `row?.name` of no row is undefined.
    if (out.expr.column === true) out.absent = { null: nonNull(out.expr.type) !== out.expr.type, undefined: is.undefined && ts.isOptionalChain(e) };
    // `x!` of what may be both says that it is neither.
    else out.absent = is.null && is.undefined && !nothing(given).null ? { null: false, undefined: false } : is;
    return out;
  }

  /** `e` may have another value at another call. */
  // @implements GEN-19-1
  private changes(e: TS.Expression): never {
    const instead = this.saying === undefined ? 'pass it as an argument' : this.elsewhere(e, this.saying);
    throw new Changing([`${this.place(e)}: '${e.getText()}' is not a literal, and the generated code would keep the value it has now: ${instead}, or declare it so that nothing can change it (${this.fixedForm(e)})`]);
  }

  /** Where the value `e` of a declaration is written instead: with the columns of the declaration, as the application writes it. */
  // @implements GEN-19-1
  private elsewhere(e: TS.Expression, { model, said }: { readonly model: Model; readonly said: Said }): string {
    const { ts } = this;
    if (said.option === 'query') return 'give it to withQuery(…) in a method, as an argument';
    if (said.option === 'order' || said.option === 'group') return `write a method for each '${said.option}' there is`;
    // `[Post.group_id, current.group]`: the column it is compared with.
    let at: TS.Node = e;
    while (at.parent !== undefined && !ts.isArrayLiteralExpression(at.parent) && ts.isExpression(at.parent)) at = at.parent;
    const pair = at.parent !== undefined && ts.isArrayLiteralExpression(at.parent) && at.parent.elements.length === 2 && at.parent.elements[1] === at ? this.bare(at.parent.elements[0]) : undefined;
    if (pair === undefined || !ts.isPropertyAccessExpression(pair)) return 'take the condition out of the declaration, and write it where the method reads or writes, with an argument';
    const [column, last] = [pair.getText(), this.bare(e)];
    const argument = ts.isPropertyAccessExpression(last) ? last.name.text : ts.isIdentifier(last) ? last.text : 'value';
    if (!('relation' in said)) return `take it out of the filter, and write [${column}, ${argument}] in the conditions of each find, count, update and delete, with '${argument}' an argument of the method; a relation to the model is then read without it: read its rows by a find with the condition`;
    const keys = this.keysOfRelation(model, said.relation);
    if (keys.length === 0) return `take it out of the relation, and read its rows by a find with [${column}, ${argument}], with '${argument}' an argument of the method`;
    const listed = (all: readonly (readonly [string, string])[]): string => `[${all.map(([own, target]) => `[${own}, ${target}]`).join(', ')}]`;
    const [own, name] = [keys[0][0].replace(/\.\w+$/, ''), pair.name.text];
    const inKey = argument !== 'value' && getColumnMeta(model)?.has(name) === true ? `; or, where '${own}.${name}' of the parent has the value, write the column in the key of the relation (() => ${listed([[`${own}.${name}`, column], ...keys])})` : '';
    const conds = [`[${column}, ${argument}]`, ...keys.map(([, target], i) => `[${target}, ${keys.length === 1 ? 'ids' : `key${i + 1}`}]`)];
    return `take it out of the relation, and read its rows in a method that takes '${argument}': ${pair.expression.getText()}.find([${conds.join(', ')}])${inKey}`;
  }

  /** The keys of a relation as they are written: `['User.id', 'Post.author_id']` for each. */
  // @implements REL-2, GEN-19-1
  private keysOfRelation(model: Model, relation: string): (readonly [string, string])[] {
    const { ts } = this;
    const name = DBModel._nameOfModel(declaredClass(model) as unknown as typeof DBModel);
    const [keys] = this.values.classesNamed(name).flatMap((c) => c.members.filter((m) => m.name?.getText() === relation)).flatMap((m) => decorated(ts, m, RELATIONS).slice(0, 1));
    const given = keys === undefined ? undefined : this.tryQuietly(() => this.bare(this.givenBy(keys)));
    if (given === undefined || !ts.isArrayLiteralExpression(given)) return [];
    const pairs = given.elements.some((x) => ts.isArrayLiteralExpression(this.bare(x))) ? given.elements.map((x) => this.bare(x)) : [given];
    return pairs.flatMap((p) => (ts.isArrayLiteralExpression(p) && p.elements.length === 2 ? [[p.elements[0].getText(), p.elements[1].getText()] as const] : []));
  }

  /** How the constant `e` reads is written so that nothing can change it. */
  // @implements GEN-19-1
  private fixedForm(e: TS.Expression): string {
    const { ts } = this;
    // `C.STATUS.live`: the constant is the first name, from the end, that a variable is declared by.
    for (let x = this.bare(e); ; ) {
      const at = ts.isIdentifier(x) ? this.symbolOf(x) : ts.isPropertyAccessExpression(x) ? this.checker.getSymbolAtLocation(x.name) : undefined;
      const d = (at !== undefined && (at.flags & ts.SymbolFlags.Alias) !== 0 ? this.checker.getAliasedSymbol(at) : at)?.valueDeclaration;
      const init = d !== undefined && ts.isVariableDeclaration(d) && d.initializer !== undefined ? this.bare(d.initializer) : undefined;
      if (init !== undefined) {
        const name = (d as TS.VariableDeclaration).name.getText();
        if (ts.isObjectLiteralExpression(init)) return `const ${name} = { … } as const`;
        if (ts.isArrayLiteralExpression(init)) return `const ${name} = [ … ] as const`;
        if (ts.isNewExpression(init) && this.isLiteral(init)) return `const ${name} = ${init.arguments![0].getText()}, and new Date(${name}) here`;
      }
      if (init !== undefined || !(ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x))) return `const, 'as const', static readonly`;
      x = this.bare(x.expression);
    }
  }

  /** The value of an expression made of the module's names and nothing of the call. */
  // @implements GEN-1, GEN-19-1
  private knownValue(e: TS.Expression): { value: unknown } | undefined {
    const { ts } = this;
    const known = this.lookedUp(e);
    if (known === undefined) return undefined;
    const [x, v] = [this.bare(e), known.value];
    if (x.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(x) && this.binding(x)?.kind === 'value')) return known; // of a function read in place
    // What is nothing now is left out of the statement, as SKIP is: it may be something at another time.
    if (isData(v) || v === undefined) return this.isLiteral(x) ? known : this.changes(e);
    if (v === SKIP) return x.getText() === 'SKIP' || x.getText().endsWith('.SKIP') ? known : this.changes(e);
    if (isColumn(v) && ts.isPropertyAccessExpression(x) && isModel(this.lookedUp(x.expression)?.value)) {
      this.knownValue(x.expression);
      return known;
    }
    if (!isModel(v) && !isColumn(v) && (typeof v !== 'object' || v === null)) return known;
    // A model, an object, a list or a condition is read where it is written, so that what is in it is asked the same.
    const set = this.definition(x);
    const isClass = isModel(v) && (declaredClass(v) === v || declaredClass(v) === (DBModel as unknown as Model));
    if (set === undefined || set === 'enum') return isClass && this.declarationOf(x)?.some((d) => ts.isClassDeclaration(d)) ? known : this.changes(e);
    const made = this.bare(set);
    if (isClass && ts.isCallExpression(made) && ts.isPropertyAccessExpression(made.expression) && made.expression.name.text === 'createDBBase' && isModel(this.knownValue(made.expression.expression)?.value, true)) return known;
    const read = this.value(set);
    return isClass ? known : { value: read };
  }

  /** What declares the name `e` ends with. */
  // @implements GEN-19
  private declarationOf(e: TS.Expression): readonly TS.Declaration[] | undefined {
    const { ts, checker } = this;
    const at = ts.isIdentifier(e) ? this.symbolOf(e) : ts.isPropertyAccessExpression(e) ? checker.getSymbolAtLocation(e.name) : ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) ? checker.getSymbolAtLocation(e.argumentExpression) : undefined;
    const symbol = at !== undefined && (at.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(at) : at;
    return symbol?.valueDeclaration !== undefined ? [symbol.valueDeclaration] : symbol?.declarations;
  }

  /**
   * Does `e` say its value itself, and can nothing change it: a literal, a computation of some, a `const`, a `static
   * readonly` or a member of an enum that is given one? What is not listed here is not, so that no value that changes is
   * kept in the generated code.
   */
  // @implements GEN-19
  private isLiteral(e: TS.Expression): boolean {
    const { ts } = this;
    e = this.bare(e);
    const all = (parts: readonly TS.Expression[]): boolean => parts.every((p) => this.isLiteral(p));
    if (ts.isLiteralExpression(e) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind) || this.isNothing(e)) return true;
    if (ts.isPrefixUnaryExpression(e)) return this.isLiteral(e.operand);
    if (ts.isBinaryExpression(e)) return !writes(ts, e.operatorToken.kind) && all([e.left, e.right]);
    if (ts.isConditionalExpression(e)) return all([e.condition, e.whenTrue, e.whenFalse]);
    if (ts.isTemplateExpression(e)) return all(e.templateSpans.map((s) => s.expression));
    if (ts.isArrayLiteralExpression(e)) return all(e.elements);
    if (ts.isSpreadElement(e)) return this.isLiteral(e.expression);
    if (ts.isNewExpression(e)) return e.expression.getText() === 'Date' && (e.arguments ?? []).length > 0 && all(e.arguments!);
    if (ts.isCallExpression(e)) return ['BigInt', 'Number', 'String', 'Object.freeze'].includes(e.expression.getText()) && all(e.arguments);
    if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => (ts.isPropertyAssignment(p) && this.isLiteral(p.initializer) && (!ts.isComputedPropertyName(p.name) || this.isLiteral(p.name.expression))) || (ts.isShorthandPropertyAssignment(p) && this.isLiteral(p.name)) || (ts.isSpreadAssignment(p) && this.isLiteral(p.expression)));
    if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return false;
    if (ts.isIdentifier(e) && this.binding(e)?.kind === 'value') return true; // an argument of a function read in place
    const set = this.definition(e);
    if (set !== undefined) return set === 'enum' || this.isLiteral(set);
    // `User.TABLE_NAME`, `User.name.columnName`: what the library gives a model.
    if (!ts.isPropertyAccessExpression(e)) return false;
    const on = this.lookedUp(e.expression)?.value;
    return (isColumn(on) || (isModel(on) && e.name.text in DBModel && this.staticOf(on, e.name.text) === undefined)) && this.tryQuietly(() => this.knownValue(e.expression)) !== undefined;
  }

  /** The member of its class, or of one it extends, that `model.name` is: 'unread' where two classes may be it. */
  // @implements GEN-19-1
  private staticOf(model: Model, name: string): TS.ClassElement | 'unread' | undefined {
    const { ts } = this;
    for (let on = model as object | null; on !== null && on !== DBModel; on = Object.getPrototypeOf(on) as object | null) {
      if (!Object.hasOwn(on, name)) continue;
      const declared = Object.hasOwn(on, '_modelName') ? DBModel._nameOfModel(on as typeof DBModel) : (on as { name: string }).name;
      const found = this.values.classesNamed(declared).flatMap((c) => c.members.filter((m) => m.name?.getText() === name && (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) !== 0));
      // What `@model` gives a class is written nowhere.
      return found.length === 1 ? found[0] : found.length === 0 && (name in DBModel || isColumn((on as Record<string, unknown>)[name])) ? undefined : 'unread';
    }
    return undefined;
  }

  /** What a constant, or a member of one, is set to where it is declared; a member of an enum says its value itself. */
  // @implements GEN-19
  private definition(e: TS.Expression): TS.Expression | 'enum' | undefined {
    const set = this.heldBy(e);
    if (set === undefined || set === 'enum') return set;
    return this.values.isPlain(this.checker.getTypeAtLocation(e)) || this.isFixed(set.e, set.readonly) ? set.e : undefined;
  }

  /** {@link definition}, of what may hold an object that can be written to. */
  // @implements GEN-19
  private heldBy(e: TS.Expression): Held | 'enum' | undefined {
    const { ts, checker } = this;
    const [on, key] = ts.isElementAccessExpression(e) ? [e.expression, this.keyAt(e.argumentExpression)] : ts.isPropertyAccessExpression(e) ? [e.expression, e.name.text] : [];
    const model = on === undefined ? undefined : this.lookedUp(on)?.value;
    // `this.GROUP`: the one of the model, not of the class the expression is written in.
    const own = isModel(model) && key !== undefined ? this.staticOf(model, key) : undefined;
    if (own === 'unread') return undefined;
    const d = own ?? this.declarationOf(e)?.[0];
    const at = (set: TS.Expression | undefined): Held | undefined => (set === undefined ? undefined : { e: set, readonly: false });
    if (d !== undefined) {
      if (ts.isEnumMember(d)) return checker.getConstantValue(d) === undefined ? undefined : 'enum';
      if (ts.isBindingElement(d)) return this.taken(d);
      if (ts.isExportAssignment(d)) return at(d.expression);
      if (ts.isVariableDeclaration(d)) {
        // `const X: { a: string } = { a: '' } as const` can be written to.
        const typed = d.type !== undefined && !/^readonly\b/i.test(d.type.getText()) && d.initializer !== undefined && this.isObject(this.bare(d.initializer));
        return ts.isVariableDeclarationList(d.parent) && (d.parent.flags & ts.NodeFlags.Const) !== 0 && !typed ? at(d.initializer) : undefined;
      }
      if (ts.isPropertyDeclaration(d)) return [ts.ModifierFlags.Static, ts.ModifierFlags.Readonly].every((f) => (ts.getCombinedModifierFlags(d) & f) !== 0) ? at(d.initializer) : undefined;
    }
    const set = on === undefined ? undefined : this.member({ e: on, readonly: false }, key, true);
    return set === 'unread' ? undefined : set;
  }

  /** Is `e` an object or a list written out? */
  // @implements GEN-19-1
  private isObject(e: TS.Expression): e is TS.ArrayLiteralExpression | TS.ObjectLiteralExpression {
    return this.ts.isArrayLiteralExpression(e) || this.ts.isObjectLiteralExpression(e);
  }

  /** The key a constant, or a text, is: `STATUS[LIVE]`, `{ [LIVE]: … }`. */
  // @implements GEN-19-1
  private keyAt(e: TS.Expression): string | undefined {
    if (this.ts.isStringLiteralLike(e) || this.ts.isNumericLiteral(e)) return e.text;
    const v = this.isLiteral(e) ? this.value(e) : undefined;
    return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
  }

  /**
   * Can nothing write to the object `e` makes, or to one in it: `as const`, or `Object.freeze(…)` of each? What a name in it
   * holds is asked where it is read. In `as const`, `readonly`, a type given to an object in it lets it be written to.
   */
  // @implements GEN-19-1
  private isFixed(e: TS.Expression, readonly = false): boolean {
    const { ts, checker } = this;
    while (ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
    if (ts.isAsExpression(e)) return e.type.getText() === 'const' ? this.isFixed(e.expression, true) : !this.isObject(this.bare(e)) && this.isFixed(e.expression);
    const held = (of: TS.Expression, fixed: boolean): boolean | undefined =>
      ts.isArrayLiteralExpression(of) ? of.elements.every((x) => this.isFixed(ts.isSpreadElement(x) ? x.expression : x, fixed))
        : ts.isObjectLiteralExpression(of) ? of.properties.every((p) => (ts.isPropertyAssignment(p) ? this.isFixed(p.initializer, fixed) : !ts.isSpreadAssignment(p) || this.isFixed(p.expression, fixed)))
          : undefined;
    const literal = held(e, readonly);
    if (literal !== undefined) return readonly && literal;
    if (ts.isConditionalExpression(e)) return this.isFixed(e.whenTrue, readonly) && this.isFixed(e.whenFalse, readonly);
    if (ts.isBinaryExpression(e)) return this.isFixed(e.left, readonly) && this.isFixed(e.right, readonly);
    if (ts.isNewExpression(e)) return false;
    if (!ts.isCallExpression(e)) return true;
    if (e.expression.getText() === 'Object.freeze' && e.arguments.length === 1) {
      const of = e.arguments[0];
      return held(of, false) ?? (ts.isAsExpression(of) && this.isFixed(of));
    }
    const type = checker.getTypeAtLocation(e);
    return !checker.isArrayType(type) && !checker.isTupleType(type);
  }

  /** What `const { A } = …`, `const [a] = …` takes. */
  // @implements GEN-19
  private taken(d: TS.BindingElement): Held | undefined {
    const { ts } = this;
    if (d.dotDotDotToken !== undefined) return undefined;
    let root: TS.Node = d;
    while (ts.isBindingElement(root)) root = root.parent.parent;
    const { initializer, parent } = root as TS.VariableDeclaration;
    const from = ts.isBindingElement(d.parent.parent) ? this.taken(d.parent.parent) : initializer === undefined ? undefined : { e: initializer, readonly: false };
    if (from === undefined || initializer === undefined || (parent.flags & ts.NodeFlags.Const) === 0) return undefined;
    const given = this.member(from, ts.isArrayBindingPattern(d.parent) ? String(d.parent.elements.indexOf(d)) : keyOf(ts, d.propertyName ?? (d.name as TS.Identifier)), !this.isObject(this.bare(initializer)));
    return given === 'unread' ? undefined : given ?? (d.initializer === undefined ? undefined : { e: d.initializer, readonly: false });
  }

  /**
   * What a member of `on`, an object or a list written out, is set to: nothing where it has none, and 'unread' where it may
   * have one, or may have another later. An object that is not `shared` has no name to write to it by.
   */
  // @implements GEN-19, GEN-19-1
  private member(on: Held, key: string | undefined, shared: boolean): Held | 'unread' | undefined {
    const { ts } = this;
    let { e, readonly } = on;
    let given = false; // a type that lets it be written to
    for (; ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e); e = e.expression) {
      if (!ts.isAsExpression(e)) continue;
      if (e.type.getText() !== 'const') given = this.isObject(this.bare(e));
      readonly = !given && (readonly || e.type.getText() === 'const');
    }
    if (key === undefined) return 'unread';
    if (this.isObject(e) && shared && !readonly) return 'unread';
    if (ts.isArrayLiteralExpression(e)) {
      const item = e.elements.some((x) => ts.isSpreadElement(x)) ? 'unread' : (e.elements[Number(key)] as TS.Expression | undefined);
      return item === 'unread' || item === undefined ? item : { e: item, readonly };
    }
    if (ts.isObjectLiteralExpression(e)) {
      for (const p of [...e.properties].reverse()) {
        const name = p.name === undefined ? undefined : ts.isComputedPropertyName(p.name) ? this.keyAt(p.name.expression) : keyOf(ts, p.name);
        const found = ts.isSpreadAssignment(p) ? this.member({ e: p.expression, readonly }, key, false)
          : name === undefined ? 'unread'
            : name !== key ? undefined
              : ts.isPropertyAssignment(p) ? { e: p.initializer, readonly } : ts.isShorthandPropertyAssignment(p) ? { e: p.name, readonly } : 'unread';
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (ts.isCallExpression(e)) return e.expression.getText() === 'Object.freeze' && e.arguments.length === 1 ? this.member({ e: e.arguments[0], readonly: false }, key, false) : 'unread';
    const set = ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) ? this.heldBy(e) : undefined;
    return set === undefined || set === 'enum' ? 'unread' : this.member(set, key, true);
  }

  // @implements GEN-19
  private lookedUp(e: TS.Expression): { value: unknown } | undefined {
    const { ts } = this;
    e = this.bare(e);
    if (ts.isIdentifier(e)) {
      const b = this.binding(e);
      if (b?.kind === 'value') return b;
      return b === undefined ? this.values.of(e) : undefined;
    }
    if (e.kind === ts.SyntaxKind.ThisKeyword && this.self.length > 0) return { value: this.self[this.self.length - 1] };
    if (ts.isPropertyAccessExpression(e)) {
      const on = this.lookedUp(e.expression);
      return on === undefined || on.value === null || on.value === undefined ? undefined : { value: (on.value as Record<string, unknown>)[e.name.text] };
    }
    if (ts.isElementAccessExpression(e)) {
      const [on, key] = [this.lookedUp(e.expression)?.value, this.keyAt(e.argumentExpression)];
      return key === undefined || typeof on !== 'object' || on === null ? undefined : { value: (on as Record<string, unknown>)[key] };
    }
    return undefined;
  }

  // @implements COND-1
  private pair(p: [unknown, unknown]): unknown {
    if (isColumn(p[0])) {
      if (p[1] instanceof Optional) return [p[0], new Optional(p[1].skipped, this.boundTo([p[0], p[1].value])[1])];
      return this.boundTo(p);
    }
    const column = isAnySqlFragment(p[0]) ? this.columnsIn.get(p[0]) : undefined;
    this.bindAll(p[1], column);
    return p;
  }

  /** Every argument in `v` is compared with `column`. */
  // @implements COND-14
  private bindAll(v: unknown, column: Column | undefined): void {
    if (column === undefined) return;
    if (Array.isArray(v)) v.forEach((x) => this.bindAll(x, column));
    else if (v instanceof Optional) this.bindAll(v.value, column);
    else if (v instanceof Dyn) v.bindTo(this.emit.sqlTypeOf(column));
  }

  /** The column an `` sql`${User.age} > ?` `` compares. */
  private readonly columnsIn = new WeakMap<object, Column>();

  // @implements COND-2, COND-14
  private tagged(e: TS.TaggedTemplateExpression): unknown {
    const { ts } = this;
    const tag = this.knownValue(e.tag)?.value;
    if (typeof tag !== 'function') return this.no(e, this.whyNot(e));
    const parts = ts.isNoSubstitutionTemplateLiteral(e.template) ? [e.template.text] : [e.template.head.text, ...e.template.templateSpans.map((s) => s.literal.text)];
    const holes = ts.isNoSubstitutionTemplateLiteral(e.template) ? [] : e.template.templateSpans.map((s) => this.value(s.expression));
    // A value is compared with the column written before it.
    const columns = [...holes];
    const before = (i: number): Column | undefined => (columns.slice(0, i).reverse().find((h) => isColumn(h)) ?? columns.find((h) => isColumn(h))) as Column | undefined;
    holes.forEach((h, i) => {
      const compared = h instanceof Dyn ? before(i) : undefined;
      if (compared !== undefined) (h as Dyn).bindTo(this.emit.sqlTypeOf(compared));
    });
    if (holes.some((h) => h instanceof Optional)) return this.no(e, `leave the whole condition out with '? … : SKIP'`);
    const make = (texts: readonly string[], values: readonly unknown[]): unknown =>
      (tag as (s: TemplateStringsArray, ...v: unknown[]) => unknown)(Object.assign([...texts], { raw: [...texts] }) as unknown as TemplateStringsArray, ...values);
    // `${User.id} IN (${ids})` alone is a condition of the column; elsewhere a list is written where it is.
    if (!(holes.length === 2 && isColumn(holes[0]) && parts[0] === '' && /^\s*\)\s*$/.test(parts[2]))) {
      holes.forEach((h, i) => {
        if (!(h instanceof Dyn) || !h.isList) return;
        const [, head, not] = /^([\s\S]*?)\s+(NOT\s+)?IN\s*\(\s*$/i.exec(parts[i]) ?? [];
        const [, rest] = /^\s*\)([\s\S]*)$/.exec(parts[i + 1]) ?? [];
        if (head === undefined || rest === undefined) return this.no(e, `the list '${h.expr.text}' is one value of the statement: write it as '… IN (\${${h.expr.text}})'`);
        // The column the list is compared with is the hole before it, which is then written with the list, or the end of the text.
        const hole = head === '' && i > 0 && isColumn(columns[i - 1]) && COLUMN_LAST.test(`${parts[i - 1]}c`);
        const [, ahead = head, column = ''] = hole ? [undefined, '', String(columns[i - 1])] : (COLUMN_LAST.exec(head) ?? []);
        if (hole) holes[i - 1] = make([''], []);
        const { sql, more } = h.among(not !== undefined, column, hole ? this.emit.sqlTypeOf(columns[i - 1] as Column) : this.emit.typeNamed(this.reading, column));
        [parts[i], holes[i], parts[i + 1]] = [ahead, make(sql.split('?'), [h, ...more]), rest];
      });
    }
    const out = make(parts, holes);
    const at = parts.findIndex((p) => p.includes('?'));
    const column = before(at < 0 ? 0 : at);
    if (column !== undefined && typeof out === 'object' && out !== null) this.columnsIn.set(out, column);
    return out;
  }

  /** A function of the library is called; a method of a model that only returns an expression is read in place. */
  // @implements COND-8, COND-10
  private called(e: TS.CallExpression): unknown {
    const { ts } = this;
    const callee = this.bare(e.expression);
    if (ts.isPropertyAccessExpression(callee)) {
      const on = this.lookedUp(callee.expression) ?? (ts.isCallExpression(this.bare(callee.expression)) ? { value: this.value(callee.expression) } : undefined);
      const f = (on?.value as Record<string, unknown> | undefined)?.[callee.name.text];
      if (on !== undefined && typeof f === 'function') {
        if (isColumn(on.value) || isModel(on.value)) this.knownValue(callee.expression);
        if (callee.name.text === 'makeLikeString') return this.likeText(e);
        if (f === sql.ref || f === sql.raw) {
          const [of] = e.arguments.map((x) => this.value(x));
          return of instanceof Dyn ? this.no(e, `the text of a statement is a constant here: write it in the sql template itself, and ${EACH}`) : (f as (x: unknown) => unknown)(of);
        }
        if (isColumn(on.value)) return this.compared(on.value, callee.name.text, e);
        if ((isModel(on.value) && f === (DBModel as unknown as Record<string, unknown>)[callee.name.text] && BUILDERS.has(callee.name.text))) {
          const args = e.arguments.map((a) => this.value(a));
          const name = callee.name.text;
          if (name === 'withQuery' && !isAnySqlFragment(args[0]) && typeof (args[0] as { sql?: unknown }).sql !== 'string') return this.no(e, this.whyNot(e));
          // Its conditions are the last argument: of `inSubquery` after the keys, of `exists` the only one.
          const at = name === 'inSubquery' || name === 'notInSubquery' ? 1 : 0;
          if (SUBQUERIES.has(name) && holdsSubqueryWithOptional(args[at])) return this.no(e, `SKIP inside a subquery of a subquery has no form in the generated code: write the inner conditions in every call, or compare the column of this subquery itself`);
          if (SUBQUERIES.has(name) && hasOptional(args[at])) return withOptional((f as (...a: unknown[]) => unknown).bind(on.value), args, at, (pair) => this.boundTo(pair));
          return (f as (...a: unknown[]) => unknown).apply(on.value, args);
        }
        if (isModel(on.value)) return this.inPlace(e, on.value);
      }
    } else {
      const f = this.knownValue(callee)?.value;
      if (f === dbIn) return this.value(e.arguments[0]);
      if (typeof f === 'function' && CASTS.has(f) && e.arguments.length > 0 && this.isDbIn(e.arguments[0])) return this.no(e, 'a list is not one value: give the list to the cast without dbIn()');
      if (typeof f === 'function' && CASTS.has(f)) {
        const [given, ...how] = e.arguments.map((a) => this.value(a));
        if (!how.every(isConstant)) return this.no(e, 'the type of a cast, and its operator, are constants here');
        const list = Array.isArray(given) && given.some((x) => x instanceof Dyn) ? this.no(e, 'write the list as an argument, or of constants') : given;
        if (!(list instanceof Dyn && list.isList)) return f(list, ...how);
        if (f === dbCastIn || f === dbUuidIn) return list.castTo(f === dbUuidIn ? 'uuid' : (how[0] as string));
        // As `DBCast` has it: a list is one value of an array or a JSON type alone, and never on MySQL.
        const one = f === dbCast && this.emit.dialect !== 'mysql' && typeHoldsList(how[0] as string);
        return one ? f(list, ...how) : this.no(e, 'a list is not one value: cast its elements with dbCastIn()');
      }
      if (typeof f === 'function' && VALUES.has(f)) return f(...e.arguments.map((a) => this.value(a)));
      if (typeof f === 'function' && (f.name === 'formatLocalDate' || f.name === 'formatUTCDate')) return this.dyn(this.dateText(e, f.name));
    }
    return this.saying === undefined || this.isLiteral(e) ? this.dyn(this.text(e)) : this.changes(e);
  }

  /** Is it `dbIn(…)`, which is the list itself in the generated code? */
  // @implements SQL-2
  private isDbIn(e: TS.Expression): boolean {
    const at = this.bare(e);
    return this.ts.isCallExpression(at) && this.knownValue(this.bare(at.expression))?.value === dbIn;
  }

  /** `User.age.gt(min)`, `User.id.in(ids)`, `User.id.desc()`. */
  // @implements COND-10, SQL-2
  private compared(column: Column, name: string, e: TS.CallExpression): unknown {
    const args = e.arguments.map((a) => this.boundTo([column, this.value(a)])[1]);
    // A list known at the call is one value, of a predicate that takes it.
    if ((name === 'in' || name === 'notIn') && args[0] instanceof Dyn) return conditionOn(column, `${column.columnName} ${name === 'in' ? 'IN' : 'NOT IN'} (?)`, args[0]);
    if (name === 'eq') return conditionOn(column, column.columnName, args[0]);
    return (column as unknown as Record<string, (...a: unknown[]) => unknown>)[name](...args);
  }

  /** `Model.makeLikeString(text, front, back)`. */
  // @implements COND-4
  private likeText(e: TS.CallExpression): unknown {
    const [text, front, back] = [this.value(e.arguments[0]), ...[1, 2].map((i) => (e.arguments[i] === undefined ? true : this.value(e.arguments[i])))];
    if (typeof front !== 'boolean' || typeof back !== 'boolean') return this.no(e, 'where the wildcards go is a constant here');
    if (typeof text === 'string') return DBModel.makeLikeString(text, front, back);
    return text instanceof Dyn ? this.dyn(expr(`Db.likeText(${text.expr.text}, ${front}, ${back})`, 'string')) : this.no(e, this.whyNot(e));
  }

  /** `formatLocalDate(date)` / `formatUTCDate(date)`. */
  // @implements COL-7
  private dateText(e: TS.CallExpression, name: string): Expr {
    const date = this.value(e.arguments[0]);
    const text = date instanceof Dyn ? date.expr.text : this.no(e, this.whyNot(e));
    return expr(`Db.dateText(${text}, "${name === 'formatLocalDate' ? 'localDate' : 'utcDate'}")`, 'string');
  }

  // @implements GEN-1
  private inPlace(e: TS.CallExpression, self: unknown): unknown {
    const { ts } = this;
    const d = isModel(self) && ts.isPropertyAccessExpression(e.expression) ? this.staticOf(self, e.expression.name.text) : undefined;
    if (d === 'unread') return this.no(e, `two models are named as the one that has '${e.expression.getText()}'`);
    const only = d !== undefined && ts.isMethodDeclaration(d) && d.body?.statements.length === 1 ? d.body.statements[0] : undefined;
    if (d === undefined || !ts.isMethodDeclaration(d) || only === undefined || !ts.isReturnStatement(only) || only.expression === undefined) {
      return this.no(e, `'${e.expression.getText()}' is read here only when it is one 'return'`);
    }
    d.parameters.forEach((p, i) => {
      if (ts.isParameter(p) && (p.dotDotDotToken !== undefined || (p.initializer !== undefined && e.arguments[i] === undefined))) this.no(e, `'${e.expression.getText()}' is read here with every argument given`);
      if (ts.isIdentifier(p.name)) this.bind(p.name as TS.Identifier, { kind: 'value', value: e.arguments[i] === undefined ? undefined : this.value(e.arguments[i]) });
    });
    this.self.push(self);
    try {
      return this.value(only.expression);
    } finally {
      this.self.pop();
    }
  }

  // @implements COND-6
  private isSkip(e: TS.Expression): boolean {
    const v = this.knownValue(e);
    return v !== undefined && v.value === SKIP;
  }

  // ── conditions of `? :` ──────────────────────────────────────────────────────────────────────────

  /** `e` as JavaScript tests it: a string is not empty, a number is not 0. */
  // @implements COND-6
  private holds(e: TS.Expression): string {
    const { ts } = this;
    e = this.bare(e);
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return this.negated(e.operand);
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      const { left, right, operatorToken } = e;
      const first = this.holds(left);
      return `(${first} ${operatorToken.getText()} ${this.aside(() => this.knowing(left, operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken, () => this.holds(right)))})`;
    }
    const x = this.text(e);
    const base = nonNull(x.type);
    const present = base === x.type ? [] : [`${x.text} !== null`];
    if (base === 'bool') return present.length === 0 ? x.text : `(${present[0]} && ${x.text} === true)`;
    if (base === 'string') return this.both([...present, `${x.text} !== ""`]);
    if (base === 'int' || base === 'float') return this.both([...present, `${x.text} !== ${base === 'int' ? '0' : '0.0'}`]);
    return present.length === 0 ? 'true' : present[0];
  }

  /** `read` reads what runs only when `c` holds, or only when it does not: the rows it has tested are there. */
  // @implements GEN-4
  private knowing<T>(c: TS.Expression, holds: boolean, read: () => T): T {
    const rows = this.foundBy(c, holds).filter((row) => !row.present);
    for (const row of rows) row.present = true;
    try {
      return read();
    } finally {
      for (const row of rows) row.present = false;
    }
  }

  /** The rows that are there when `c` holds, or when it does not. */
  // @implements GEN-4
  private foundBy(c: TS.Expression, holds: boolean): OneRow[] {
    const { ts } = this;
    const K = ts.SyntaxKind;
    c = this.bare(c);
    if (ts.isIdentifier(c)) {
      const b = holds ? this.binding(c) : undefined;
      return b?.kind === 'one' ? [b.row] : [];
    }
    if (ts.isPrefixUnaryExpression(c) && c.operator === K.ExclamationToken) return this.foundBy(c.operand, !holds);
    if (!ts.isBinaryExpression(c)) return [];
    const op = c.operatorToken.kind;
    if (op === (holds ? K.AmpersandAmpersandToken : K.BarBarToken)) return [...this.foundBy(c.left, holds), ...this.foundBy(c.right, holds)];
    const differs = op === K.ExclamationEqualsToken || op === K.ExclamationEqualsEqualsToken;
    return this.isNothing(c.right) && (differs || op === K.EqualsEqualsToken || op === K.EqualsEqualsEqualsToken) && differs === holds ? this.foundBy(c.left, true) : [];
  }

  // @implements GEN-1
  private both(tests: readonly string[]): string {
    return tests.length === 1 ? tests[0] : `(${tests.join(' && ')})`;
  }

  // @implements COND-6
  private negated(e: TS.Expression): string {
    const { ts } = this;
    e = this.bare(e);
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return this.holds(e.operand);
    const x = this.holds(e);
    const [, left, op, right] = /^([\w.?]+) (===|!==) ([\w".-]+)$/.exec(x) ?? [];
    return op === undefined ? `!${x.startsWith('(') ? x : `(${x})`}` : `${left} ${op === '===' ? '!==' : '==='} ${right}`;
  }

  // ── expressions carried over ─────────────────────────────────────────────────────────────────────

  /** `e` in the generated code. */
  // @implements GEN-1, GEN-4-1
  private text(e: TS.Expression): Expr {
    const { ts } = this;
    e = this.bare(e);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return expr(JSON.stringify(e.text), 'string');
    if (ts.isNumericLiteral(e)) return expr(e.text, Number.isInteger(Number(e.text)) ? 'int' : 'float');
    if (ts.isBigIntLiteral(e)) return expr(e.text.slice(0, -1), 'int');
    if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return expr(e.getText(), 'bool');
    if (this.isNothing(e)) return expr('null', 'null');
    if (ts.isIdentifier(e)) return this.named1(e);
    if (ts.isPropertyAccessExpression(e)) {
      const v = this.knownValue(e)?.value;
      if (v !== undefined && isConstant(v)) return this.emit.constant(v);
      return this.field(e);
    }
    if (ts.isElementAccessExpression(e)) {
      const v = this.knownValue(e)?.value;
      if (v !== undefined && isConstant(v)) return this.emit.constant(v);
    }
    if (ts.isElementAccessExpression(e)) return this.writtenKey(e) ?? this.no(e, `take the element where the method is called`);
    if (ts.isTemplateExpression(e)) {
      const parts = e.templateSpans.map((s) => {
        const hole = this.text(s.expression);
        if (nonNull(hole.type) !== 'string') this.no(s, `only a string is put into a text here; '${s.expression.getText()}' is not one`);
        return `\${${nonNull(hole.type) === hole.type ? hole.text : `${hole.text} ?? ""`}}${templateText(s.literal.text)}`;
      });
      return expr(`\`${templateText(e.head.text)}${parts.join('')}\``, 'string');
    }
    if (ts.isObjectLiteralExpression(e)) {
      const obj: Record<string, PType> = {};
      const parts = e.properties.map((p) => {
        const init = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : this.no(p, 'write the fields out');
        const x = this.text(init);
        const key = (p.name as TS.Identifier).text;
        obj[key] = x.type;
        return `${/^\w+$/.test(key) ? key : JSON.stringify(key)}: ${x.text}`;
      });
      return expr(`{ ${parts.join(', ')} }`, this.emit.resultType(obj));
    }
    if (ts.isArrayLiteralExpression(e)) {
      const items = e.elements.map((x) => this.text(x));
      return expr(`[${items.map((x) => x.text).join(', ')}]`, { arr: items[0]?.type ?? 'null' });
    }
    if (ts.isConditionalExpression(e)) {
      const asked = this.holds(e.condition);
      const [yes, no] = this.aside(() => [this.knowing(e.condition, true, () => this.text(e.whenTrue)), this.knowing(e.condition, false, () => this.text(e.whenFalse))]);
      return expr(`(${asked} ? ${yes.text} : ${no.text})`, yes.type === 'null' ? orNull(no.type) : no.type === 'null' ? orNull(yes.type) : yes.type);
    }
    if (ts.isPrefixUnaryExpression(e)) {
      if (e.operator === ts.SyntaxKind.ExclamationToken) return expr(this.negated(e.operand), 'bool');
      const x = this.text(e.operand);
      return expr(`${ts.tokenToString(e.operator)}${x.text}`, x.type);
    }
    if (ts.isBinaryExpression(e)) return this.binary(e);
    if (ts.isNewExpression(e) && e.expression.getText() === 'Date' && (e.arguments?.length ?? 0) === 0) return expr('Db.now()', 'time');
    if (ts.isCallExpression(e)) return this.callText(e);
    return this.no(e, this.whyNot(e));
  }

  // @implements GEN-1
  private named1(e: TS.Identifier): Expr {
    const b = this.binding(e);
    switch (b?.kind) {
      case 'expr':
        return b.expr;
      case 'node':
        return this.text(b.node);
      case 'value':
        return b.value instanceof Dyn ? b.value.expr : this.emit.constant(b.value);
      case 'one':
        return b.row.present ? this.required(b.row) : this.nullable(b.row);
      case 'written':
        return b.written.keys === undefined ? expr('null', 'null') : this.emit.pkeyResult(b.written.keys);
      case 'failed':
        throw new Failures([]);
      case 'executed':
        return this.no(e, WITH_NO_TYPE);
      case 'chunk':
        return this.no(e, `a chunk is written with createMany / updateMany`);
    }
    const v = this.knownValue(e)?.value;
    if (v !== undefined && isConstant(v)) return this.emit.constant(v);
    return this.text(this.constantOf(e));
  }

  /** What a `const` its module does not export is set to. */
  // @implements GEN-1, GEN-19-1
  private constantOf(e: TS.Identifier): TS.Expression {
    const { ts } = this;
    const set = this.definition(e);
    if (set !== undefined && set !== 'enum') return set;
    const d = this.checker.getSymbolAtLocation(e)?.valueDeclaration;
    return d !== undefined && (ts.isVariableDeclaration(d) || ts.isBindingElement(d)) ? this.changes(e) : this.no(e, `'${e.text}' is not known here; pass it as an argument, or export it from its module`);
  }

  // @implements GEN-1
  private binary(e: TS.BinaryExpression): Expr {
    const { ts } = this;
    const K = ts.SyntaxKind;
    const given = e.operatorToken.kind;
    // `x != null`: the generated code has one nothing.
    const loose = this.isNothing(e.right) ? ({ [K.EqualsEqualsToken]: K.EqualsEqualsEqualsToken, [K.ExclamationEqualsToken]: K.ExclamationEqualsEqualsToken } as Partial<Record<TS.SyntaxKind, TS.SyntaxKind>>)[given] : undefined;
    const op = loose ?? given;
    if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) return expr(this.holds(e), 'bool');
    const [l, r] = [this.text(e.left), op === K.QuestionQuestionToken ? this.aside(() => this.text(e.right)) : this.text(e.right)];
    // Go, Python, PHP and Rust have one nothing: there a `null` and an `undefined` that `===` tells apart are equal.
    if (given === K.EqualsEqualsEqualsToken || given === K.ExclamationEqualsEqualsToken) {
      const [a, b] = [this.nothings(e.left, l), this.nothings(e.right, r)];
      if ((a.null && b.undefined) || (a.undefined && b.null)) return this.no(e, `'${e.getText()}' tells null from undefined, which the other languages have as one; test with '== null'`);
    }
    // Only TypeScript has another nothing than null, in a field of an argument.
    if (op === K.QuestionQuestionToken && r.type === 'null' && this.emit.language !== 'typescript') return l;
    const compares = [K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.LessThanToken, K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken].includes(op);
    const type: PType = compares ? 'bool' : op === K.QuestionQuestionToken ? (nonNull(r.type) === r.type && r.type !== 'null' ? nonNull(l.type) : l.type) : nonNull(l.type);
    if (!compares && op !== K.QuestionQuestionToken && ![K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken].includes(op)) return this.no(e, this.whyNot(e));
    const computes = !compares && op !== K.QuestionQuestionToken;
    const [a, b] = ([[l, e.left], [r, e.right]] as const).map(([x, at]) => {
      if (!computes || !this.emit.passesRows || nonNull(x.type) === x.type || this.declaresNull(at)) return x.text;
      if (this.rows > 0 || this.sides > 0) return this.no(at, `a null in this column has no form in the generated code where it is computed with in some rows or calls only; declare the property with '| null' and test it, or compute it first ('const x = …')`);
      return this.emit.there(x).text;
    });
    return expr(`(${a} ${ts.tokenToString(op)} ${b})`, type);
  }

  // @implements GEN-4
  private isNothing(e: TS.Expression): boolean {
    return e.kind === this.ts.SyntaxKind.NullKeyword || (this.ts.isIdentifier(e) && e.text === 'undefined');
  }

  /** Which of the two nothings `e` may be at run time. A column of a row is the database's `null`, however it is declared. */
  // @implements GEN-4, GEN-19
  private nothings(e: TS.Expression, x: Expr): { readonly null: boolean; readonly undefined: boolean } {
    if (x.column === true) return { null: true, undefined: x.chained === true };
    const type = this.checker.getTypeAtLocation(this.bare(e));
    const flags = (type.isUnion() ? type.types : [type]).reduce((all, t) => all | t.flags, 0);
    return { null: (flags & this.ts.TypeFlags.Null) !== 0, undefined: (flags & this.ts.TypeFlags.Undefined) !== 0 };
  }

  /** Is the property declared to hold null? The method has tested it then, where it computes with it. */
  // @implements GEN-4
  private declaresNull(e: TS.Expression): boolean {
    const { ts, checker } = this;
    const at = this.bare(e);
    const property = ts.isPropertyAccessExpression(at) ? checker.getSymbolAtLocation(at.name) : undefined;
    const type = property === undefined ? undefined : checker.getTypeOfSymbol(property);
    return type !== undefined && checker.getNonNullableType(type) !== type;
  }

  /** `read` reads what runs in some calls only. */
  // @implements GEN-1
  private aside<T>(read: () => T): T {
    this.sides++;
    try {
      return read();
    } finally {
      this.sides--;
    }
  }

  // @implements GEN-1, REL-1
  private callText(e: TS.CallExpression): Expr {
    const { ts } = this;
    if (e.expression.getText() === 'Promise.all') {
      const list = this.bare(e.arguments[0]);
      return ts.isArrayLiteralExpression(list) ? this.no(e, `take the results out by name ('const [a, b] = await Promise.all([…])')`) : this.text(list);
    }
    if (this.libraryCall(e) !== undefined) return this.no(e, this.inRow(e) ? 'one statement per row; read them all at once with a relation, or with a list of keys' : this.whyNot(e));
    const f = this.knownValue(e.expression)?.value;
    if (typeof f === 'function' && (f.name === 'formatLocalDate' || f.name === 'formatUTCDate')) return this.dateText(e, f.name);
    const m = this.mapped(e);
    if (m !== undefined) {
      const x = m.within(() => this.text(m.body));
      return expr(`${m.source.text}.map((${m.param}) => ${ts.isObjectLiteralExpression(this.bare(m.body)) ? `(${x.text})` : x.text})`, { arr: x.type });
    }
    return this.no(e, this.whyNot(e));
  }

  /** Is `e` in a function run once per row? */
  // @implements REL-1
  private inRow(e: TS.Node): boolean {
    for (let n = e.parent; n !== this.method; n = n.parent) if (this.ts.isArrowFunction(n) && this.scopeOf(n.parent) === undefined) return true;
    return false;
  }

  /** `row.name`: a column of a row (by the name of its property), a relation it loaded, or a field of an argument. */
  // @implements GEN-4, COL-5
  private field(at: TS.PropertyAccessExpression): Expr {
    const { ts } = this;
    const name = at.name.text;
    const on = this.bare(at.expression);
    const b = ts.isIdentifier(on) ? this.binding(on) : ts.isCallExpression(on) && this.executes(on) && name === 'rowCount' ? this.execute(on, 'rowCount') : undefined;
    if (b?.kind === 'executed') return name === 'rowCount' ? b.rowCount : this.no(at, WITH_NO_TYPE);
    // `row.name` of a row that may be missing fails when it is, unless it is written `row?.name`, or after a test: `row ? row.name : …`.
    const asked = at.questionDotToken !== undefined || (b?.kind === 'one' && !b.row.present && this.tested(on as TS.Identifier));
    const row = b?.kind === 'one' && !asked ? this.required(b.row) : this.text(at.expression);
    const of = row;
    const type = nonNull(of.type);
    if (name === 'length' && elementOf(type) !== undefined) return expr(`${of.text}.length`, 'int');
    if (typeof type !== 'object' || !('obj' in type)) return this.no(at, this.whyNot(at));
    const { name: key, ...json } = this.emit.columnOfProperty(type.name, name);
    const field = (type as RowType).obj[key];
    const held = field === undefined ? this.emit.heldRelation(type as RowType, key, of.text) : undefined;
    if (field === undefined && held === undefined) return this.no(at, `'${at.expression.getText()}' has no '${name}' here: it is not read (check 'select'), or not a column`);
    this.relation(at);
    if (held !== undefined) {
      if (of.called) return this.no(at, `'${at.getText()}' is a relation of a relation here, which has no form in the generated code; read those rows in a statement of their own`);
      if (type === of.type) return held;
      if (!asked) return this.no(at, `'${of.text}' may be null; write '${at.expression.getText()}?.${name}'`);
      return expr(`(${of.text} === null ? null : ${held.text})`, orNull(held.type));
    }
    const column = this.originOf(at.expression) !== undefined ? { column: true as const, ...json } : {};
    if (type === of.type) return { ...expr(`${of.text}.${key}`, field), ...column, ...(of === row ? {} : { of: { row, key } }) };
    if (!asked) return this.no(at, `'${of.text}' may be null; write '${at.expression.getText()}?.${name}'`);
    if (of.called) return { ...expr(this.ofCalled(of.text, key, field, at), orNull(field)), ...column, chained: true };
    return { ...expr(`(${of.text}?.${key} ?? null)`, orNull(field)), ...column, ...(ts.isOptionalChain(at) ? { chained: true as const } : {}) };
  }

  /** The column `key` of `row`, a call: `null` when there is no row. The row is the element of a list of one, which has a name. */
  // @implements REL-8, GEN-16
  private ofCalled(row: string, key: string, field: PType, at: TS.Node): string {
    const own = nonNull(field);
    if (typeof own !== 'string' || own === 'null') return this.no(at, `'${at.getText()}' has no form in the generated code; compute it where the method is called`);
    const type = this.emit.typed(own);
    return `Db.first<${type}>(Db.distinct<${type}>([${row}].map((x) => x?.${key} ?? null)))`;
  }

  /** Is `e`, a variable that may be null, read where the program has found that it is not? */
  // @implements GEN-1
  private tested(e: TS.Identifier): boolean {
    const { checker } = this;
    const type = checker.getTypeAtLocation(e);
    const declared = checker.getSymbolAtLocation(e)?.valueDeclaration;
    return checker.getNonNullableType(type) === type && declared !== undefined && checker.getNonNullableType(checker.getTypeAtLocation(declared)) !== checker.getTypeAtLocation(declared);
  }

  /** `created.values[0][0]`. */
  // @implements GEN-5
  private writtenKey(e: TS.ElementAccessExpression): Expr | undefined {
    const { ts } = this;
    const inner = this.bare(e.expression);
    if (!ts.isElementAccessExpression(inner)) return undefined;
    const values = this.bare(inner.expression);
    if (!ts.isPropertyAccessExpression(values) || values.name.text !== 'values') return undefined;
    const from = this.bare(values.expression);
    const b = ts.isIdentifier(from) ? this.binding(from) : undefined;
    if (b?.kind !== 'written' || b.written.keys === undefined) return undefined;
    const [row, col] = [this.value(inner.argumentExpression), this.value(e.argumentExpression)];
    const column = typeof col === 'number' ? Object.keys(b.written.keys.row.obj)[col] : undefined;
    if (row !== 0 || column === undefined) return this.no(e, `write ${from.getText()}.values[0][0]; for more rows, give the result to findById`);
    return this.emit.writtenValue(b.written.keys, column);
  }
}

type Documents = Pick<EmitContext, 'isDocument' | 'isRecord'>;

/**
 * An argument as the generated method takes it: every integer is a bigint, a Date its ISO text, and an argument left out is
 * `null`. A document says which of its {@link RowType.gaps} it does not have, and keeps what was given.
 */
// @implements GEN-11, GEN-4-1
function givenText(name: string, type: PType, documents: Documents): string {
  const base = nonNull(type);
  const text = base === 'int' ? `BigInt(${name})` : insideText(name, base, documents);
  if (base === type) return text;
  return text === name ? `${name} ?? null` : `${name} == null ? null : ${text}`;
}

/** `v`, with what {@link givenText} says of what is in it. */
// @implements GEN-12-4
function insideText(v: string, type: PType, documents: Documents): string {
  if (type === 'time') return `${v}.toISOString()`;
  if (typeof type === 'string') return v;
  if ('opt' in type) {
    const x = insideText(v, type.opt, documents);
    return x === v ? v : `${v} == null ? null : ${x}`;
  }
  if ('arr' in type) {
    const x = insideText('x', type.arr, documents);
    return x === 'x' ? v : `${v}.map((x) => (${x}))`;
  }
  const fields = Object.entries(type.obj).map(([name, t]) => [name, `${v}.${name}`, insideText(`${v}.${name}`, t, documents)]).filter(([, own, x]) => x !== own);
  if (documents.isDocument(type)) fields.push([ABSENT, '', `g.absent(${v}, ${JSON.stringify(type.gaps!.join(','))})`]);
  if (documents.isRecord(type)) fields.push([GIVEN, '', v]);
  return fields.length === 0 ? v : `{ ...${v}, ${fields.map(([name, , x]) => `${name}: ${x}`).join(', ')} }`;
}

/** Is it `=`, `+=`, …, or the comma? */
// @implements GEN-19-1
function writes(ts: typeof TS, op: TS.SyntaxKind): boolean {
  return op === ts.SyntaxKind.CommaToken || (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment);
}

/** The name `e` gives a member by: `.a`, `['a']`, `[0]`. */
// @implements GEN-19
function keyOf(ts: typeof TS, e: TS.Node): string | undefined {
  return ts.isIdentifier(e) || ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) ? e.text : undefined;
}

/** What makes a value of a condition or of a write. */
// @implements COND-8
const VALUES = new Set<unknown>([parentRef, dbNull, dbNotNull, dbTrue, dbFalse, dbNow, dbRaw, dbDynamic, dbImmediate]);

/** What gives a value of a condition, or of a write, a type. */
// @implements COND-8
const CASTS = new Set<unknown>([dbCast, dbCastIn, dbUuid, dbUuidIn]);

/** What a model builds conditions with. */
// @implements COND-3, COND-5, QM-1
const BUILDERS = new Set(['or', 'inSubquery', 'notInSubquery', 'exists', 'notExists', 'withQuery', 'asModel']);
// @implements COND-5, COND-6
const SUBQUERIES = new Set(['inSubquery', 'notInSubquery', 'exists', 'notExists']);

// @implements GEN-1
function isModel(v: unknown, orBase = false): v is Model {
  return typeof v === 'function' && ((v as { prototype?: unknown }).prototype instanceof DBModel || (orBase && v === DBModel));
}

// @implements GEN-1
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype && !isAnySqlFragment(v) && !isOrCond(v as never);
}

/** A value of the application, not a thing of the library or a function. */
// @implements GEN-19
function isData(v: unknown): boolean {
  return isConstant(v) || v instanceof Date || (Array.isArray(v) && v.length > 0 && v.every(isData));
}

// @implements GEN-1
function isConstant(v: unknown): boolean {
  return v === null || ['string', 'number', 'bigint', 'boolean'].includes(typeof v);
}

// @implements COND-6
function holdsSubqueryWithOptional(v: unknown): boolean {
  if (v instanceof SubqueryWithOptional) return true;
  if (v instanceof Optional) return holdsSubqueryWithOptional(v.value);
  return Array.isArray(v) && !(v instanceof DBToken) && v.some(holdsSubqueryWithOptional);
}

// @implements COND-6
function hasOptional(v: unknown): boolean {
  if (v instanceof Optional || v instanceof SubqueryWithOptional) return true;
  return Array.isArray(v) && !(v instanceof DBToken) && v.some(hasOptional);
}

// @implements CRUD-6
function columnsIn(v: unknown): Column[] {
  return (Array.isArray(v) ? v : [v]) as Column[];
}

// @implements GEN-1
function templateText(t: string): string {
  return t.replace(/[\\`]|\$\{/g, '\\$&');
}

/** Every name declared in a method, which the generated code's own names keep clear of. */
// @implements GEN-1
function localNames(ts: typeof TS, body: TS.Node): string[] {
  const names: string[] = [];
  const visit = (n: TS.Node): void => {
    if (ts.isParameter(n) && ts.isIdentifier(n.name)) names.push(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(body);
  return names;
}

// @implements GEN-1
function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
