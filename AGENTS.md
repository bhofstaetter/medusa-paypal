# AGENTS.md

## Coding rules

- **Read:** Before the first file change or the first review of a session, read `CODING_STANDARDS.md` completely. It
  states what `pnpm run check` does not check.
- **Done:** A task that changed files is done only once `pnpm run check` ends with exit code 0 after the last change.
  What a message reports must be fixed in the code; the introduction of `CODING_STANDARDS.md` states what stays
  unchanged and what is allowed.
- **`.guardrails/`:** The folder stays unchanged. Exception: a task that demands the change literally.
- **Review** of a branch, pull request or diff: first read `.claude/skills/standards-review/SKILL.md`, then follow its
  procedure.
