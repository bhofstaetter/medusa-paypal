#!/usr/bin/env node
// Rejects an exported name that is declared a second time in the production code: two
// functions with one name make callers, logs and reviews guess which one is meant. File-private helpers may repeat.
import { globSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

import ts from 'typescript';

import project from '../checks.config.mjs';

const SOURCE = 'src';
const NOT_PRODUCTION =
  /(^|\/)(__tests__|node_modules|dist)\/|\/_testing\.tsx?$|\.(test|spec)\.tsx?$|\.d\.ts$|\.gen\.ts$/;
// Namen, die Frameworks je Datei verlangen (Route-Handler, Konfigurationsexporte); weitere je Projekt in
// conventionExportNames in checks.config.mjs
const CONVENTION_NAMES = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'config',
  ...project.conventionExportNames,
]);

/** @param {ts.Node} node */
const isExported = (node) =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword);

/** @param {ts.BindingName} name @returns {string[]} */
const boundNamesOf = (name) =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : boundNamesOf(element.name)));

/** @param {ts.Statement} statement */
const isNamedDeclaration = (statement) =>
  ts.isFunctionDeclaration(statement) ||
  ts.isClassDeclaration(statement) ||
  ts.isEnumDeclaration(statement) ||
  ts.isTypeAliasDeclaration(statement) ||
  ts.isInterfaceDeclaration(statement);

/** @param {ts.Statement} statement @returns {{ name: string, exported: boolean }[]} */
function declarationsOf(statement) {
  const exported = isExported(statement);
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ name }) =>
      boundNamesOf(name).map((bound) => ({ name: bound, exported })),
    );
  }
  if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
    const reexport = statement.moduleSpecifier !== undefined;
    return statement.exportClause.elements.flatMap(({ name, propertyName }) => {
      const renamed = propertyName !== undefined && propertyName.text !== name.text;
      return renamed || !reexport ? [{ name: name.text, exported: true }] : [];
    });
  }
  return isNamedDeclaration(statement) && statement.name ? [{ name: statement.name.text, exported }] : [];
}

/** @type {string[]} */
const exportsEverything = [];
/** @type {string[]} */
const misnamedComponents = [];

/** @param {string} file @param {{ name: string, exported: boolean }[]} declarations */
function exportsOwnName(file, declarations) {
  const component = /([A-Z][A-Za-z0-9]*)\.tsx$/.exec(basename(file))?.[1];
  return component === undefined || declarations.some(({ name, exported }) => exported && name === component);
}

/** @param {string} folder @returns {string[]} */
function duplicatesIn(folder) {
  /** @type {Map<string, Map<string, boolean>>} */
  const declarations = new Map();
  for (const file of globSync(`${folder}/**/*.{ts,tsx}`).filter((path) => !NOT_PRODUCTION.test(path))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    if (source.statements.some((statement) => ts.isExportDeclaration(statement) && !statement.exportClause)) {
      exportsEverything.push(file);
    }
    const declared = source.statements.flatMap(declarationsOf);
    if (!exportsOwnName(file, declared)) misnamedComponents.push(file);
    for (const { name, exported } of declared) {
      const files = declarations.get(name);
      if (files) files.set(file, exported || (files.get(file) ?? false));
      else declarations.set(name, new Map([[file, exported]]));
    }
  }
  return [...declarations]
    .filter(([name, files]) => !CONVENTION_NAMES.has(name) && files.size > 1 && [...files.values()].some(Boolean))
    .map(([name, files]) => `${name}: ${[...files.keys()].join(', ')}`);
}

/** @param {string} problem @param {string[]} lines */
function report(problem, lines) {
  if (lines.length === 0) return;
  console.error(`${problem}\n${lines.map((line) => `- ${line}`).join('\n')}\n`);
  process.exitCode = 1;
}

const duplicates = duplicatesIn(SOURCE);
report('export * versteckt das Interface; die Namen einzeln exportieren, die Aufrufer brauchen:', exportsEverything);
report('Komponentendatei exportiert keine Komponente ihres Namens (<Name>.tsx exportiert <Name>):', misnamedComponents);
report(
  'Exportierte Namen kommen im Produktivcode mehrfach vor; umbenennen, sodass der Name sagt, was die Funktion tut:',
  duplicates,
);
