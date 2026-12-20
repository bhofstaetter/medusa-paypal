# AGENTS.md

## Coding-Regeln

- **Lesen:** Vor der ersten Dateiänderung oder dem ersten Review einer Sitzung `CODING_STANDARDS.md` vollständig lesen.
  Sie nennt, was `pnpm run check` nicht prüft.
- **Fertig:** Eine Aufgabe, die Dateien geändert hat, ist erst fertig, wenn `pnpm run check` nach der letzten Änderung
  mit Exit-Code 0 endet. Eine Meldung wird im Code behoben; was dabei unverändert bleibt und was erlaubt ist, nennt die
  Einleitung von `CODING_STANDARDS.md`.
- **`.guardrails/`:** Der Ordner bleibt unverändert. Ausnahmen: eine Anfrage, die die Änderung wörtlich verlangt, und
  das Update durch den Skill `guardrails-sync`.
- **Review** eines Branches, Pull Requests oder Diffs: zuerst `.claude/skills/standards-review/SKILL.md` lesen, dann
  seinem Ablauf folgen.
