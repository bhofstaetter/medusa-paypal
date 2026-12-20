#!/usr/bin/env node
// Runs the mutation tests only for files that changed against MUTATION_BASE (default origin/main) and that
// stryker.config.mjs mutates anyway: the full run starts vitest once per mutant and is too slow for every pull request.
import { execFileSync, spawnSync } from 'node:child_process';
import { matchesGlob } from 'node:path';

import stryker from '../stryker.config.mjs';

/** @param {string[]} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const patterns = (stryker.mutate ?? []).flatMap((pattern) => (pattern === undefined ? [] : [pattern]));
const included = patterns.filter((pattern) => !pattern.startsWith('!'));
const excluded = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));

const base = git('merge-base', process.env['MUTATION_BASE'] ?? 'origin/main', 'HEAD');
const changed = git('diff', '--name-only', '--diff-filter=AMR', base)
  .split('\n')
  .filter(
    (path) =>
      included.some((pattern) => matchesGlob(path, pattern)) && !excluded.some((pattern) => matchesGlob(path, pattern)),
  );

if (changed.length > 0) {
  const run = spawnSync('pnpm', ['exec', 'stryker', 'run', '--mutate', changed.join(',')], { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
