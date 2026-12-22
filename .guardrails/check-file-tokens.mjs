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

// Project-specific exceptions are in tokenLimitIgnored in checks.config.mjs
const IGNORED = [
  // generated files, never edited by hand
  /\.gen\.ts$/,
  ...project.tokenLimitIgnored,
];

const SPLIT_GUIDANCE = `Split the code, do not shorten it at any price: cut along the responsibilities, no catch-all files
like utils.ts or <name>Part2.ts.

- Tests: split by the behavior they check, one file per area (e.g. <name>.validation.test.ts,
  <name>.access.test.ts); shared setup and fixtures in __tests__/ or _testing.ts of the module.
- Modules: move logic into lib/ of the module; the entrypoint keeps the interface, callers keep importing
  from there (see Deep Modules in CODING_STANDARDS.md).

Then commit again.`;

const HUMAN_DOCS = /(^|\/)(README\.md$|docs\/.*\.md$)/;

const HUMAN_DOCS_GUIDANCE = `A human reads README and docs: the shorter and clearer they are, the more likely they are read. No hard limit, but check:

- Is the most important part at the top, and does a new reader find within a minute what to do?
- Remove what the code shows; the why stays.
- Remove repetitions, introductions and lists of the obvious.
- A separate topic gets its own file under docs/, with a link.`;

const SHORTEN_GUIDANCE = `Shorten Markdown instead of breaking it into several files: an agent loads these files in full into its context window.

- Remove what the code shows; the why stays.
- Remove repetitions, introductions and lists of the obvious.

Then commit again.`;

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
  console.error(`Note, not an error: over ${MAX_TOKENS} tokens (bytes / ${BYTES_PER_TOKEN}):\n`);
  console.error(`${list(humanDocs)}\n\n${HUMAN_DOCS_GUIDANCE}\n`);
}

if (rejected.length > 0) {
  const markdown = rejected.filter((file) => file.path.endsWith('.md'));
  const code = rejected.filter((file) => !file.path.endsWith('.md'));

  console.error(`These files have over ${MAX_TOKENS} tokens (bytes / ${BYTES_PER_TOKEN}):\n`);
  if (code.length > 0) console.error(`${list(code)}\n\n${SPLIT_GUIDANCE}\n`);
  if (markdown.length > 0) console.error(`${list(markdown)}\n\n${SHORTEN_GUIDANCE}\n`);
  process.exit(1);
}
