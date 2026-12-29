/**
 * @fileoverview ESLint plugin for litedbmodel
 * @description Provides rules for better litedbmodel usage patterns
 */

// @implements REL-4
"use strict";

// @implements REL-4
const requireDeclareForRelations = require("./rules/require-declare-for-relations");
// @implements REL-4
const noCrossModelColumnInCondition = require("./rules/no-cross-model-column-in-condition");
// @implements REL-4
const preferColumnReference = require("./rules/prefer-column-reference");
// @implements TX-7-2
const noMisusedTransactionConnection = require("./rules/no-misused-transaction-connection");

// @implements REL-4
module.exports = {
  meta: {
    name: "eslint-plugin-litedbmodel",
    version: "1.0.0",
  },
  rules: {
    "require-declare-for-relations": requireDeclareForRelations,
    "no-cross-model-column-in-condition": noCrossModelColumnInCondition,
    "prefer-column-reference": preferColumnReference,
    "no-misused-transaction-connection": noMisusedTransactionConnection,
  },
  configs: {
    recommended: {
      plugins: ["litedbmodel"],
      rules: {
        "litedbmodel/require-declare-for-relations": "error",
        "litedbmodel/no-cross-model-column-in-condition": "error",
        "litedbmodel/prefer-column-reference": "warn",
        "litedbmodel/no-misused-transaction-connection": "error",
      },
    },
  },
};

