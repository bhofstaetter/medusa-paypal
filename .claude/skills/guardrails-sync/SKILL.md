---
name: guardrails-sync
description:
  Guardrails dieser Vorlage in ein Projekt einbauen und aktuell halten (Fork oder bestehendes Repo). Nutzen für ersten
  Einbau, Update aus der Vorlage, nächste Welle geparkter Verstöße, neues Framework, neue Datenschicht, neues
  E2E-Werkzeug, neuen Remote und zur Prüfung der Einrichtung.
---

Jeder Lauf geht die Schritte 1 bis 8 in dieser Reihenfolge durch und endet mit dem Bericht. Ein Schritt ist fertig, wenn
sein „Fertig, wenn" zutrifft. Schritt 1 bestimmt die Art des Laufs:

- **Welle 0:** `.guardrails-version` fehlt. Schritte 6 und 7 entfallen.
- **Folgewelle:** `.guardrails-version` besteht und es gibt geparkte Einträge. Alle Schritte.
- **Update:** `.guardrails-version` besteht, kein geparkter Eintrag. Schritte 6 und 7 entfallen.

## Zusagen

- **Ausgangswert:** Die Befehle sind `build`, `typecheck`, `test` und jedes weitere Test-Script der `package.json`
  (Integration, E2E), einzeln, dazu das `check` des Projekts, soweit es sie gibt; ohne `test:mutation*` und
  Watch-Scripts. Je Befehl zählen Exit-Code und Zahl der bestandenen Tests aus der Zusammenfassung des Runners. Ab Ende
  von Schritt 2 gilt nach jedem Schritt und jeder Stufe: jeder Befehl endet mit 0 (`check` ab Ende von Schritt 5), die
  Zahl der Tests je Befehl ist nicht kleiner, kein Test ist gelöscht, übersprungen oder in seiner Aussage abgeschwächt.
- **Wellen:** Ein Lauf ist eine Welle auf dem Branch `guardrails-sync`, ohne Push. Am Ende endet `pnpm run check` mit 0
  und der Branch lässt sich mergen. Die Schritte 1 bis 5 ändern Konfiguration und Format, Code ändern nur die Schritte 6
  und 7.
- **Parken:** Eine Regel, deren Verstöße dieser Lauf nicht behebt, wird ausgesetzt, so eng wie Schritt 5 es je Werkzeug
  nennt. Am Eintrag steht der Kommentar `geparkt (<Zahl der Stellen>): <Regel>`. Offen ist, was
  `git grep -n --untracked geparkt -- . ':!.claude'` zeigt. Einträge entstehen nur in Schritt 2 und 5; in Schritt 6
  sinken ihre Zahl und die Zahlen an ihnen.
- **Rot zuerst:** Für jede Regel, die der Lauf in Lint, Importgrenzen oder einer Schwelle einrichtet: ein Gegenbeispiel
  anlegen, das genau diese Regel bricht; das zuständige Script endet ungleich 0 und nennt die Regel; Gegenbeispiel
  entfernen, bis `git status --short` es nicht mehr zeigt. Ausgenommen: Scripts, Gruppen, gestrichene Abschnitte, die
  Mutationsschwelle.
- **Nur strenger:** Der Code wird an die Regel angepasst, verhaltensgleich. Eine Regel wird nur dort dauerhaft
  ausgenommen, wo das Framework das Muster verlangt (Default-Export einer Route), als `overrides` für genau diese
  Dateien mit Grund. Öffentliche Schnittstellen (`exports` der `package.json`, Routenpfade, Namen in der Doku) bleiben.
- **Rückfrage:** Der Lauf fragt nur dort nach, wo dieser Skill „Rückfrage" oder „Zustimmung" nennt. Alles andere
  entscheidet er nach diesem Skill und nennt es im Bericht.

## 1. Stand und Ausgangswert

1. `git status --porcelain` ist leer; sonst endet der Lauf mit diesem Befund. `git rev-parse HEAD` als `START` notieren,
   dann `git switch -c guardrails-sync`; besteht der Branch schon: Rückfrage.
2. Lesen: `package.json` (Abhängigkeiten, Scripts, Workspaces), Ordner mit Code, vorhandene Konfigurationen der
   Werkzeuge, CI-Dateien, `git remote -v`, `.guardrails-version`, die geparkten Einträge.
3. Ausgangswert messen. Endet ein Befehl ungleich 0, endet der Lauf mit diesem Befund. Ein Test-Script, das vor dem
   ersten Test abbricht, weil ein Dienst fehlt, zählt nicht zum Ausgangswert und steht im Bericht als unbewacht.

Fertig, wenn `START`, je Befehl Exit-Code und Testzahl und die Art des Laufs notiert sind.

## 2. Vorlage holen

Die Vorlage ist das Remote `upstream`. Fehlt es, nennt die Anfrage die URL, sonst Rückfrage;
`git remote add upstream <url>`, dann `git fetch upstream`.

- **Pfade der Vorlage** kommen unverändert aus ihr und werden im Projekt nie von Hand geändert:
  `git checkout upstream/main -- .guardrails .githooks .claude/skills/standards-review .claude/skills/guardrails-sync`.
- **CI:** Hat das Projekt keine Pipeline, kommt die Datei seiner Plattform aus der Vorlage
  (`.github/workflows/check.yml` bzw. `.gitlab-ci.yml`). Hat es eine, bleibt sie und führt danach `pnpm run check` und
  je Pull Request `pnpm run test:mutation:changed` aus.
- **Projektdateien** (`.oxlintrc.json`, `tsconfig.json`, `.dependency-cruiser.cjs`, `knip.jsonc`, `checks.config.mjs`,
  `vitest.config.*`, `stryker.config.mjs`, `.oxfmtrc.json`, `.gitignore`, `AGENTS.md`, `CLAUDE.md`,
  `CODING_STANDARDS.md`): Fehlt eine, kommt sie aus der Vorlage (`git show upstream/main:<datei> > <datei>`). Besteht
  eine in Welle 0 schon, ebenso die `package.json`: vor der ersten Änderung `anschliessen.md` neben diesem Skill ganz
  lesen und jede Datei nach ihrer Zeile dort anschließen. Ab dem zweiten Lauf zeigt
  `git diff $(cat .guardrails-version) upstream/main -- <datei>` je Projektdatei und für die `package.json`, was die
  Vorlage seither geändert hat; genau das wird nachgezogen, gestrichene Abschnitte bleiben gestrichen, solange ihre
  Bedingung aus Schritt 4 zutrifft.
- **`.node-version`, `engines`, `packageManager`:** Die Werte des Projekts bleiben.

Danach `pnpm install` und `git rev-parse upstream/main > .guardrails-version`. Bricht eine Option der Grundkonfiguration
`build`, `typecheck` oder `test`, wird sie sofort geparkt (Schritt 5, TypeScript).

Fertig, wenn
`git diff upstream/main -- .guardrails .githooks .claude/skills/standards-review .claude/skills/guardrails-sync` leer
ist und die Zusage **Ausgangswert** hält. `pnpm run check` darf bis Ende von Schritt 5 ungleich 0 enden. Committet wird
erst am Ende von Schritt 5: Der pre-commit-Hook prüft gestagte Dateien mit allen Regeln.

## 3. Framework-Analyse

Vorlage und Skills kennen kein Framework: Der Lauf ermittelt dessen Eigenheiten am Projekt, bevor ein Verstoß zählt.
Ohne Analyse meldet knip geladene Dateien als tot, und wer sie löscht, zerstört das Projekt bei grünem Check.

Die Analyse läuft in Welle 0 und wenn `git diff $(git log -1 --format=%H -- .guardrails-version) -- package.json` ein
neues Framework oder eine geänderte Framework-Version zeigt. Ein Framework ist jede direkte Abhängigkeit, die nicht in
der `package.json` der Vorlage steht (`git show upstream/main:package.json`) und einen eigenen Build, ein eigenes CLI
(`bin` in ihrer `package.json`) oder Laden per Pfad hat. Je Framework vier Punkte ermitteln und eintragen, jeden Eintrag
mit seinem Beleg (Datei und Stelle) als Grund:

- **Geladen:** Dateien, die es über den Pfad lädt, und die Exportnamen, die es dort verlangt. Quellen: seine
  kompilierten Loader unter `node_modules` (Ordnernamen in Anführungszeichen, Glob-Muster, `readdir`), `exports`,
  `files`, `bin` und Scripts der `package.json`, Pfade als String in Konfigurationen, Workspaces. Eintragen: `entry` in
  `knip.jsonc`, `entrypointsWithoutImporter`, `conventionExportNames`, Default-Exporte als `overrides` für genau diese
  Dateien.
- **Generiert:** Dateien, die es erzeugt (Build-Ausgabe, Typen, Migrationen, Clients). Quellen: Ausgabepfade seiner
  Build- und Generier-Befehle, `.gitignore`, Dateiköpfe („generated"). Eintragen, nur für die Prüfungen, die die Datei
  nicht bestehen kann: `ignorePatterns` von oxlint und oxfmt, `buildOutputs` in `.dependency-cruiser.cjs`, `exclude` der
  tsconfig, `tokenLimitIgnored`, `ignore` in `knip.jsonc`, Abdeckung, `mutate`, `.gitignore`. Generierte Typen, die der
  Code importiert, liest die Typprüfung weiter.
- **Prüfwerkzeuge:** Lint-Plugin, eigener Prüf-Befehl, Generierung, die vor der Typprüfung laufen muss. Quellen: Pakete
  desselben Herausgebers in `node_modules` und im Registry, seine `bin`, die bestehende Lint-Konfiguration. Eintragen:
  das Plugin als `jsPlugins` in `.oxlintrc.json`, jede seiner Regeln auf `error`; einen Befehl als Script in der Liste
  von `check`, Generierung vor `typecheck`.
- **Konventionen:** Namen und Ordner, die es vorgibt, und Regeln, die keines seiner Werkzeuge prüft. Quellen: seine Doku
  und die Regeln für Agenten, die es mitliefert. Eintragen: Ordner in Schritt 4, die Regeln als eigener Abschnitt je
  Framework in der `CODING_STANDARDS.md` des Projekts. Widerspricht eine Empfehlung den Standards, gelten die Standards,
  außer das Framework verlangt das Muster technisch.

Die Ergebnisse stehen nur in diesen Projektdateien und im Bericht: nichts davon in den Pfaden der Vorlage, keine eigene
Datei dafür.

Gegenprobe, in jedem Lauf: Jede Datei, die `pnpm run lint:unused` als ungenutzt meldet, liegt außerhalb aller
ermittelten Ladepfade, und kein Script aus `check` meldet eine generierte Datei.

Fertig, wenn je Framework jeder der vier Punkte einen Beleg oder „nichts gefunden, gesucht in <Quellen>" hat und die
Gegenprobe für jede gemeldete Datei zutrifft.

## 4. Struktur abbilden

- **Modulordner:** Ordner, deren Unterordner Deep Modules sind (`index.ts`, `lib/`, `__tests__/`), als Regex in
  `moduleRoots` in `checks.config.mjs`, z. B. `src/workflows/[^/]+`.
- **Gruppen:** Jeder weitere Ordner mit Code bekommt eine Gruppe in `groups` in `.dependency-cruiser.cjs` und eine Zeile
  in der Tabelle unter **Deep Modules** der Standards. `mayImport` nennt genau die Gruppen, die der Ordner heute
  importiert, `comment` den Zweck. Ein Ordner, der ganz aus Tests besteht (Integrationstests, E2E), bekommt
  `tests: true`.

Zusätzlich einrichten, was fällig ist; die Bedingung jeder Zeile wird in jedem Lauf geprüft:

- **Ein Bundler, Loader oder Framework mit eigenem Build steht in der `package.json`:** Scripts `build` bzw. `start`;
  `build` in der Liste von `check` vor den Prüfungen, die seine Ausgabe lesen.
- **`react` steht in der `package.json` und Komponententests fehlen oder laufen ohne DOM:** `jsdom`,
  `@testing-library/react`, `@testing-library/dom`; in der vitest-Konfiguration `environment: 'jsdom'` und
  `globals: true`. Eine andere Lösung, mit der die Tests laufen, bleibt.
- **Framework oder Projekt benennen Dateien als Seite (`page.tsx`, `*Page.tsx`):** `eslint/no-restricted-imports` als
  Override für diese Dateien: `useState`, `useReducer`, `useEffect` aus `react`, Meldung mit Verweis auf
  **Seiten-Komponenten**.
- **Ein Datenbanktreiber, ORM oder eigener Store besteht:** `forbidden`-Regel im Ergebnis von `boundaries(...)`: Das
  Paket bzw. die Store-Datei importieren nur die Dateien mit den fachlich benannten Methoden. Typ-Importe und
  `__tests__/` des Moduls sind ausgenommen. Ein als Argument gereichter Store bleibt Sache des Reviews.
- **Eine Schema-Bibliothek steht in der `package.json`:** Type Guards an der Grenze durch Schemata ersetzen, als eigene
  Stufe in Schritt 6; bis dahin offen.
- **Ein E2E-Werkzeug steht in der `package.json` und es gibt E2E-Tests im Repo:** Gruppe mit `tests: true`, Ordner aus
  `include` von vitest heraushalten, eigener Workflow neben der Pipeline.
- **Mehr als ein Ordner passt auf `moduleRoots`:** `jscpd` als devDependency, Script `lint:copies`, an die Liste von
  `check` anhängen; Schwelle so, dass der heutige Stand grün ist und ein kopierter Block von 15 Zeilen rot.
- **`react`, Server-Code bzw. E2E-Tests fehlen im Projekt:** den Abschnitt **Frontend (React)**, **Server: Zugriff und
  Daten** bzw. **E2E-Tests** in `CODING_STANDARDS.md` streichen; kommt es später dazu, kommt der Abschnitt aus der
  Vorlage zurück.
- **Der letzte geplante Lauf von `test:mutation` in der CI brauchte über 30 Minuten:** `mutate` in `stryker.config.mjs`
  auf Fachlogik eingrenzen, mit Grund am Eintrag.

Fertig, wenn `pnpm run lint:boundaries` keine Zeile mit `unknown-folder` und keinen Pfad einer generierten Datei aus
Schritt 3 ausgibt und jede Zeile der Liste einen Stand für den Bericht hat (Feld **Einrichtung**).

## 5. Zählung und Parken

Jedes Script aus der Liste von `check` einzeln ausführen und zählen, mit scharfen Einstellungen (was Schritt 2 vorab
geparkt hat, für die Zählung einschalten): Verstöße je Regel und je Ordner, getrennt nach Produktiv- und Testcode.
Meldet ein Werkzeug mehr als 100 Verstöße, zählt für dieses Werkzeug ein Subagent (nur lesen) und meldet Zahlen und die
drei größten Häufungen. Jede Häufung bekommt genau eines von zwei Urteilen:

- **Abbildungsfehler:** Das Werkzeug sieht das Projekt falsch (fehlende Typen, fehlende Gruppe, Ausgabeordner,
  Framework-Konvention). Zurück zu Schritt 3 oder 4. Ab 100 Treffern derselben Regel zuerst dieses Urteil prüfen.
- **Codeverstoß:** Der Code bricht die Regel.

Verstöße von `format:check` behebt `pnpm run format`. Jeder andere Codeverstoß wird geparkt, so eng wie das Werkzeug es
erlaubt:

- **oxlint:** in `overrides` der `.oxlintrc.json` die Regel auf `off`, `files` auf die Ordner mit Verstößen. Die Regel
  eines Plugins (`vitest`, `react`) braucht `plugins` im Override und in `files` einen Glob auf die Dateien, für die die
  Grundkonfiguration das Plugin lädt (`*.test.*`); sonst gelten dessen übrige Regeln im ganzen Ordner.
- **TypeScript:** die Option in der tsconfig des Projekts auf `false`.
- **Importgrenzen:** `pnpm exec depcruise . --baseline` schreibt `.dependency-cruiser-known-violations.json`; solange es
  die Datei gibt, lautet das Script `lint:boundaries` `depcruise . --ignore-known`. Die Datei kommt in `ignorePatterns`
  von oxfmt, ihr `geparkt`-Kommentar steht in `.dependency-cruiser.cjs`.
- **knip:** `ignore`, `ignoreDependencies` bzw. `ignoreIssues` je Datei.
- **Dateigröße:** `tokenLimitIgnored`.
- **Abdeckung:** Schwelle auf den heutigen Wert, abgerundet auf die ganze Zahl.
- **Namen, Kommentare, Modul-Interface:** die Stellen in `conventionExportNames`, `tsdocFiles` bzw.
  `entrypointsWithoutImporter` in `checks.config.mjs`. Ab 10 Stellen, oder wenn kein Schlüssel passt, kommt das Script
  erst mit seiner Stufe in die Liste von `check`; der `geparkt`-Kommentar steht dann in `checks.config.mjs`.

Fertig, wenn `pnpm run check` mit 0 endet, die Zusage **Ausgangswert** hält und jede Zeile der geparkten Einträge die
Form `geparkt (<Zahl>)` hat. Dann committen: in Welle 0 „Welle 0: Einbau", sonst „Update auf Vorlage <die ersten 7
Zeichen aus `.guardrails-version`>".

## 6. Welle

Den Umfang nennt die Anfrage (Regeln, Ordner oder eine Zahl von Stellen); sonst sind es die drei geparkten Einträge mit
den wenigsten Stellen, bei Gleichstand nach der Reihenfolge der Stufen: Importgrenzen, Typen, Lint, toter Code, übrige.
Je Eintrag eine Stufe:

1. Den geparkten Eintrag entfernen und die Verstöße dieser einen Regel im Code beheben. Behoben ist eine Stelle, wenn
   ihr Script sie ohne neues `oxlint-disable` nicht mehr meldet; ein `oxlint-disable` steht nur an einer externen
   Grenze, mit Grund. Deckt der Umfang nur einen Teil der Stellen, bleibt der Eintrag mit der neuen Zahl.
2. Die Befehle des Ausgangswerts und `pnpm run check` ausführen; die Zusagen prüfen.
3. Committen, mit Regel und Zahl der behobenen Stellen in der Nachricht.

Geht eine Stufe nur mit geändertem Verhalten grün, wird sie zurückgenommen (`git restore .`, dazu ihre neu angelegten
Dateien löschen); der Eintrag bleibt geparkt und steht im Bericht mit dem Grund. Eine Stufe mit mehr als 50 Stellen
bekommt je Ordner einen Subagenten; jeder bekommt die Regel, seine Dateien, die Zusagen und die Befehle aus Punkt 2.

**Toter Code:** Gelöscht wird eine Datei nur, wenn alle drei Bedingungen zutreffen: Kein Ladepfad aus Schritt 3 trifft
sie, sie steht in keinem `exports`, `files` oder Script der `package.json`, und `git grep -n '<Dateiname ohne Endung>'`
findet ihren Namen nirgends als String. Ein grüner Check ersetzt keine der drei: Er bleibt grün, wenn eine vom Framework
geladene Datei fehlt.

Fertig, wenn jede Stufe committet oder zurückgenommen ist, `git status --porcelain` leer ist und `pnpm run check` mit 0
endet.

## 7. Nachprüfung der Welle

Läuft, wenn Schritt 6 mindestens eine Stufe committet hat.

- `MUTATION_BASE=$START pnpm run test:mutation:changed`; Stryker läuft nur so, nie als `pnpm run test:mutation`. Jeder
  überlebende Mutant wird nach **Mutationstests** der Standards behandelt oder steht mit Datei und Zeile im Bericht.
- Den Skill `standards-review` gegen `START` ausführen; Verstöße werden behoben, Verdachtsfälle stehen im Bericht.
- `git diff $START --stat -- '*.test.*' '*.spec.*'`: jede geänderte Testdatei einzeln gegen die Zusage **Ausgangswert**
  lesen.

Fertig, wenn alle drei Punkte gelaufen sind, ihre Behebungen committet sind und `pnpm run check` mit 0 endet.

## 8. Verbindlichkeit

Jede Zeile mit ihrem Befehl prüfen:

- Hooks aktiv: `git config core.hooksPath` ergibt `.githooks`.
- Remote vorhanden und Pipeline grün: `gh run list --workflow check --limit 1` bzw. `glab ci list --per-page 1`.
- Hauptbranch verlangt die Prüfung: auf GitHub den Status-Check des Jobs, der `pnpm run check` ausführt
  (`gh api repos/{owner}/{repo}/branches/main/protection`), auf GitLab „Pipelines must succeed" und einen geschützten
  Hauptbranch (`glab api projects/:id`, `glab api projects/:id/protected_branches`), dazu ein Pipeline schedule montags
  für die Mutationstests (`glab schedule list`).
- Liegen beide CI-Dateien der Vorlage im Repo, prüfen sie dasselbe: `grep -o 'pnpm run [a-z:]*' <datei> | sort -u`
  ergibt für `.github/workflows/check.yml` und `.gitlab-ci.yml` dieselbe Liste. Die Datei der nicht genutzten Plattform
  bleibt liegen.
- CI-Versionen aktuell: je Action in `check.yml` nennt `gh api repos/<action>/releases/latest --jq .tag_name` dieselbe
  Hauptversion; das Image in `.gitlab-ci.yml` trägt die Version aus `.node-version`. Eine Abweichung steht im Bericht
  als „in der Vorlage beheben" und bleibt im Projekt, wie sie ist.
- `.github/CODEOWNERS` (GitLab: `.gitlab/CODEOWNERS`) nennt einen Besitzer für `.guardrails/`, `.githooks/`, `.github/`
  und die Projektdateien aus Schritt 2; den Besitzer nennt die Anfrage, sonst Rückfrage.
- Keine Schwelle unter der Vorlage, außer mit `geparkt`-Kommentar: Abdeckung 90 in `vitest.config.ts`, `break: 80` in
  `stryker.config.mjs`.
- Jede Ausnahme in den Projektdateien trägt ihren Grund als Kommentar am Eintrag.

Was fehlt, steht im Bericht mit dem Befehl, der es behebt. Branch Protection setzen, CODEOWNERS anlegen und Pushen
ändern, was andere sehen: erst nach Zustimmung in dieser Unterhaltung ausführen.

Fertig, wenn jede Zeile einen Stand für den Bericht hat (Feld **Einrichtung**).

## Bericht

Feste Felder in dieser Reihenfolge; ein Feld ohne Inhalt bekommt „keine":

1. **Lauf:** Art, `START`, letzter Commit, Stand aus `.guardrails-version`.
2. **Ausgangswert und Endwert:** je Befehl Exit-Code und Testzahl, vorher und nachher.
3. **Unbewacht:** Test-Scripts, die nicht liefen, mit Grund.
4. **Framework-Analyse:** je Framework die vier Punkte mit Beleg; oder „nicht gelaufen: keine Version geändert".
5. **Einrichtung:** je Zeile aus Schritt 4 und 8 genau eines von: eingerichtet (mit dem roten Gegenbeispiel), schon
   vorhanden, nicht fällig, offen (mit Grund bzw. behebendem Befehl).
6. **Geparkt:** die Einträge absteigend nach Zahl der Stellen, Summe vor und nach dem Lauf.
7. **Stufen:** je Stufe Regel, Zahl der behobenen Stellen, Commit; zurückgenommene mit Grund.
8. **Nachprüfung:** überlebende Mutanten, Verdachtsfälle des Reviews, geänderte Testdateien.
9. **Ausnahmen:** neue `oxlint-disable` (`git diff $START | grep -c '^+.*oxlint-disable'`) und neue `overrides`, je mit
   Grund.
10. **Offene Rückfragen.**
