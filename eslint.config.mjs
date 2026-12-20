// Only the rules oxlint cannot run: they need type information, which oxlint does not give JS plugins
// ("You have used a rule which requires type information"). Every other rule of these plugins runs in .oxlintrc.json.
import medusa from '@medusajs/eslint-plugin';
import tanstackRouter from '@tanstack/eslint-plugin-router';
import tanstackStart from '@tanstack/eslint-plugin-start';
import tsParser from '@typescript-eslint/parser';

const medusaFiles = ['src/**/*.{ts,tsx}', 'examples/backend/**/*.{ts,tsx}', 'integration-tests/**/*.{ts,mts}'];
const storefrontFiles = ['examples/storefront/**/*.{ts,tsx}'];

// plugins loosened to object: the TanStack plugins type their rules as ESLint 8 RuleModule, which ESLint 10's Plugin
// type does not accept
/** @type {Array<Omit<import("eslint").Linter.Config, "plugins"> & { plugins?: Record<string, object> }>} */
const config = [
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    files: [...medusaFiles, ...storefrontFiles],
    languageOptions: {
      parser: tsParser,
      // type information for the rules below; each file gets the nearest tsconfig.json
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@medusajs': medusa, '@tanstack/router': tanstackRouter, '@tanstack/start': tanstackStart },
  },
  {
    // scope **/*.{ts,tsx}: node_modules/@medusajs/eslint-plugin/dist/configs/strict.js:23-25 (there warn); needs types:
    // dist/rules/no-workflow-call-without-container/rule.js:58 (ESLintUtils.getParserServices)
    files: medusaFiles,
    rules: { '@medusajs/no-workflow-call-without-container': 'error' },
  },
  {
    // scope and level: node_modules/@medusajs/eslint-plugin/dist/configs/strict.js:29-31; needs types:
    // dist/rules/no-non-serializable-step-return/rule.js:107 (ESLintUtils.getParserServices)
    files: ['src/**/workflows/**/*.{ts,tsx}', 'examples/backend/**/workflows/**/*.{ts,tsx}'],
    rules: { '@medusajs/no-non-serializable-step-return': 'error' },
  },
  {
    // requiresTypeChecking: node_modules/@tanstack/eslint-plugin-router/dist/esm/rules/prefer-structural-sharing/
    // prefer-structural-sharing.rule.js:486 (recommended there: warn); ESLintUtils.getParserServices:
    // node_modules/@tanstack/eslint-plugin-start/dist/esm/rules/no-client-code-in-server-component/*.rule.js:39,
    // no-async-client-component/*.rule.js:36
    files: storefrontFiles,
    rules: {
      '@tanstack/router/prefer-structural-sharing': 'error',
      '@tanstack/start/no-client-code-in-server-component': 'error',
      '@tanstack/start/no-async-client-component': 'error',
    },
  },
];

export default config;
