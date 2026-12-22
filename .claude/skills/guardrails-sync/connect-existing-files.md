# Connect existing files

Applies in wave 0 in the step **Connect project files** to every project file and to `package.json`, which the project
already has. The reference version of a file is its last version in the Git history of this repo that was connected
(`git log --oneline -- <file>`, `git show <commit>:<file>`). Apply the lines in order; a line whose file is missing is
dropped. What a line does not name stays as it is in the project; an existing project file without a line stays
unchanged and is listed in the report under **Open questions**.

- **`.oxlintrc.json`:** `extends: ["./.guardrails/oxlintrc.json"]`. `ignorePatterns`, `jsPlugins`, `overrides` and rules
  that `.guardrails/oxlintrc.json` does not set stay. A rule that is equally strict or stricter there is dropped in the
  project; one that is stricter in the project (`error` instead of `warn`, narrower options) stays.
- **`tsconfig`:** The tsconfig from which the others of the project inherit (if there is only one: that one) gets
  `extends: "./.guardrails/tsconfig.json"`. An option that `.guardrails/tsconfig.json` also sets is dropped in the
  project. It stays with its value only if `build`, `typecheck` or `test` is red without it: a strictness option
  (`strict*`, `no*`, `exact*`) parked, any other (module format, decorators) permanently with the reason as a comment on
  the entry.
- **Tool tsconfig:** `.guardrails/*`, `.dependency-cruiser.cjs` and the configuration files in the root need types,
  otherwise oxlint reports hundreds of false errors there. They are listed individually in `include` (`**/*` does not
  cover dot folders), with `allowJs` and `checkJs`. If the project's tsconfig sets `outDir` or `module: Node16`, they
  are instead in a separate `tsconfig.tooling.json`: `extends` to `.guardrails/tsconfig.json`, `allowJs`, `checkJs`,
  `composite`, `emitDeclarationOnly` with `outDir: "node_modules/.cache/tsconfig.tooling"` (tsc rejects `noEmit` in a
  referenced project with TS6310). The main tsconfig names it in `references`: oxlint finds only `tsconfig.json` and
  what it references. The script `typecheck` then ends with `&& tsc -p tsconfig.tooling.json --noEmit`.
- **`package.json`, scripts:** Every script of the reference version whose name is missing in the project is added. A
  script of the same name stays and gets, appended with `&&`, what that of the reference version runs in addition; only
  the run over the module folders gets `--coverage`. A script whose path under `.guardrails/` does not exist is dropped.
- **`package.json`, `check`:** Form and list of the reference version (loop that runs every step and collects failures),
  followed by the steps of the previous `check` that are missing in it. `build` comes before the first step that reads
  its output.
- **`devDependencies`:** Every package of the reference version is in the list with at least the version of the
  reference version; a higher version of the project stays.
- **`vitest`:** `coverage.thresholds` for `lines`, `functions`, `branches`, `statements` 90 each; `coverage.include`
  names the folders from `moduleRoots` and `src/shared/`.
- **`stryker`:** `thresholds.break: 80`. A `mutate` list that matches fewer files than that of the reference version
  stays with a reason on the entry; `test:mutation:changed` reads it from `stryker.config.mjs`.
- **`knip`:** `entry` names the entry files of the project, production code with `!` at the end as in the reference
  version. Every workspace from `pnpm-workspace.yaml` or `workspaces` of `package.json` is a key under `workspaces`.
- **Workspaces and import boundaries:** If `pnpm run lint:boundaries` reports `no-non-package-json` for a file in a
  workspace, the package goes into the `package.json` of this workspace.
- **`.gitignore`, `.oxfmtrc.json`:** Every line, every key and every entry in `ignorePatterns` that the reference
  version has and the project does not is added.
- **`AGENTS.md`:** gets the section **Coding rules** of the reference version verbatim.

Values that need `moduleRoots` or entry files (`coverage.include`, `entry`) are set by the steps **Framework analysis**
and **Map the structure**.

Done when every remaining line whose file exists is met and `git diff -- <file>`, for each project file and for
`package.json`, removes only entries that a line above covers with "dropped".
