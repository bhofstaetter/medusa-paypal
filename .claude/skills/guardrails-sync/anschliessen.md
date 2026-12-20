# Bestehende Dateien anschließen

Gilt in Welle 0 im Schritt **Vorlage holen** für jede Projektdatei und die `package.json`, die das Projekt schon hat.
Die Vorlage-Fassung zeigt `git show upstream/main:<datei>`. Die Zeilen der Reihe nach anwenden; eine Zeile, deren Datei
fehlt, entfällt. Was eine Zeile nicht nennt, bleibt, wie es im Projekt steht; eine bestehende Projektdatei ohne Zeile
bleibt unverändert und steht im Bericht unter **Offene Rückfragen**.

- **`.oxlintrc.json`:** `extends: ["./.guardrails/oxlintrc.json"]`. `ignorePatterns`, `jsPlugins`, `overrides` und
  Regeln, die `.guardrails/oxlintrc.json` nicht setzt, bleiben. Eine Regel, die dort gleich streng oder strenger steht,
  entfällt im Projekt; eine im Projekt strengere (`error` statt `warn`, engere Optionen) bleibt.
- **`tsconfig`:** Die tsconfig, von der die anderen des Projekts erben (bei nur einer: diese), bekommt
  `extends: "./.guardrails/tsconfig.json"`. Eine Option, die `.guardrails/tsconfig.json` auch setzt, entfällt im
  Projekt. Sie bleibt mit ihrem Wert nur, wenn `build`, `typecheck` oder `test` ohne sie rot ist: eine Strenge-Option
  (`strict*`, `no*`, `exact*`) geparkt, jede andere (Modulformat, Decorators) dauerhaft mit dem Grund als Kommentar am
  Eintrag.
- **Werkzeug-tsconfig:** `.guardrails/*`, `.dependency-cruiser.cjs` und die Konfigurationsdateien im Root brauchen
  Typen, sonst meldet oxlint dort hunderte Scheinfehler. Sie stehen einzeln in `include` (`**/*` erfasst Punktordner
  nicht), mit `allowJs` und `checkJs`. Setzt die tsconfig des Projekts `outDir` oder `module: Node16`, stehen sie statt
  dessen in einer eigenen `tsconfig.tooling.json`: `extends` auf `.guardrails/tsconfig.json`, `allowJs`, `checkJs`,
  `composite`, `emitDeclarationOnly` mit `outDir: "node_modules/.cache/tsconfig.tooling"` (`noEmit` lehnt tsc in einem
  referenzierten Projekt mit TS6310 ab). Die Haupt-tsconfig nennt sie in `references`: oxlint findet nur `tsconfig.json`
  und was sie referenziert. Das Script `typecheck` endet dann auf `&& tsc -p tsconfig.tooling.json --noEmit`.
- **`package.json`, Scripts:** Jedes Script der Vorlage, dessen Name im Projekt fehlt, kommt dazu. Ein Script gleichen
  Namens bleibt und bekommt mit `&&` angehängt, was das der Vorlage zusätzlich ausführt; `--coverage` bekommt nur der
  Lauf über die Modulordner. Ein Script, dessen Pfad unter `.guardrails/` nicht existiert, entfällt.
- **`package.json`, `check`:** Form und Liste der Vorlage (Schleife, die jeden Schritt ausführt und Fehler sammelt),
  dahinter die Schritte des bisherigen `check`, die darin fehlen. `build` steht vor dem ersten Schritt, der seine
  Ausgabe liest.
- **`devDependencies`:** Jedes Paket der Vorlage steht mit mindestens der Version der Vorlage in der Liste; eine höhere
  Version des Projekts bleibt.
- **`vitest`:** `coverage.thresholds` für `lines`, `functions`, `branches`, `statements` je 90; `coverage.include` nennt
  die Ordner aus `moduleRoots` und `src/shared/`.
- **`stryker`:** `thresholds.break: 80`. Eine `mutate`-Liste, die weniger Dateien trifft als die der Vorlage, bleibt mit
  Grund am Eintrag; `test:mutation:changed` liest sie aus `stryker.config.mjs`.
- **`knip`:** `entry` nennt die Einstiegsdateien des Projekts, Produktivcode mit `!` am Ende wie in der Vorlage. Jeder
  Workspace aus `pnpm-workspace.yaml` bzw. `workspaces` der `package.json` steht als Schlüssel unter `workspaces`.
- **Workspaces und Importgrenzen:** Meldet `pnpm run lint:boundaries` `no-non-package-json` für eine Datei in einem
  Workspace, kommt das Paket in die `package.json` dieses Workspace.
- **`.gitignore`, `.oxfmtrc.json`:** Jede Zeile, jeder Schlüssel und jeder Eintrag in `ignorePatterns`, den die Vorlage
  hat und das Projekt nicht, kommt dazu.
- **`AGENTS.md`:** bekommt den Abschnitt **Coding-Regeln** der Vorlage im Wortlaut.

Werte, die `moduleRoots` oder Einstiegsdateien brauchen (`coverage.include`, `entry`), setzen die Schritte
**Framework-Analyse** und **Struktur abbilden**.

Fertig, wenn jede übrige Zeile, deren Datei besteht, erfüllt ist und `git diff -- <datei>` je Projektdatei und für die
`package.json` nur Einträge entfernt, die eine Zeile oben mit „entfällt" deckt.
