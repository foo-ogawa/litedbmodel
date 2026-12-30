/**
 * @fileoverview Report a connection that `transaction({ connection })` cannot run on.
 * @description
 * These forms are reported, all decided from what is written:
 *
 *  - the connection was acquired from another database: `X.acquireConnection()` passed to
 *    `Y.transaction()`, where `X` and `Y` descend from different `createDBBase()` calls (or one of them
 *    from `DBModel` alone);
 *  - BEGIN was already sent on the connection, or with `execute()` of the same database, in the same
 *    function: `transaction()` sends its own. BEGIN counts when it is a statement of its own in a block
 *    that holds the `transaction()` call.
 *
 * A class is followed through `extends` and `const` declarations — across files with type-aware linting,
 * within the file without it. Where a database cannot be decided, nothing is reported.
 */

// @implements TX-7-2
"use strict";

/** The database of a model that no `createDBBase()` stands above. */
// @implements TX-7-2
const DEFAULT_BASE = Object.freeze({ key: "DBModel", name: "DBModel" });

// @implements TX-7-2
const memberCall = (node, method) =>
  node && node.type === "CallExpression" && node.callee.type === "MemberExpression" &&
  !node.callee.computed && node.callee.property.name === method ? node.callee.object : null;

/** `begin`, `end`, or null for the text of a statement written as one literal. */
// @implements TX-7-2
const transactionStatement = (node) => {
  let text = null;
  if (node && node.type === "Literal" && typeof node.value === "string") text = node.value;
  else if (node && node.type === "TemplateLiteral" && node.expressions.length === 0) text = node.quasis[0].value.cooked;
  if (text === null) return null;
  // A text of more than one statement may end what it begins, so it counts as an end.
  if (/^\s*(BEGIN|START\s+TRANSACTION)\b/i.test(text)) return /;\s*\S/.test(text) ? "end" : "begin";
  if (/^\s*(COMMIT|END|ABORT|ROLLBACK)\b(?!\s+TO\b)/i.test(text)) return "end";
  return null;
};

/** The block a call that is a statement of its own stands in; null for any other call. */
// @implements TX-7-2
const blockOfStatement = (node) => {
  const value = node.parent.type === "AwaitExpression" ? node.parent : node;
  if (value.parent.type !== "ExpressionStatement") return null;
  const block = value.parent.parent;
  return /^(BlockStatement|Program|SwitchCase|StaticBlock)$/.test(block.type) ? block : null;
};

/** The expression a cast or an assertion is written around. */
// @implements TX-7-2
const uncast = (node) => {
  let at = node;
  while (at && /^TS(As|Satisfies|NonNull)Expression$/.test(at.type)) at = at.expression;
  return at;
};

// @implements TX-7-2
const enclosingFunction = (node) => {
  let at = node.parent;
  while (at && !/Function|^Program$/.test(at.type)) at = at.parent;
  return at;
};

/** @type {import('eslint').Rule.RuleModule} */
// @implements TX-7-2
module.exports = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow passing transaction() a connection of another database, or one BEGIN was sent on",
      category: "Possible Errors",
      recommended: true,
    },
    schema: [],
    messages: {
      otherDatabase:
        "This connection was acquired from '{{from}}', another database than '{{to}}'. Acquire it with " +
        "'{{to}}.acquireConnection()', or pass it to transaction() of '{{from}}'.",
      alreadyBegun:
        "BEGIN was already sent on this connection, and transaction() sends its own. Remove the " +
        "query('BEGIN') and its COMMIT/ROLLBACK and let transaction() do them.",
      alreadyExecuted:
        "BEGIN was already sent with execute() of '{{base}}', and transaction() sends its own. Remove the " +
        "execute('BEGIN') and its COMMIT/ROLLBACK and let transaction() do them.",
    },
  },

  create(context) {
    const sourceCode = context.sourceCode || context.getSourceCode();
    const services = sourceCode.parserServices || context.parserServices;
    const program = services && services.program;
    let ts = null;
    if (program) {
      try {
        ts = require("typescript");
      } catch {
        // `typescript` is an optional peer: without it, the file alone is read.
      }
    }
    const checker = ts ? program.getTypeChecker() : null;
    /** The BEGIN / COMMIT / ROLLBACK seen so far, by the connection's variable or the database's key. */
    const statements = new Map();

    function variableOf(identifier) {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
      }
      return null;
    }

    /** The database a class or a base stands on, from the type information; null when it cannot be decided. */
    function baseOfDeclared(tsNode, seen) {
      let symbol = checker.getSymbolAtLocation(tsNode);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declaration = symbol && symbol.valueDeclaration;
      if (!declaration || seen.has(declaration)) return null;
      seen.add(declaration);
      if (ts.isClassDeclaration(declaration)) {
        const heritage = (declaration.heritageClauses || []).find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
        if (heritage) return baseOfDeclared(heritage.types[0].expression, seen);
        return declaration.name && declaration.name.text === "DBModel" ? DEFAULT_BASE : null;
      }
      if (!ts.isVariableDeclaration(declaration) || !(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)) return null;
      let init = declaration.initializer;
      while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init) || ts.isParenthesizedExpression(init) || ts.isNonNullExpression(init))) {
        init = init.expression;
      }
      if (!init) return null;
      if (ts.isIdentifier(init)) return baseOfDeclared(init, seen);
      if (!ts.isCallExpression(init) || !ts.isPropertyAccessExpression(init.expression)) return null;
      const method = init.expression.name.text;
      if (method === "asModel") return baseOfDeclared(init.expression.expression, seen);
      return method === "createDBBase" ? { key: init, name: declaration.name.getText() } : null;
    }

    /** The same from this file alone. */
    function baseOfWritten(identifier, seen) {
      const variable = variableOf(identifier);
      // `export type User = UserModel` beside `export const User = …` is not a second value.
      const values = variable ? variable.defs.filter((d) => d.type !== "Type") : [];
      if (values.length !== 1 || seen.has(variable)) return null;
      seen.add(variable);
      const [def] = values;
      if (def.type === "ClassName") {
        const superClass = def.node.superClass;
        return superClass && superClass.type === "Identifier" ? baseOfWritten(superClass, seen) : null;
      }
      if (def.type === "ImportBinding") {
        const imported = def.node.imported && def.node.imported.name;
        return imported === "DBModel" && def.parent.source.value === "litedbmodel" ? DEFAULT_BASE : null;
      }
      if (def.type !== "Variable" || !def.parent || def.parent.kind !== "const") return null;
      const init = uncast(def.node.init);
      if (!init) return null;
      if (init.type === "Identifier") return baseOfWritten(init, seen);
      const model = uncast(memberCall(init, "asModel"));
      if (model) return model.type === "Identifier" ? baseOfWritten(model, seen) : null;
      return memberCall(init, "createDBBase") ? { key: init, name: identifier.name } : null;
    }

    function baseOf(written) {
      const node = uncast(written);
      if (!node || node.type !== "Identifier") return null;
      if (!checker) return baseOfWritten(node, new Set());
      return baseOfDeclared(services.esTreeNodeToTSNodeMap.get(node), new Set());
    }

    /** `X` of the `await X.acquireConnection()` the connection comes from, when that is its only value. */
    function acquiredFrom(node) {
      let value = node;
      if (value.type === "Identifier") {
        const variable = variableOf(value);
        if (!variable || variable.defs.length !== 1 || variable.defs[0].type !== "Variable") return null;
        if (variable.references.filter((r) => r.isWrite()).length !== 1) return null;
        value = variable.defs[0].node.init;
      }
      return value && value.type === "AwaitExpression" ? memberCall(value.argument, "acquireConnection") : null;
    }

    function givenConnection(node) {
      const options = node.arguments[1];
      if (!options || options.type !== "ObjectExpression") return null;
      const property = options.properties.find(
        (p) => p.type === "Property" && !p.computed && (p.key.name || p.key.value) === "connection",
      );
      return property ? property.value : null;
    }

    /** Assigned once at most: a parameter has its value before the first assignment. */
    const holdsOneValue = (variable) =>
      variable.references.filter((r) => r.isWrite()).length + (variable.defs[0]?.type === "Parameter" ? 1 : 0) <= 1;

    function remember(key, node, kind) {
      if (!statements.has(key)) statements.set(key, []);
      statements.get(key).push({ kind, fn: enclosingFunction(node), block: blockOfStatement(node), range: node.range });
    }

    /** Whether the transaction() `call` runs after a BEGIN of `key` that nothing ended. */
    function begun(key, call) {
      const fn = enclosingFunction(call);
      const before = (statements.get(key) || []).filter((s) =>
        s.fn === fn && s.range[1] <= call.range[0] &&
        (s.kind === "end" || (s.block !== null && s.block.range[0] <= call.range[0] && call.range[1] <= s.block.range[1])));
      return before.length > 0 && before[before.length - 1].kind === "begin";
    }

    return {
      CallExpression(node) {
        for (const method of ["query", "execute"]) {
          const sender = uncast(memberCall(node, method));
          if (!sender || sender.type !== "Identifier") continue;
          const kind = transactionStatement(node.arguments[0]);
          if (!kind) return;
          // query() is that of a connection, execute() that of a database.
          const key = method === "query" ? variableOf(sender) : baseOf(sender)?.key;
          if (key) remember(key, node, kind);
          return;
        }

        const target = memberCall(node, "transaction");
        if (!target) return;
        const connection = givenConnection(node);
        if (!connection) {
          const base = baseOf(target);
          if (base && begun(base.key, node)) {
            context.report({ node, messageId: "alreadyExecuted", data: { base: base.name } });
          }
          return;
        }

        const source = acquiredFrom(connection);
        const from = source && baseOf(source);
        const to = from && baseOf(target);
        if (to && from.key !== to.key) {
          context.report({ node: connection, messageId: "otherDatabase", data: { from: from.name, to: to.name } });
        }

        const variable = connection.type === "Identifier" && variableOf(connection);
        if (variable && holdsOneValue(variable) && begun(variable, node)) {
          context.report({ node: connection, messageId: "alreadyBegun" });
        }
      },
    };
  },
};
