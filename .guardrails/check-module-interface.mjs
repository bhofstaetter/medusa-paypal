#!/usr/bin/env node
// Rejects files in a module root that no other group imports: the root is the module's interface, the rest is lib/.
// Reads the dependency graph from stdin: depcruise . --output-type json
import { readFileSync } from 'node:fs';

import project from '../checks.config.mjs';

const MODULE_ROOT_FILE = new RegExp(`^(${project.moduleRoots.join('|')})/(?!_testing[.])[^/]+$`);

/** @type {{ modules: { source: string, dependents: string[] }[] }} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- Ausgabeformat von dependency-cruiser, dessen Version die package.json festlegt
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
    `Datei im Modul-Root, die keine andere Gruppe importiert; nach lib/ des Moduls verschieben (Tests nach __tests__/).
Im Modul-Root liegen nur Einstiegspunkte (siehe Deep Modules in CODING_STANDARDS.md). Lädt etwas anderes als ein
Import die Datei (Framework, Pfad-String), ihr Muster in entrypointsWithoutImporter in checks.config.mjs eintragen.
${internal.join('\n')}\n`,
  );
  process.exit(1);
}
