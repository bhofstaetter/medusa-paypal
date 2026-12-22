#!/usr/bin/env node
// Rejects files in a module root that no other group imports: the root is the module's interface, the rest is lib/.
// Reads the dependency graph from stdin: depcruise . --output-type json
import { readFileSync } from 'node:fs';

import project from '../checks.config.mjs';

const MODULE_ROOT_FILE = new RegExp(`^(${project.moduleRoots.join('|')})/(?!_testing[.])[^/]+$`);

/** @type {{ modules: { source: string, dependents: string[] }[] }} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- output format of dependency-cruiser, whose version package.json pins
const graph = JSON.parse(readFileSync(0, 'utf8'));

const internal = graph.modules
  .filter(({ source, dependents }) => {
    const module = MODULE_ROOT_FILE.exec(source)?.[1];
    if (module === undefined || project.entrypointsWithoutImporter.some((re) => re.test(source))) return false;
    return dependents.every((dependent) => dependent.startsWith(`${module}/`));
  })
  .map(({ source }) => `- ${source}`);

if (internal.length > 0) {
  console.error(
    `File in the module root that no other group imports; move it to lib/ of the module (tests to __tests__/).
Only entrypoints live in the module root (see Deep Modules in CODING_STANDARDS.md). If something other than an
import loads the file (framework, path string), enter its pattern in entrypointsWithoutImporter in checks.config.mjs.
${internal.join('\n')}\n`,
  );
  process.exit(1);
}
