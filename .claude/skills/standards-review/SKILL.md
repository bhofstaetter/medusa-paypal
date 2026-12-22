---
name: standards-review
description:
  Review of a diff against CODING_STANDARDS.md and the smells that no tool of this repo reports. Use when a branch, a
  pull request or the changes since a given state are to be checked.
---

You coordinate steps 1 to 6; subagents read the diff.

## Procedure

### 1. Fixed point

The fixed point is the state the task names (commit, branch, tag), for a pull request `origin/<target-branch>`, if none
is given `origin/main`; the checked branch itself is never the fixed point. What is checked is the checked-out state
including everything uncommitted.

- `<base>`: output of `git merge-base <fixed-point> HEAD`
- Diff: `git diff <base>`
- New files: `git ls-files --others --exclude-standard`; they belong to the diff in full
- Commit list: `git log <base>..HEAD --oneline`

Done when `git rev-parse <fixed-point>` resolves and `git diff --name-only <base>` together with the new files names at
least one file. If either is not the case, the review ends with exactly this message.

### 2. Tools

```
pnpm run check
MUTATION_BASE=<fixed-point> pnpm run test:mutation:changed
```

- **Missing script:** The guardrails include in `check` the scripts `format:check`, `lint`, `lint:boundaries`,
  `lint:interface`, `lint:names`, `lint:comments`, `lint:tokens`, `lint:unused`, `typecheck`, `test` and next to it
  `test:mutation:changed`. Each one that is missing from `scripts` in `package.json` is listed in the report under
  **Tools** as "missing, unchecked"; if `test:mutation:changed` is missing, the second command is dropped.
- **Red command:** If an existing command ends with a code other than 0, its output is the report and the review ends
  here.

Done when every existing command has ended with 0 and the missing scripts are noted.

### 3. Chunks

Files and lines: `git diff --numstat <base>`, plus every new file with its line count (`wc -l`). The changed lines of a
file are added plus deleted.

**Not read** are lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`) and files that match a
pattern from `ignorePatterns` in `.oxfmtrc.json` in the state of the base (`git show <base>:.oxfmtrc.json`). They do not
count toward the limits below.

- **Small** (at most 15 files and at most 400 changed lines): one chunk.
- **Large** (everything else): Every file goes into the chunk of the first line that matches its path.
  1. Configuration, one chunk: `.guardrails/`, `.githooks/`, `.github/`, `.gitlab-ci.yml`, files in the repo root.
  2. Module, one chunk per module: a folder that `moduleRoots` in `checks.config.mjs` matches.
  3. Group, one chunk per group: every entry in `groups` of `.dependency-cruiser.cjs`, `src/shared/`, the files directly
     in `src/`.
  4. Rest, also when `.dependency-cruiser.cjs` is missing: one chunk per folder of the top two levels (`docs/api/x.md` →
     `docs/api`).

  A `__tests__/` belongs to the chunk of its parent folder; if that one is split, it does not count as a subfolder and
  goes into the chunk of that folder with the most changed lines. A chunk over 600 changed lines must be split: one
  chunk per direct subfolder, the files directly in the folder together as one; without subfolders the files in path
  order into chunks of at most 600 lines. This repeats until every chunk has at most 600 lines or consists of one file.
  Every chunk stays separate, even with a single file.

- **Markdown** is read only against **Remove what is orphaned** (docs that are no longer true after the change); code
  examples in the docs are exempt from the rules for code.

Done when every file of the diff is in exactly one chunk or under "not read": files of all chunks plus files not read =
lines from `git diff --name-only <base>` plus new files.

### 4. Reading in three waves

Every reader is a fresh subagent without the history of this session. If the session cannot start subagents, you carry
out the assignments yourself one after the other, and the report states under **Tools** "read without subagents". The
reader gets:

- the assignment of its wave verbatim,
- `<base>` and its file list; new files are marked as "new, read in full",
- the commit list,
- the wording of the task or ticket.

Readers run in batches of at most six at once; the next batch starts when every reader of the previous one has reported.
A wave starts when the previous one has reported completely.

**Wave 1, one reader per chunk:**

> Read `CODING_STANDARDS.md` and the sections **Tool gaps** and **Smells** in
> `.claude/skills/standards-review/SKILL.md`. Your diff: `git diff <base> -- <your files>`. Check every hunk against
> every rule and every entry; read beyond the hunk (whole file, importers, search in the repo) where an entry says so.
> You only read and search (files, `git diff`, `git log`, `git grep`): the working state stays unchanged, no `pnpm`
> script runs.
>
> One line per finding:
> `<file>:<line> | <name of the rule, the gap or the smell> | violation or suspicion | "<verbatim quote>" | <fix>`. If a
> finding concerns several files, all places are in the first field. A violation is the breach of a rule from
> `CODING_STANDARDS.md` or of an entry under **Tool gaps**; every smell is a suspicion. What a script from
> `pnpm run check` checks is not a finding.
>
> After that two lines: `Read: <every file of your list that was read>` and
> `No finding: <every ## heading from CODING_STANDARDS.md, plus "Tool gaps" and "Smells", as far as without a finding>`.
> No explanation beyond these lines.

**Wave 2, one reader for the whole.** It gets the same assignment with three changes:

- Instead of a chunk: the chunk list, the output of `git diff --stat <base>` and the newly exported names
  (`git diff <base> | grep '^+export'`, plus `grep -n '^export'` over the new files). It does not get the findings from
  wave 1.
- It checks only what no chunk shows on its own: **Copied code in the repo**, **Duplicated Code** across chunks,
  **Shotgun Surgery**, **Divergent Change**, **Exported type without importer**, **Loosened configuration** and changed
  public interfaces (`exports` of `package.json`, route paths; name in the finding "Public interface", always a
  suspicion).
- Its closing lines name the checked entries instead of the files.

**Wave 3, cross-check.** First you merge findings: same name and same place, or same name and same quote in several
places, become one finding with all places. Then every violation goes to a cross-checker, 15 violations per
cross-checker (the last one gets the rest), across chunk boundaries. Suspicions go into the report unchecked.

> Read `CODING_STANDARDS.md` and the section **Tool gaps** in `.claude/skills/standards-review/SKILL.md`. You only read
> and search. Check each finding in this order; the first line that applies is the verdict:
>
> 1. The quote is not at the stated place → `rejected: quote missing`.
> 2. A tool from `pnpm run check` reports the place as an error (a warning does not count) →
>    `rejected: tool reports it`.
> 3. The observation is right, but the stated rule is not broken at this place →
>    `suspicion: <why the rule does not apply>`.
> 4. Otherwise → `confirmed: <the sentence of the rule that the place breaks>`.
>
> Answer: one line per finding `<no.> | <verdict>`.

Done when every reader from wave 1 has delivered both closing lines, the `Read:` lines together add up to the files of
all chunks and every violation has a verdict. A chunk whose reader left out a file is read in full by a new reader
before wave 2; the new reader's findings replace those of the first.

### 5. Report

Four headings in this order, findings in the line format from wave 1:

1. **Tools:** per command from step 2 "green" or "missing, unchecked".
2. **Violations:** every confirmed finding, sorted by severity:
   1. Data leak: the first four rules under **Server: access and data** in `CODING_STANDARDS.md`
   2. **Loosened configuration**
   3. all others, in the order of the chunk list
3. **Suspicions:** smells, findings from wave 2 as "Public interface" and downgraded violations. Written out are the ten
   that concern the most files (on a tie by path); the rest as a number per name.
4. **Scope:** per chunk the number of files and changed lines, the files not read, rejected findings as a number per
   reason.

Closing line: `<number> violations, <number> suspicions; most severe: <first finding line under Violations>`.

### 6. Fixing

Only if the task demands it; the confirmed violations are fixed, a suspicion only if the task names it. Remember
`<before>` = `git rev-parse HEAD`. One commit per chunk; a violation across several chunks gets its own commit per rule.
After every commit the commands from step 2 run. If one ends with anything other than 0, the same chunk is corrected and
the commit amended (`git commit --amend`) until both end with 0; only then does the next commit begin.

Done when waves 1 and 3 over `git diff <before> HEAD` deliver no confirmed violation anymore; a new one is fixed in the
same way.

## Tool gaps

What the standards demand or presuppose but the tools let through. Rule names in bold are in `CODING_STANDARDS.md`.

- **Loosened configuration:** The diff changes `.guardrails/`, `.oxlintrc.json`, `tsconfig.json`,
  `.dependency-cruiser.cjs`, `knip.jsonc`, `checks.config.mjs`, `vitest.config.ts`, `stryker.config.mjs`, `.githooks/`,
  `.github/` or `.gitlab-ci.yml`. Every such hunk is a violation, unless the task demands it literally. Also allowed is
  what the introduction of `CODING_STANDARDS.md` names.
- **Sham reason:** The reason behind an `oxlint-disable` repeats the rule or says "necessary" (rule **Comments**, case
  1).
- **Describing comment:** A `//` says what the next line does. The tool checks only JSDoc; for `//` the three cases
  under **Comments** apply.
- **Exported type without importer:** A type is exported because it appears in the signature of an export, and
  `git grep` finds its name in no `import` of another file; knip counts it as used. Fix: remove `export`.
- **Domain logic in the frame:** A file directly in `src/` contains domain logic (rule **Thin callers**).
- **Raw data access:** A handler or a route reads, writes or deletes directly through store, table or ORM (rule
  **Methods named after the domain**).
- **Incomplete guard:** A `value is <Type>` checks fewer fields than the type has (rule **Check at the boundary**);
  `JSON.parse`, `decodeURIComponent` or `new URL` run at the boundary without error handling.
- **Rebuilt type:** A new type names fields that an existing type already has (rule **Derive types**).
- **Copied code in the repo:** The diff adds logic that already exists outside the diff. Search with `git grep` for
  every new function name and every new string literal of the diff.
- **Dialog without modality:** `<dialog open>` without `showModal()`: no focus trap, no closing with Escape.

In trial runs without a review, agents most often broke: **Comments**, **Bypass in the name**, **Methods named after the
domain**, **Derive types**, **Check at the boundary**, **Page components**.

## Smells

Fowler, _Refactoring_, ch. 3. Always a suspicion; where the standards explicitly demand something, they win.

- **Mysterious Name:** The name does not say what the thing does or holds. → rename; if no honest name can be found, the
  design is unclear.
- **Duplicated Code:** The same logic in several hunks. → extract the shared form.
- **Feature Envy:** A function reaches into foreign data more than into its own. → move it to the data.
- **Data Clumps:** The same fields or parameters travel together. → one type.
- **Primitive Obsession:** A string or a number stands for a domain concept. → a small type of its own.
- **Repeated Switches:** The same `switch` or the same `if` chain over the same type in several places. → one table that
  both use.
- **Shotgun Surgery:** One domain change is spread over many files. → bring together what changes together.
- **Divergent Change:** One file changes for several independent reasons. → split.
- **Speculative Generality:** Abstraction, parameter or option that the task does not need. → remove.
- **Message Chains:** Chains of three or more calls (`a.b().c().d()`). → hide behind a method of the first object.
- **Middle Man:** A function that only passes on. → call the target directly.
- **Refused Bequest:** A subclass overrides or ignores most of what it inherits. → composition.
