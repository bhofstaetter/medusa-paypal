// Dry run of semantic-release: writes version= (empty if nothing to release) to $GITHUB_OUTPUT and the notes to
// $RUNNER_TEMP/release-notes.md. Only analysis plugins: no git push, no npm, no GitHub calls.
import { appendFileSync, writeFileSync } from 'node:fs';

import semanticRelease from 'semantic-release';

const preset = 'conventionalcommits';
const result = await semanticRelease({
  dryRun: true,
  branches: ['main'],
  repositoryUrl: process.env.REPOSITORY_URL,
  plugins: [
    ['@semantic-release/commit-analyzer', { preset }],
    ['@semantic-release/release-notes-generator', { preset }],
  ],
});
const version = result ? result.nextRelease.version : '';
if (version) writeFileSync(`${process.env.RUNNER_TEMP}/release-notes.md`, result.nextRelease.notes);
appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
