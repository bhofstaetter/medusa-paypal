// @ts-check
const project = require('../checks.config.mjs').default;

const MODULE = `(?:${project.moduleRoots.join('|')})`;
const MODULE_ENTRYPOINTS = `^${MODULE}/[^/]+$`;
const SHARED = '^src/shared/';
const APP_FRAME = '^src/(?:__tests__/)?[^/]+$';
const REPO_TOOLING = '^(?:[.]guardrails/)?[^/]+$';

const TEST_FOLDER = '/__tests__/';
const TESTING_ENTRYPOINT = `^${MODULE}/_testing[.]tsx?$`;
const PRODUCTION_CODE = '^src/';

/** @type {import('dependency-cruiser').IForbiddenRuleType[]} */
const GROUP_INDEPENDENT = [
  {
    name: 'not-to-unresolvable',
    comment:
      'Unresolvable imports would hide boundary violations. dependency-cruiser reads path aliases from the paths of tsconfig.json.',
    severity: 'error',
    from: {},
    to: { couldNotResolve: true },
  },
  {
    name: 'no-non-package-json',
    comment:
      'Import only packages from package.json; a package that is in node_modules only by chance (hoisted or transitive) is missing after the next install.',
    severity: 'error',
    from: {},
    to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
  },
  {
    name: 'no-circular',
    comment: 'No circular dependencies.',
    severity: 'error',
    from: {},
    to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only'] } },
  },
];

/**
 * @param {string[]} testGroups paths of the groups that consist entirely of tests (integration tests, E2E)
 * @returns {import('dependency-cruiser').IForbiddenRuleType[]}
 */
const fixedForbidden = (testGroups) => {
  const TEST_CODE = [TEST_FOLDER, TESTING_ENTRYPOINT, ...testGroups];
  const TESTS_AND_CONFIGS = [...TEST_CODE, '[.](?:spec|test)[.][cm]?[jt]sx?$', '(^|/)[^/]+[.]config[.][cm]?[jt]s$'];
  return [
    {
      name: 'tests-folder-is-private',
      comment: '__tests__/ is private: only test code imports it.',
      severity: 'error',
      from: { pathNot: TEST_CODE },
      to: { path: TEST_FOLDER },
    },
    {
      name: 'testing-entrypoint-only-for-tests',
      comment: '_testing.ts of a module is the entrypoint for test tools and only for test code.',
      severity: 'error',
      from: { pathNot: TEST_CODE },
      to: { path: TESTING_ENTRYPOINT },
    },
    {
      name: 'tests-in-tests-folder',
      comment: 'Tests live in __tests__/ of their group or in a group with tests: true.',
      severity: 'error',
      from: { path: '[.](?:spec|test)[.][cm]?[jt]sx?$', pathNot: [TEST_FOLDER, ...testGroups] },
      to: {},
    },
    {
      name: 'not-to-dev-dep',
      comment:
        'Production code imports no devDependencies, they are missing in a production install. Tests and configurations may.',
      severity: 'error',
      from: { path: PRODUCTION_CODE, pathNot: TESTS_AND_CONFIGS },
      to: {
        dependencyTypes: ['npm-dev'],
        // the user of the package provides peerDependencies; a plugin also lists them as devDependency
        dependencyTypesNot: ['type-only', 'triple-slash-type-reference', 'npm-peer'],
        pathNot: ['node_modules/@types/'],
      },
    },
    ...GROUP_INDEPENDENT,
  ];
};

// the project names its other output folders (framework build) in buildOutputs in .dependency-cruiser.cjs
const BUILD_OUTPUTS = ['^(dist|coverage|reports|\\.stryker-tmp)/'];

/** @type {import('dependency-cruiser').ICruiseOptions} */
const OPTIONS = {
  // a workspace package may import what the root package.json lists
  combinedDependencies: true,
  doNotFollow: { path: 'node_modules' },
  tsPreCompilationDeps: true,
  tsConfig: { fileName: 'tsconfig.json' },
  // repo paths only, otherwise node_modules/<package>/dist would drop out too and the npm rules would see no imports
  // .stryker-tmp: sandbox copies of the mutation tests, otherwise create thousands of cycles
  enhancedResolveOptions: {
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    exportsFields: ['exports'],
    conditionNames: ['import', 'require', 'node', 'default', 'types'],
  },
};

/**
 * @typedef {{ comment: string, path: string, mayImport: string[], tests?: boolean }} Group
 * @param {Group[]} groups
 * @param {string[]} knownGroups
 * @returns {import('dependency-cruiser').IRegularAllowedRuleType[]}
 */
const allowedFor = (groups, knownGroups) => [
  {
    comment: 'Packages from node_modules and Node builtins; the npm rules under forbidden govern which are allowed.',
    from: { path: knownGroups },
    to: {
      dependencyTypes: [
        'core',
        'npm',
        'npm-dev',
        'npm-optional',
        'npm-peer',
        'npm-bundled',
        'npm-no-pkg',
        'npm-unknown',
      ],
    },
  },
  {
    comment: 'A module imports its own files freely.',
    from: { path: `^(${MODULE})/` },
    to: { path: '^$1/' },
  },
  {
    comment: 'Modules use shared code, and other modules through entrypoints.',
    from: { path: `^${MODULE}/` },
    to: { path: [MODULE_ENTRYPOINTS, SHARED] },
  },
  {
    comment: 'Shared code (src/shared) is generic and knows no modules.',
    from: { path: SHARED },
    to: { path: SHARED },
  },
  {
    comment:
      'The frame (files in src/) uses itself, modules through entrypoints, shared code and the groups of the project.',
    from: { path: APP_FRAME },
    to: { path: [APP_FRAME, MODULE_ENTRYPOINTS, SHARED, ...groups.map(({ path }) => path)] },
  },
  {
    comment: 'Configurations and check scripts (repo root, .guardrails/) use each other.',
    from: { path: REPO_TOOLING },
    to: { path: REPO_TOOLING },
  },
  ...groups.map(({ comment, path, mayImport }) => ({
    comment,
    from: { path },
    to: { path: [path, ...mayImport] },
  })),
];

/** @param {string[]} knownGroups @returns {import('dependency-cruiser').IForbiddenRuleType[]} */
const unknownFolderRules = (knownGroups) => [
  {
    name: 'unknown-folder',
    comment: 'File is in no group; new folders need a group with directions in groups in .dependency-cruiser.cjs.',
    severity: 'error',
    from: { pathNot: knownGroups },
    to: {},
  },
  {
    name: 'unknown-folder-without-imports',
    comment: 'File without imports is in no group (groups in .dependency-cruiser.cjs).',
    severity: 'error',
    from: { orphan: true, pathNot: knownGroups },
    to: {},
  },
  {
    name: 'to-unknown-folder',
    comment: 'Imports a file that is in no group of .dependency-cruiser.cjs.',
    severity: 'error',
    from: {},
    to: { pathNot: [...knownGroups, '(^|/)node_modules/'], dependencyTypesNot: ['core'], couldNotResolve: false },
  },
];

/**
 * @param {{ groups: Group[], buildOutputs?: string[] }} project
 * @returns {import('dependency-cruiser').IConfiguration}
 */
function boundaries({ groups, buildOutputs = [] }) {
  const knownGroups = [`^${MODULE}/`, SHARED, APP_FRAME, REPO_TOOLING, ...groups.map(({ path }) => path)];
  return {
    allowedSeverity: 'error',
    allowed: allowedFor(groups, knownGroups),
    forbidden: [
      ...unknownFolderRules(knownGroups),
      ...fixedForbidden(groups.filter(({ tests }) => tests).map(({ path }) => path)),
    ],
    options: { ...OPTIONS, exclude: { path: [...BUILD_OUTPUTS, ...buildOutputs] } },
  };
}

module.exports = { boundaries };
