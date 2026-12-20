#!/usr/bin/env node
// Rejects files over 5000 tokens: large files cost an agent its context window and are hard to navigate.
// README.md and Markdown under docs/ are written for people: over the limit they get a warning, not a rejection.
// Checks staged files by default (pre-commit hook), every tracked and unignored file with --all (pnpm run check).
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';

import project from '../checks.config.mjs';

const MAX_TOKENS = 5000;
// Cheap estimate instead of a tokenizer, fast enough for the pre-commit hook
const BYTES_PER_TOKEN = 4;

const CHECKED = [/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|scss|css|sh|md)$/, /^\.githooks\//];

// Projektspezifische Ausnahmen stehen in tokenLimitIgnored in checks.config.mjs
const IGNORED = [
  // generierte Dateien, werden nie von Hand bearbeitet
  /\.gen\.ts$/,
  ...project.tokenLimitIgnored,
];

const SPLIT_GUIDANCE = `Code aufteilen, nicht kürzen um jeden Preis: entlang der Zuständigkeiten schneiden, keine Sammelbecken
wie utils.ts oder <name>Part2.ts.

- Tests: nach dem geprüften Verhalten aufteilen, eine Datei je Bereich (z. B. <name>.validation.test.ts,
  <name>.access.test.ts); gemeinsames Setup und Fixtures in __tests__/ bzw. _testing.ts des Moduls.
- Module: Logik in lib/ des Moduls auslagern; der Einstiegspunkt behält das Interface, Aufrufer importieren weiter
  von dort (siehe Deep Modules in CODING_STANDARDS.md).

Danach erneut committen.`;

const HUMAN_DOCS = /(^|\/)(README\.md$|docs\/.*\.md$)/;

const HUMAN_DOCS_GUIDANCE = `README und Docs liest ein Mensch: je kürzer und klarer, desto eher werden sie gelesen. Kein hartes Limit, aber prüfen:

- Steht das Wichtigste oben, und findet ein neuer Leser in einer Minute, was er tun soll?
- Streichen, was der Code zeigt; das Warum bleibt.
- Wiederholungen, Einleitungen und Aufzählungen von Selbstverständlichem entfernen.
- Ein eigenes Thema bekommt eine eigene Datei unter docs/, mit Verweis.`;

const SHORTEN_GUIDANCE = `Markdown kürzen statt in mehrere Dateien zerlegen: diese Dateien lädt ein Agent ganz in sein Kontextfenster.

- Streichen, was der Code zeigt; das Warum bleibt.
- Wiederholungen, Einleitungen und Aufzählungen von Selbstverständlichem entfernen.

Danach erneut committen.`;

const all = process.argv.includes('--all');

/** @param {string[]} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

const candidates = all
  ? git('ls-files', '--cached', '--others', '--exclude-standard', '-z')
  : git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z');

// --all measures the working tree, the hook the staged blob that will be committed
/** @type {(path: string) => number} */
const sizeOf = all ? (path) => statSync(path).size : (path) => Number(git('cat-file', '-s', `:${path}`));

const tooLarge = candidates
  .split('\0')
  .filter((path) => path && CHECKED.some((re) => re.test(path)) && !IGNORED.some((re) => re.test(path)))
  // ls-files still lists tracked files that were deleted but not yet staged
  .filter((path) => !all || existsSync(path))
  .map((path) => ({ path, tokens: Math.ceil(sizeOf(path) / BYTES_PER_TOKEN) }))
  .filter((file) => file.tokens > MAX_TOKENS);

/** @param {{ path: string, tokens: number }[]} files */
const list = (files) => files.map((file) => `  ${file.path}: ~${file.tokens} tokens`).join('\n');

const humanDocs = tooLarge.filter((file) => HUMAN_DOCS.test(file.path));
const rejected = tooLarge.filter((file) => !HUMAN_DOCS.test(file.path));

if (humanDocs.length > 0) {
  console.error(`Hinweis, kein Fehler: über ${MAX_TOKENS} Tokens (Bytes / ${BYTES_PER_TOKEN}):\n`);
  console.error(`${list(humanDocs)}\n\n${HUMAN_DOCS_GUIDANCE}\n`);
}

if (rejected.length > 0) {
  const markdown = rejected.filter((file) => file.path.endsWith('.md'));
  const code = rejected.filter((file) => !file.path.endsWith('.md'));

  console.error(`Diese Dateien haben über ${MAX_TOKENS} Tokens (Bytes / ${BYTES_PER_TOKEN}):\n`);
  if (code.length > 0) console.error(`${list(code)}\n\n${SPLIT_GUIDANCE}\n`);
  if (markdown.length > 0) console.error(`${list(markdown)}\n\n${SHORTEN_GUIDANCE}\n`);
  process.exit(1);
}
