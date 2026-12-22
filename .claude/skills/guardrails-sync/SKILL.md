---
name: guardrails-sync
description:
  Set up the guardrails of this repo and keep the setup complete. Use for the first setup, the next wave of parked
  violations, a new framework, a new data layer, a new E2E tool, a new remote and to check the setup.
---

Every run goes through steps 1 to 8 in this order and ends with the report. A step is done when its "Done when" applies.
Step 1 determines the kind of run:

- **Wave 0:** `.oxlintrc.json` is missing or does not extend `./.guardrails/oxlintrc.json`. Steps 6 and 7 are dropped.
- **Follow-up wave:** `.oxlintrc.json` extends it and there are parked entries. All steps.
- **Setup check:** `.oxlintrc.json` extends it, no parked entry. Steps 6 and 7 are dropped.

## Commitments

- **Baseline:** The commands are `build`, `typecheck`, `test` and every other test script of `package.json`
  (integration, E2E), individually, plus the project's `check`, as far as they exist; without `test:mutation*` and watch
  scripts. For each command the exit code and the number of passed tests from the summary of the runner count. From the
  end of step 2 on, after every step and every stage: every command ends with 0 (`check` from the end of step 5 on), the
  number of tests per command is not lower, no test is deleted, skipped or weakened in what it asserts.
- **Waves:** A run is a wave on the branch `guardrails-sync`, without a push. At the end `pnpm run check` ends with 0
  and the branch can be merged. Steps 1 to 5 change configuration and format, only steps 6 and 7 change code.
- **Parking:** A rule whose violations this run does not fix is suspended, as narrowly as step 5 states per tool. The
  entry carries the comment `parked (<number of places>): <rule>`. Open is what
  `git grep -n --untracked parked -- . ':!.claude'` shows. Entries are created only in steps 2 and 5; in step 6 their
  number and the numbers on them go down.
- **Red first:** For every rule the run sets up in lint, import boundaries or a threshold: create a counterexample that
  breaks exactly this rule; the script in charge ends with anything other than 0 and names the rule; remove the
  counterexample until `git status --short` no longer shows it. Exempt: scripts, groups, deleted sections, the mutation
  threshold.
- **Only stricter:** The code is adapted to the rule, with the same behavior. A rule is permanently exempted only where
  the framework demands the pattern (default export of a route), as `overrides` for exactly these files with a reason.
  Public interfaces (`exports` of `package.json`, route paths, names in the docs) stay.
- **Asking back:** The run asks only where this skill says "ask back" or "consent". Everything else it decides by this
  skill and names it in the report.

## 1. State and baseline

1. `git status --porcelain` is empty; otherwise the run ends with this finding. Note `git rev-parse HEAD` as `START`,
   then `git switch -c guardrails-sync`; if the branch already exists: ask back.
2. Read: `package.json` (dependencies, scripts, workspaces), folders with code, existing configurations of the tools, CI
   files, `git remote -v`, the parked entries.
3. Measure the baseline. If a command ends with anything other than 0, the run ends with this finding. A test script
   that aborts before the first test because a service is missing does not count toward the baseline and is listed in
   the report as unguarded.

Done when `START`, the exit code and test count per command and the kind of run are noted.

## 2. Connect project files

- **CI:** If the project has no pipeline for its platform, create its file (`.github/workflows/check.yml` or
  `.gitlab-ci.yml`). If it has one, it stays. The pipeline runs `pnpm run check` and, per pull request,
  `pnpm run test:mutation:changed`.
- **Project files** (`.oxlintrc.json`, `tsconfig.json`, `.dependency-cruiser.cjs`, `knip.jsonc`, `checks.config.mjs`,
  `vitest.config.*`, `stryker.config.mjs`, `.oxfmtrc.json`, `.gitignore`, `AGENTS.md`, `CLAUDE.md`,
  `CODING_STANDARDS.md`): If one is missing, it comes from the Git history of this repo; if it is not there either: ask
  back. If one already exists in wave 0, likewise `package.json`: before the first change read
  `connect-existing-files.md` next to this skill in full and connect every file according to its line there.
- **`.node-version`, `engines`, `packageManager`:** The values of the project stay.

Then `pnpm install`. If an option of the base configuration breaks `build`, `typecheck` or `test`, it is parked
immediately (step 5, TypeScript).

Done when every project file exists and the commitment **Baseline** holds. `pnpm run check` may end with anything other
than 0 until the end of step 5. Commit only at the end of step 5: the pre-commit hook checks staged files with all
rules.

## 3. Framework analysis

`.guardrails/` and the skills know no framework: the run determines its peculiarities from the project before a
violation counts. Without the analysis knip reports loaded files as dead, and whoever deletes them destroys the project
while the check is green.

The analysis runs in wave 0 and when
`git diff $(git log -1 --format=%H -E --grep='^chore\(guardrails\): (Welle 0|wave 0|setup check)') -- package.json`
shows a new framework or a changed framework version. A framework is every direct dependency that is not a checking tool
of the `check` scripts and has its own build, its own CLI (`bin` in its `package.json`) or loading by path. For each
framework determine and enter four points, every entry with its evidence (file and place) as the reason:

- **Loaded:** Files it loads by path, and the export names it demands there. Sources: its compiled loaders under
  `node_modules` (folder names in quotes, glob patterns, `readdir`), `exports`, `files`, `bin` and scripts of
  `package.json`, paths as strings in configurations, workspaces. Enter: `entry` in `knip.jsonc`,
  `entrypointsWithoutImporter`, `conventionExportNames`, default exports as `overrides` for exactly these files.
- **Generated:** Files it creates (build output, types, migrations, clients). Sources: output paths of its build and
  generate commands, `.gitignore`, file headers ("generated"). Enter, only for the checks the file cannot pass:
  `ignorePatterns` of oxlint and oxfmt, `buildOutputs` in `.dependency-cruiser.cjs`, `exclude` of the tsconfig,
  `tokenLimitIgnored`, `ignore` in `knip.jsonc`, coverage, `mutate`, `.gitignore`. The type check keeps reading
  generated types that the code imports.
- **Checking tools:** Lint plugin, its own check command, generation that must run before the type check. Sources:
  packages of the same publisher in `node_modules` and in the registry, its `bin`, the existing lint configuration.
  Enter: the plugin as `jsPlugins` in `.oxlintrc.json`, each of its rules set to `error`; a command as a script in the
  list of `check`, generation before `typecheck`.
- **Conventions:** Names and folders it prescribes, and rules that none of its tools checks. Sources: its docs and the
  rules for agents it ships. Enter: folders in step 4, the rules as a separate section per framework in the project's
  `CODING_STANDARDS.md`. If a recommendation contradicts the standards, the standards apply, unless the framework
  technically demands the pattern.

The results are only in these project files and in the report: none of them in `.guardrails/`, `.githooks/` or the
skills, no separate file for them.

Counter-check, in every run: every file that `pnpm run lint:unused` reports as unused lies outside all determined load
paths, and no script from `check` reports a generated file.

Done when for each framework each of the four points has evidence or "nothing found, searched in <sources>" and the
counter-check applies to every reported file.

## 4. Map the structure

- **Module folders:** Folders whose subfolders are Deep Modules (`index.ts`, `lib/`, `__tests__/`), as a regex in
  `moduleRoots` in `checks.config.mjs`, e.g. `src/workflows/[^/]+`.
- **Groups:** Every other folder with code gets a group in `groups` in `.dependency-cruiser.cjs` and a row in the table
  under **Deep Modules** of the standards. `mayImport` names exactly the groups the folder imports today, `comment` the
  purpose. A folder that consists entirely of tests (integration tests, E2E) gets `tests: true`.

Also set up what is due; the condition of each line is checked in every run:

- **A bundler, loader or framework with its own build is in `package.json`:** scripts `build` and `start`; `build` in
  the list of `check` before the checks that read its output.
- **`react` is in `package.json` and component tests are missing or run without a DOM:** `jsdom`,
  `@testing-library/react`, `@testing-library/dom`; in the vitest configuration `environment: 'jsdom'` and
  `globals: true`. Another solution with which the tests run stays.
- **Framework or project name files as pages (`page.tsx`, `*Page.tsx`):** `eslint/no-restricted-imports` as an override
  for these files: `useState`, `useReducer`, `useEffect` from `react`, message with a reference to **Page components**.
- **A database driver, ORM or own store exists:** `forbidden` rule in the result of `boundaries(...)`: only the files
  with the methods named after the domain import the package or the store file. Type imports and `__tests__/` of the
  module are exempt. A store passed as an argument remains a matter for the review.
- **A schema library is in `package.json`:** replace type guards at the boundary with schemas, as a separate stage in
  step 6; open until then.
- **An E2E tool is in `package.json` and there are E2E tests in the repo:** group with `tests: true`, keep the folder
  out of `include` of vitest, separate workflow next to the pipeline.
- **More than one folder matches `moduleRoots`:** `jscpd` as a devDependency, script `lint:copies`, append it to the
  list of `check`; threshold such that today's state is green and a copied block of 15 lines is red.
- **`react`, server code or E2E tests are missing in the project:** delete the section **Frontend (React)**, **Server:
  access and data** or **E2E tests** in `CODING_STANDARDS.md`; if it is added later, the section comes back from the Git
  history.
- **The last scheduled run of `test:mutation` in the CI took over 30 minutes:** narrow `mutate` in `stryker.config.mjs`
  to domain logic, with a reason on the entry.

Done when `pnpm run lint:boundaries` prints no line with `unknown-folder` and no path of a generated file from step 3
and every line of the list has a status for the report (field **Setup**).

## 5. Counting and parking

Run every script from the list of `check` individually and count, with strict settings (for the count, switch on what
step 2 parked in advance): violations per rule and per folder, separated into production and test code. If a tool
reports more than 100 violations, a subagent counts for this tool (read only) and reports numbers and the three largest
clusters. Every cluster gets exactly one of two verdicts:

- **Mapping error:** The tool sees the project wrongly (missing types, missing group, output folder, framework
  convention). Back to step 3 or 4. From 100 hits of the same rule on, check this verdict first.
- **Code violation:** The code breaks the rule.

`pnpm run format` fixes violations of `format:check`. Every other code violation is parked, as narrowly as the tool
allows:

- **oxlint:** in `overrides` of `.oxlintrc.json` the rule set to `off`, `files` to the folders with violations. The rule
  of a plugin (`vitest`, `react`) needs `plugins` in the override and in `files` a glob for the files for which the base
  configuration loads the plugin (`*.test.*`); otherwise its other rules apply in the whole folder.
- **TypeScript:** the option in the project's tsconfig set to `false`.
- **Import boundaries:** `pnpm exec depcruise . --baseline` writes `.dependency-cruiser-known-violations.json`; as long
  as the file exists, the script `lint:boundaries` reads `depcruise . --ignore-known`. The file goes into
  `ignorePatterns` of oxfmt, its `parked` comment is in `.dependency-cruiser.cjs`.
- **knip:** `ignore`, `ignoreDependencies` or `ignoreIssues` per file.
- **File size:** `tokenLimitIgnored`.
- **Coverage:** threshold set to today's value, rounded down to the whole number.
- **Names, comments, module interface:** the places in `conventionExportNames`, `tsdocFiles` or
  `entrypointsWithoutImporter` in `checks.config.mjs`. From 10 places on, or if no key fits, the script enters the list
  of `check` only with its stage; the `parked` comment is then in `checks.config.mjs`.

Done when `pnpm run check` ends with 0, the commitment **Baseline** holds and every line of the parked entries has the
form `parked (<number>)`. Then commit: in wave 0 "chore(guardrails): wave 0", otherwise "chore(guardrails): setup
check".

## 6. Wave

The task names the scope (rules, folders or a number of places); otherwise it is the three parked entries with the
fewest places, on a tie by the order of the stages: import boundaries, types, lint, dead code, others. One stage per
entry:

1. Remove the parked entry and fix the violations of this one rule in the code. A place is fixed when its script no
   longer reports it without a new `oxlint-disable`; an `oxlint-disable` is allowed only at an external boundary, with a
   reason. If the scope covers only part of the places, the entry stays with the new number.
2. Run the commands of the baseline and `pnpm run check`; check the commitments.
3. Commit, with the rule and the number of fixed places in the message.

If a stage turns green only with changed behavior, it is reverted (`git restore .`, plus delete its newly created
files); the entry stays parked and is listed in the report with the reason. A stage with more than 50 places gets one
subagent per folder; each gets the rule, its files, the commitments and the commands from point 2.

**Dead code:** A file is deleted only if all three conditions apply: no load path from step 3 matches it, it is in no
`exports`, `files` or script of `package.json`, and `git grep -n '<file name without extension>'` finds its name nowhere
as a string. A green check replaces none of the three: it stays green when a file loaded by the framework is missing.

Done when every stage is committed or reverted, `git status --porcelain` is empty and `pnpm run check` ends with 0.

## 7. Re-check of the wave

Runs if step 6 has committed at least one stage.

- `MUTATION_BASE=$START pnpm run test:mutation:changed`; Stryker runs only this way, never as `pnpm run test:mutation`.
  Every surviving mutant is handled according to **Mutation tests** of the standards or is listed with file and line in
  the report.
- Run the skill `standards-review` against `START`; violations are fixed, suspicions are listed in the report.
- `git diff $START --stat -- '*.test.*' '*.spec.*'`: read every changed test file individually against the commitment
  **Baseline**.

Done when all three points have run, their fixes are committed and `pnpm run check` ends with 0.

## 8. Enforcement

Check every line with its command:

- Hooks active: `git config core.hooksPath` gives `.githooks`.
- Remote exists and pipeline green: `gh run list --workflow check --limit 1` or `glab ci list --per-page 1`.
- Main branch demands the check: on GitHub the status check of the job that runs `pnpm run check`
  (`gh api repos/{owner}/{repo}/branches/main/protection`), on GitLab "Pipelines must succeed" and a protected main
  branch (`glab api projects/:id`, `glab api projects/:id/protected_branches`), plus a pipeline schedule on Mondays for
  the mutation tests (`glab schedule list`).
- If both CI files are in the repo, they check the same: `grep -o 'pnpm run [a-z:]*' <file> | sort -u` gives the same
  list for `.github/workflows/check.yml` and `.gitlab-ci.yml`. The file of the unused platform stays in place.
- CI versions up to date: for each action in `check.yml`, `gh api repos/<action>/releases/latest --jq .tag_name` names
  the same major version; the image in `.gitlab-ci.yml` has the version from `.node-version`. A deviation is listed in
  the report as open and stays as it is in this run.
- `.github/CODEOWNERS` (GitLab: `.gitlab/CODEOWNERS`) names an owner for `.guardrails/`, `.githooks/`, `.github/` and
  the project files from step 2; the task names the owner, otherwise ask back.
- No threshold below these values, except with a `parked` comment: coverage 90 in `vitest.config.ts`, `break: 80` in
  `stryker.config.mjs`.
- Every exception in the project files carries its reason as a comment on the entry.

What is missing is listed in the report with the command that fixes it. Setting branch protection, creating CODEOWNERS
and pushing change what others see: do them only after consent in this conversation.

Done when every line has a status for the report (field **Setup**).

## Report

Fixed fields in this order; a field without content gets "none":

1. **Run:** kind, `START`, last commit.
2. **Baseline and final value:** exit code and test count per command, before and after.
3. **Unguarded:** test scripts that did not run, with the reason.
4. **Framework analysis:** the four points with evidence per framework; or "not run: no version changed".
5. **Setup:** for each line from steps 4 and 8 exactly one of: set up (with the red counterexample), already present,
   not due, open (with the reason or the command that fixes it).
6. **Parked:** the entries in descending order of the number of places, total before and after the run.
7. **Stages:** per stage the rule, number of fixed places, commit; reverted ones with the reason.
8. **Re-check:** surviving mutants, suspicions of the review, changed test files.
9. **Exceptions:** new `oxlint-disable` (`git diff $START | grep -c '^+.*oxlint-disable'`) and new `overrides`, each
   with the reason.
10. **Open questions.**
