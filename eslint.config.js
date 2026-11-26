// ESLint flat config. Rules from docs/design.md:
// - nothing outside this folder is imported (the folder is published as its own repository);
// - API and page texts are untrusted: they reach the PR comment only through src/markdown.ts (no raw HTML building here);
// - no eval / new Function / string timers.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  { ignores: ["node_modules/", "dist/", "coverage/", ".artifacts/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: "module", globals: { ...globals.node } },
    rules: {
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-restricted-imports": ["error", { patterns: [{ group: ["../../*", "../../../*"], message: "Nothing outside this folder may be imported." }] }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [{ group: ["../../../*"], message: "Nothing outside this folder may be imported." }] }] },
  },
);
