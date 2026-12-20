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
      'Nicht auflösbare Importe würden Grenzverstöße verstecken. Pfad-Aliasse liest dependency-cruiser aus den paths der tsconfig.json.',
    severity: 'error',
    from: {},
    to: { couldNotResolve: true },
  },
  {
    name: 'no-non-package-json',
    comment:
      'Nur Pakete aus der package.json importieren; ein Paket, das nur zufällig in node_modules liegt (gehoistet oder transitiv), fehlt nach dem nächsten Install.',
    severity: 'error',
    from: {},
    to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
  },
  {
    name: 'no-circular',
    comment: 'Keine zyklischen Abhängigkeiten.',
    severity: 'error',
    from: {},
    to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only'] } },
  },
];

/**
 * @param {string[]} testGroups Pfade der Gruppen, die ganz aus Tests bestehen (Integrationstests, E2E)
 * @returns {import('dependency-cruiser').IForbiddenRuleType[]}
 */
const fixedForbidden = (testGroups) => {
  const TEST_CODE = [TEST_FOLDER, TESTING_ENTRYPOINT, ...testGroups];
  const TESTS_AND_CONFIGS = [...TEST_CODE, '[.](?:spec|test)[.][cm]?[jt]sx?$', '(^|/)[^/]+[.]config[.][cm]?[jt]s$'];
  return [
    {
      name: 'tests-folder-is-private',
      comment: '__tests__/ ist privat: nur Testcode importiert ihn.',
      severity: 'error',
      from: { pathNot: TEST_CODE },
      to: { path: TEST_FOLDER },
    },
    {
      name: 'testing-entrypoint-only-for-tests',
      comment: '_testing.ts eines Moduls ist der Einstiegspunkt für Testwerkzeuge und nur für Testcode.',
      severity: 'error',
      from: { pathNot: TEST_CODE },
      to: { path: TESTING_ENTRYPOINT },
    },
    {
      name: 'tests-in-tests-folder',
      comment: 'Tests liegen in __tests__/ ihrer Gruppe oder in einer Gruppe mit tests: true.',
      severity: 'error',
      from: { path: '[.](?:spec|test)[.][cm]?[jt]sx?$', pathNot: [TEST_FOLDER, ...testGroups] },
      to: {},
    },
    {
      name: 'not-to-dev-dep',
      comment:
        'Produktivcode importiert keine devDependencies, die fehlen in einer Produktionsinstallation. Tests und Konfigurationen dürfen es.',
      severity: 'error',
      from: { path: PRODUCTION_CODE, pathNot: TESTS_AND_CONFIGS },
      to: {
        dependencyTypes: ['npm-dev'],
        // peerDependencies stellt der Nutzer des Pakets; ein Plugin führt sie zusätzlich als devDependency
        dependencyTypesNot: ['type-only', 'triple-slash-type-reference', 'npm-peer'],
        pathNot: ['node_modules/@types/'],
      },
    },
    ...GROUP_INDEPENDENT,
  ];
};

// weitere Ausgabeordner des Projekts (Framework-Build) nennt es in buildOutputs in .dependency-cruiser.cjs
const BUILD_OUTPUTS = ['^(dist|coverage|reports|\\.stryker-tmp)/'];

/** @type {import('dependency-cruiser').ICruiseOptions} */
const OPTIONS = {
  // a workspace package may import what the root package.json lists
  combinedDependencies: true,
  doNotFollow: { path: 'node_modules' },
  tsPreCompilationDeps: true,
  tsConfig: { fileName: 'tsconfig.json' },
  // nur Repo-Pfade, sonst fiele node_modules/<paket>/dist mit heraus und die npm-Regeln sähen keine Importe
  // .stryker-tmp: Sandbox-Kopien der Mutationstests, erzeugen sonst tausende Zyklen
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
    comment: 'Pakete aus node_modules und Node-Builtins; welche erlaubt sind, regeln die npm-Regeln unter forbidden.',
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
    comment: 'Ein Modul importiert eigene Dateien frei.',
    from: { path: `^(${MODULE})/` },
    to: { path: '^$1/' },
  },
  {
    comment: 'Module nutzen andere Module über Einstiegspunkte und geteilten Code.',
    from: { path: `^${MODULE}/` },
    to: { path: [MODULE_ENTRYPOINTS, SHARED] },
  },
  {
    comment: 'Geteilter Code (src/shared) ist generisch und kennt keine Module.',
    from: { path: SHARED },
    to: { path: SHARED },
  },
  {
    comment:
      'Der Rahmen (Dateien in src/) nutzt sich selbst, Module über Einstiegspunkte, geteilten Code und die Gruppen des Projekts.',
    from: { path: APP_FRAME },
    to: { path: [APP_FRAME, MODULE_ENTRYPOINTS, SHARED, ...groups.map(({ path }) => path)] },
  },
  {
    comment: 'Konfigurationen und Prüfskripte (Repo-Root, .guardrails/) nutzen einander.',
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
    comment:
      'Datei liegt in keiner Gruppe; neue Ordner brauchen eine Gruppe mit Richtungen in groups in .dependency-cruiser.cjs.',
    severity: 'error',
    from: { pathNot: knownGroups },
    to: {},
  },
  {
    name: 'unknown-folder-without-imports',
    comment: 'Datei ohne Importe liegt in keiner Gruppe (groups in .dependency-cruiser.cjs).',
    severity: 'error',
    from: { orphan: true, pathNot: knownGroups },
    to: {},
  },
  {
    name: 'to-unknown-folder',
    comment: 'Importiert eine Datei, die in keiner Gruppe von .dependency-cruiser.cjs liegt.',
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
