#!/usr/bin/env node
// Rejects lint suppressions without a reason (a bare disable hides why the rule does not apply here) and JSDoc in
// src/ outside the files a project lists as its external API (see Kommentare in CODING_STANDARDS.md).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import project from '../checks.config.mjs';

const CHECKED = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DISABLE_WITHOUT_REASON = /(?:oxlint|eslint)-disable(?!.* -- \S)/;
// Konfigurationen und Skripte außerhalb von src/ brauchen JSDoc für ihre Typen
const SOURCE = /^src\/.*\.tsx?$/;
const JSDOC_START = /^\s*\/\*\*/;

/** @type {string[]} */
const unexplained = [];
/** @type {string[]} */
const jsdoc = [];

for (const path of execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  encoding: 'utf8',
}).split('\0')) {
  if (!CHECKED.test(path) || !existsSync(path)) continue;
  const jsdocChecked = SOURCE.test(path) && !project.tsdocFiles.some((re) => re.test(path));
  for (const [index, line] of readFileSync(path, 'utf8').split('\n').entries()) {
    if (DISABLE_WITHOUT_REASON.test(line)) unexplained.push(`- ${path}:${index + 1}`);
    if (jsdocChecked && JSDOC_START.test(line)) jsdoc.push(`- ${path}:${index + 1}`);
  }
}

if (unexplained.length > 0) {
  console.error(
    `Unterdrückung ohne Grund; den Grund nach " -- " anhängen (// oxlint-disable-next-line <regel> -- <grund>):\n${unexplained.join('\n')}\n`,
  );
}
if (jsdoc.length > 0) {
  console.error(
    `JSDoc im Anwendungscode; was dort steht, wird ein Name, ein Typ oder eine eigene Funktion, ein unsichtbares Warum
eine Zeile mit //. TSDoc steht nur an API, die außerhalb des Repos genutzt wird: deren Dateien in tsdocFiles in
checks.config.mjs eintragen.\n${jsdoc.join('\n')}\n`,
  );
}
if (unexplained.length > 0 || jsdoc.length > 0) process.exit(1);
