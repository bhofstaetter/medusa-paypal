---
name: standards-review
description:
  Review eines Diffs gegen CODING_STANDARDS.md und die Smells, die kein Werkzeug dieses Repos meldet. Nutzen, wenn ein
  Branch, ein Pull Request oder die Änderungen seit einem Stand geprüft werden sollen.
---

Du koordinierst die Schritte 1 bis 6; den Diff lesen Subagenten.

## Ablauf

### 1. Fixpunkt

Der Fixpunkt ist der Stand, den die Anfrage nennt (Commit, Branch, Tag), bei einem Pull Request `origin/<Zielbranch>`,
ohne Angabe `origin/main`; der geprüfte Branch selbst ist nie der Fixpunkt. Geprüft wird der ausgecheckte Stand samt
nicht Committetem.

- `<basis>`: Ausgabe von `git merge-base <fixpunkt> HEAD`
- Diff: `git diff <basis>`
- Neue Dateien: `git ls-files --others --exclude-standard`; sie gehören ganz zum Diff
- Commit-Liste: `git log <basis>..HEAD --oneline`

Fertig, wenn `git rev-parse <fixpunkt>` auflöst und `git diff --name-only <basis>` zusammen mit den neuen Dateien
mindestens eine Datei nennt. Trifft eines nicht zu, endet das Review mit genau dieser Meldung.

### 2. Werkzeuge

```
pnpm run check
MUTATION_BASE=<fixpunkt> pnpm run test:mutation:changed
```

- **Fehlendes Script:** Die Vorlage führt in `check` die Scripts `format:check`, `lint`, `lint:boundaries`,
  `lint:interface`, `lint:names`, `lint:comments`, `lint:tokens`, `lint:unused`, `typecheck`, `test` und daneben
  `test:mutation:changed`. Jedes, das in `scripts` der `package.json` fehlt, steht im Bericht unter **Werkzeuge** als
  „fehlt, ungeprüft"; fehlt `test:mutation:changed`, entfällt der zweite Befehl.
- **Roter Befehl:** Endet ein vorhandener Befehl mit einem anderen Code als 0, ist seine Ausgabe der Bericht und das
  Review endet hier.

Fertig, wenn jeder vorhandene Befehl mit 0 geendet hat und die fehlenden Scripts notiert sind.

### 3. Pakete

Dateien und Zeilen: `git diff --numstat <basis>`, dazu jede neue Datei mit ihrer Zeilenzahl (`wc -l`). Geänderte Zeilen
einer Datei sind hinzugefügte plus gelöschte.

**Nicht gelesen** werden Lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`) und Dateien, auf die
ein Muster aus `ignorePatterns` in `.oxfmtrc.json` im Stand der Basis passt (`git show <basis>:.oxfmtrc.json`). Sie
zählen in den Grenzen unten nicht mit.

- **Klein** (höchstens 15 Dateien und höchstens 400 geänderte Zeilen): ein Paket.
- **Groß** (alles andere): Jede Datei kommt in das Paket der ersten Zeile, die auf ihren Pfad passt.
  1. Konfiguration, ein Paket: `.guardrails/`, `.githooks/`, `.github/`, `.gitlab-ci.yml`, Dateien im Repo-Root.
  2. Modul, je Modul ein Paket: Ordner, auf den `moduleRoots` in `checks.config.mjs` passt.
  3. Gruppe, je Gruppe ein Paket: jeder Eintrag in `groups` von `.dependency-cruiser.cjs`, `src/shared/`, die Dateien
     direkt in `src/`.
  4. Rest, auch wenn `.dependency-cruiser.cjs` fehlt: je Ordner der obersten zwei Ebenen ein Paket (`docs/api/x.md` →
     `docs/api`).

  Ein `__tests__/` gehört zum Paket seines Elternordners; wird dieser geteilt, zählt es nicht als Unterordner und kommt
  in dessen Paket mit den meisten geänderten Zeilen. Ein Paket über 600 geänderte Zeilen wird geteilt: je direktem
  Unterordner ein Paket, die Dateien direkt im Ordner zusammen eines; ohne Unterordner die Dateien in Pfadreihenfolge zu
  Paketen von höchstens 600 Zeilen. Das wiederholt sich, bis jedes Paket höchstens 600 Zeilen hat oder aus einer Datei
  besteht. Jedes Paket bleibt eigenständig, auch mit einer einzigen Datei.

- **Markdown** wird nur gegen **Verwaistes entfernen** gelesen (Doku, die nach der Änderung nicht mehr stimmt);
  Codebeispiele in der Doku sind von den Regeln für Code ausgenommen.

Fertig, wenn jede Datei des Diffs in genau einem Paket oder unter „nicht gelesen" steht: Dateien aller Pakete plus nicht
gelesene = Zeilen aus `git diff --name-only <basis>` plus neue Dateien.

### 4. Lesen in drei Wellen

Jeder Leser ist ein frischer Subagent ohne den Verlauf dieser Sitzung. Kann die Sitzung keine Subagenten starten, führst
du die Aufträge selbst nacheinander aus, und der Bericht nennt unter **Werkzeuge** „ohne Subagenten gelesen". Er
bekommt:

- den Auftrag seiner Welle wörtlich,
- `<basis>` und seine Dateiliste; neue Dateien sind als „neu, ganz lesen" markiert,
- die Commit-Liste,
- den Wortlaut der Anfrage oder des Tickets.

Leser laufen in Stapeln von höchstens sechs gleichzeitig; der nächste Stapel startet, wenn jeder Leser des vorigen
gemeldet hat. Eine Welle startet, wenn die vorige ganz gemeldet hat.

**Welle 1, je Paket ein Leser:**

> Lies `CODING_STANDARDS.md` und die Abschnitte **Lücken der Werkzeuge** und **Smells** in
> `.claude/skills/standards-review/SKILL.md`. Dein Diff: `git diff <basis> -- <deine Dateien>`. Prüfe jeden Hunk gegen
> jede Regel und jeden Eintrag; lies über den Hunk hinaus (ganze Datei, Importeure, Suche im Repo), wo ein Eintrag es
> nennt. Du liest und suchst nur (Dateien, `git diff`, `git log`, `git grep`): Der Arbeitsstand bleibt unverändert, kein
> `pnpm`-Script läuft.
>
> Je Fund eine Zeile:
> `<Datei>:<Zeile> | <Name der Regel, der Lücke oder des Smells> | Verstoß oder Verdacht | „<wörtliches Zitat>" | <Behebung>`.
> Betrifft ein Fund mehrere Dateien, stehen alle Stellen im ersten Feld. Verstoß ist der Bruch einer Regel aus
> `CODING_STANDARDS.md` oder eines Eintrags unter **Lücken der Werkzeuge**; Verdacht ist jeder Smell. Was ein Script aus
> `pnpm run check` prüft, ist kein Fund.
>
> Danach zwei Zeilen: `Gelesen: <jede gelesene Datei deiner Liste>` und
> `Ohne Fund: <jede ##-Überschrift aus CODING_STANDARDS.md, dazu „Lücken der Werkzeuge" und „Smells", soweit ohne Fund>`.
> Keine Erklärung über diese Zeilen hinaus.

**Welle 2, ein Leser für das Ganze.** Er bekommt denselben Auftrag mit drei Änderungen:

- Statt eines Pakets: die Paketliste, die Ausgabe von `git diff --stat <basis>` und die neu exportierten Namen
  (`git diff <basis> | grep '^+export'`, dazu `grep -n '^export'` über die neuen Dateien). Die Funde aus Welle 1 bekommt
  er nicht.
- Er prüft nur, was kein Paket allein zeigt: **Kopierter Code im Repo**, **Duplicated Code** über Pakete hinweg,
  **Shotgun Surgery**, **Divergent Change**, **Exportierter Typ ohne Importeur**, **Gelockerte Konfiguration** und
  geänderte öffentliche Schnittstellen (`exports` der `package.json`, Routenpfade; Name im Fund „Öffentliche
  Schnittstelle", immer Verdacht).
- Seine Schlusszeilen nennen die geprüften Einträge statt der Dateien.

**Welle 3, Gegenprüfung.** Zuerst führst du Funde zusammen: Gleicher Name und gleiche Stelle, oder gleicher Name und
gleiches Zitat an mehreren Stellen, ergeben einen Fund mit allen Stellen. Dann geht jeder Verstoß an einen Gegenprüfer,
15 Verstöße je Gegenprüfer (der letzte bekommt den Rest), über Paketgrenzen hinweg. Verdachtsfälle gehen ungeprüft in
den Bericht.

> Lies `CODING_STANDARDS.md` und den Abschnitt **Lücken der Werkzeuge** in `.claude/skills/standards-review/SKILL.md`.
> Du liest und suchst nur. Prüfe je Fund in dieser Reihenfolge; die erste zutreffende Zeile ist das Urteil:
>
> 1. Das Zitat steht nicht an der genannten Stelle → `verworfen: Zitat fehlt`.
> 2. Ein Werkzeug aus `pnpm run check` meldet die Stelle als Fehler (eine Warnung zählt nicht) →
>    `verworfen: Werkzeug meldet es`.
> 3. Die Beobachtung stimmt, die genannte Regel ist an dieser Stelle aber nicht gebrochen →
>    `Verdacht: <warum die Regel nicht greift>`.
> 4. Sonst → `bestätigt: <der Satz der Regel, den die Stelle bricht>`.
>
> Antwort: je Fund eine Zeile `<Nr> | <Urteil>`.

Fertig, wenn jeder Leser aus Welle 1 beide Schlusszeilen geliefert hat, die Zeilen `Gelesen:` zusammen die Dateien aller
Pakete ergeben und jeder Verstoß ein Urteil hat. Ein Paket, dessen Leser eine Datei ausließ, liest vor Welle 2 ein neuer
Leser ganz; seine Funde ersetzen die des ersten.

### 5. Bericht

Vier Überschriften in dieser Reihenfolge, Funde im Zeilenformat aus Welle 1:

1. **Werkzeuge:** je Befehl aus Schritt 2 „grün" oder „fehlt, ungeprüft".
2. **Verstöße:** jeder bestätigte Fund, sortiert nach Schwere:
   1. Datenleck: die ersten vier Regeln unter **Server: Zugriff und Daten** in `CODING_STANDARDS.md`
   2. **Gelockerte Konfiguration**
   3. alle übrigen, in der Reihenfolge der Paketliste
3. **Verdacht:** Smells, Funde aus Welle 2 als „Öffentliche Schnittstelle" und herabgestufte Verstöße. Ausgeschrieben
   stehen die zehn, die die meisten Dateien betreffen (bei Gleichstand nach Pfad); der Rest als Zahl je Name.
4. **Umfang:** je Paket Zahl der Dateien und geänderten Zeilen, die nicht gelesenen Dateien, verworfene Funde als Zahl
   je Grund.

Schlusszeile: `<Zahl> Verstöße, <Zahl> Verdachtsfälle; schwerster: <erste Fundzeile unter Verstöße>`.

### 6. Beheben

Nur, wenn die Anfrage es verlangt; behoben werden die bestätigten Verstöße, ein Verdachtsfall nur, wenn die Anfrage ihn
nennt. Merke `<vorher>` = `git rev-parse HEAD`. Je Paket ein Commit; ein Verstoß über mehrere Pakete bekommt einen
eigenen Commit je Regel. Nach jedem Commit laufen die Befehle aus Schritt 2. Endet einer ungleich 0, wird im selben
Paket nachgebessert und der Commit ergänzt (`git commit --amend`), bis beide mit 0 enden; erst dann beginnt der nächste
Commit.

Fertig, wenn die Wellen 1 und 3 über `git diff <vorher> HEAD` keinen bestätigten Verstoß mehr liefern; ein neuer wird
auf demselben Weg behoben.

## Lücken der Werkzeuge

Was die Standards verlangen oder voraussetzen, die Werkzeuge aber durchlassen. Fett gesetzte Regelnamen stehen in
`CODING_STANDARDS.md`.

- **Gelockerte Konfiguration:** Der Diff ändert `.guardrails/`, `.oxlintrc.json`, `tsconfig.json`,
  `.dependency-cruiser.cjs`, `knip.jsonc`, `checks.config.mjs`, `vitest.config.ts`, `stryker.config.mjs`, `.githooks/`,
  `.github/` oder `.gitlab-ci.yml`. Jeder solche Hunk ist ein Verstoß, außer die Anfrage verlangt ihn im Wortlaut.
  Erlaubt ist außerdem, was die Einleitung von `CODING_STANDARDS.md` nennt.
- **Scheingrund:** Der Grund hinter einem `oxlint-disable` wiederholt die Regel oder sagt „nötig" (Regel **Kommentare**,
  Fall 1).
- **Beschreibender Kommentar:** Ein `//` sagt, was die nächste Zeile tut. Das Werkzeug prüft nur JSDoc; für `//` gelten
  die drei Fälle unter **Kommentare**.
- **Exportierter Typ ohne Importeur:** Ein Typ ist exportiert, weil er in der Signatur eines Exports steht, und
  `git grep` findet seinen Namen in keinem `import` einer anderen Datei; knip zählt ihn als benutzt. Behebung: `export`
  entfernen.
- **Fachlogik im Rahmen:** Eine Datei direkt in `src/` enthält Fachlogik (Regel **Dünne Aufrufer**).
- **Roher Datenzugriff:** Ein Handler oder eine Route liest, schreibt oder löscht direkt über Store, Tabelle oder ORM
  (Regel **Fachlich benannte Methoden**).
- **Lückenhafter Guard:** Ein `value is <Typ>` prüft weniger Felder, als der Typ hat (Regel **Prüfen an der Grenze**);
  `JSON.parse`, `decodeURIComponent` oder `new URL` laufen an der Grenze ohne Fehlerbehandlung.
- **Nachgebauter Typ:** Ein neuer Typ nennt Felder, die ein vorhandener Typ schon hat (Regel **Typen ableiten**).
- **Kopierter Code im Repo:** Der Diff fügt Logik hinzu, die es außerhalb des Diffs schon gibt. Suche mit `git grep`
  nach jedem neuen Funktionsnamen und jedem neuen String-Literal des Diffs.
- **Dialog ohne Modalität:** `<dialog open>` ohne `showModal()`: kein Fokusfang, kein Schließen mit Escape.

In Probeläufen ohne Review brachen Agenten am häufigsten: **Kommentare**, **Umgehung im Namen**, **Fachlich benannte
Methoden**, **Typen ableiten**, **Prüfen an der Grenze**, **Seiten-Komponenten**.

## Smells

Fowler, _Refactoring_, Kap. 3. Immer ein Verdacht; wo die Standards etwas ausdrücklich verlangen, gewinnen sie.

- **Mysterious Name:** Der Name sagt nicht, was die Sache tut oder hält. → umbenennen; findet sich kein ehrlicher Name,
  ist der Entwurf unklar.
- **Duplicated Code:** Dieselbe Logik in mehreren Hunks. → gemeinsame Form herausziehen.
- **Feature Envy:** Eine Funktion greift mehr in fremde Daten als in eigene. → zu den Daten verschieben.
- **Data Clumps:** Dieselben Felder oder Parameter reisen zusammen. → ein Typ.
- **Primitive Obsession:** Ein String oder eine Zahl steht für ein Fachkonzept. → eigener kleiner Typ.
- **Repeated Switches:** Dasselbe `switch` oder dieselbe `if`-Kette über denselben Typ an mehreren Stellen. → eine
  Tabelle, die beide nutzen.
- **Shotgun Surgery:** Eine fachliche Änderung verteilt sich auf viele Dateien. → zusammenlegen, was sich zusammen
  ändert.
- **Divergent Change:** Eine Datei ändert sich aus mehreren, unabhängigen Gründen. → teilen.
- **Speculative Generality:** Abstraktion, Parameter oder Option, die die Anfrage nicht braucht. → streichen.
- **Message Chains:** Ketten ab drei Aufrufen (`a.b().c().d()`). → hinter einer Methode des ersten Objekts verbergen.
- **Middle Man:** Eine Funktion, die nur weiterreicht. → das Ziel direkt rufen.
- **Refused Bequest:** Eine Unterklasse überschreibt oder ignoriert das meiste Geerbte. → Komposition.
