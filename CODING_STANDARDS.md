# Coding Standards

`pnpm run check` erzwingt, was sich messen lässt: Format, Lint, Importgrenzen, eindeutige Namen, toten Code, Typen und
Tests mit Abdeckung. Seine Meldungen sagen, was zu tun ist. Hier steht, was kein Werkzeug prüft.

Eine Meldung wird im Code behoben. Unverändert bleiben `.guardrails/`, `.githooks/`, die CI-Dateien, die Konfigurationen
der Prüfwerkzeuge (Regeln, Schwellen, `include`, `exclude`, `ignore`) und jeder bestehende Test (weder löschen noch
Erwartung abschwächen, außer die Anfrage ändert oder entfernt das Verhalten, das er prüft). Erlaubt ist dort nur, was
die Anfrage wörtlich verlangt oder dieses Dokument nennt: eine Gruppe für einen neuen Ordner, ein `entry` in
`knip.jsonc`, in `checks.config.mjs` ein Eintrag in `tsdocFiles` (Kommentare, Fall 3) oder `entrypointsWithoutImporter`
(Datei, die ohne `import` geladen wird). Lässt sich eine Meldung nur durch Lockern beheben: stoppen und die Meldung dem
Auftraggeber nennen.

**Fachlogik** heißt in diesem Dokument: Code, der über Fachdaten verzweigt, rechnet oder Zustand hält.

## Kommentare

Was im Kommentar oder JSDoc stünde, wird ein Name, ein Typ oder eine eigene Funktion. Gilt für Produktiv- und Testcode.
JSDoc-Typangaben (`@type`, `@param`) in JS-Dateien außerhalb von `src/` sind Typen und bleiben.

Ein Kommentar steht nur in diesen drei Fällen:

1. **Begründete Ausnahme:** Jedes `oxlint-disable` und jede Ausnahme in der Konfiguration eines Prüfwerkzeugs trägt
   ihren Grund an der Stelle, bei `oxlint-disable` nach `--`. Der Grund nennt, was an dieser Stelle anders ist als im
   Regelfall (`-- Ausgabeformat von dependency-cruiser`); „nötig" oder die umformulierte Regel ist kein Grund. Ein neues
   `oxlint-disable` steht nur dort, wo dieses Dokument es nennt (Tests, **Externe Grenze**); überall sonst wird der Code
   geändert.
2. **Unsichtbares Warum:** eine externe Einschränkung, ein Bug in einer Fremdbibliothek oder eine fachliche Vorgabe, die
   sich weder als Name noch als Typ noch als Test ausdrücken lässt. Probe: Wer den Kommentar löscht und die Zeile
   „vereinfacht", erzeugt einen Fehler, den kein Test meldet. Genau eine `//`-Zeile; gibt es Ticket, Issue oder
   Doku-Seite dazu, steht deren Kennung oder URL darin.
3. **TSDoc an externer API:** an Exporten, die Code außerhalb dieses Repos importiert (veröffentlichtes Paket).

Jeder andere Kommentar wird gelöscht, auch ein bestehender in jeder Funktion, in der der Diff eine Zeile ändert.

## Deep Modules

Fachlogik liegt in einem Modul unter `src/workflows/<name>/` oder `src/providers/<name>/` (`moduleRoots` in
`checks.config.mjs`), nirgends sonst.

```
<modul>/
  index.ts    ← Einstiegspunkt; jede Datei im Modul-Root ist einer (server.ts, client.ts, Komponenten)
  _testing.ts ← Einstiegspunkt für Testwerkzeuge (Fakes, Stubs), die Tests anderer Gruppen brauchen
  lib/        ← Implementierung; jeder Unterordner ist intern
  __tests__/  ← Tests und Fixtures; privat
```

- **Kleines Interface:** Neuer Code kommt nach `lib/`. Ein Einstiegspunkt bekommt einen neuen Export nur, wenn im selben
  Diff eine Datei außerhalb des Moduls ihn importiert; er exportiert einzeln benannte Namen, nie alles aus `lib/`.
  Brauchen Aufrufer getrennte Teile (Server und Client), bekommt jeder Teil einen eigenen Einstiegspunkt (`server.ts`,
  `client.ts`).
- **Dünne Aufrufer:** Routen, Seiten und Dateien direkt in `src/` lesen die Eingabe, rufen Einstiegspunkte auf und geben
  das Ergebnis weiter; die Abbildung des Ergebnisses auf Antwort, Statuscode oder Redirect gehört dazu. Entsteht dort
  Fachlogik, wird sie eine Funktion in `lib/` eines Moduls: Der Rahmen liegt außerhalb von Abdeckung und Mutationstests.
- **Gruppen und Richtungen:** Jede Code-Datei gehört zu genau einer Gruppe der Tabelle. Ein neuer Ordner, den
  `pnpm run lint:boundaries` als `unknown-folder` meldet, bekommt im selben Diff eine Gruppe in `groups` in
  `.dependency-cruiser.cjs` und eine Zeile in dieser Tabelle.

| Gruppe                                                 | importiert                                                                                                            |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Modul `src/workflows/<name>/`, `src/providers/<name>/` | eigene Dateien frei; Einstiegspunkte anderer Module, `src/shared/`                                                    |
| `src/shared/`                                          | sich selbst                                                                                                           |
| Rahmen (Dateien in `src/`)                             | sich selbst, Einstiegspunkte der Module, `src/shared/`, weitere Gruppen des Projekts                                  |
| `src/api/`: Routen und Middlewares                     | sich selbst; Einstiegspunkte von `providers/paypal`, `payment-links`, `paypal-checkout`, `paypal-reconciliation`      |
| `src/admin/`: Admin-Erweiterung (Browser)              | sich selbst                                                                                                           |
| `src/jobs/`: geplante Jobs                             | sich selbst; Einstiegspunkte von `providers/paypal`, `paypal-checkout`, `paypal-reconciliation`                       |
| `src/subscribers/`: Event-Subscriber                   | sich selbst; Einstiegspunkte von `providers/paypal`, `payment-links`, `paypal-notifications`, `paypal-reconciliation` |
| `src/workflows/hooks/`: Hook-Handler                   | sich selbst; Einstiegspunkte von `paypal-checkout`                                                                    |
| `storefront/`: veröffentlichte Komponente              | sich selbst                                                                                                           |
| `integration-tests/` (nur Tests)                       | sich selbst; Einstiegspunkte von `providers/paypal`                                                                   |
| `examples/backend/`                                    | sich selbst                                                                                                           |
| `examples/storefront/`                                 | sich selbst                                                                                                           |
| `.github/`: Release-Skript                             | sich selbst                                                                                                           |
| Repo-Root und `.guardrails/`                           | sich selbst                                                                                                           |

Tests haben die Richtungen ihrer Gruppe: das eigene Modul frei samt `lib/`, fremde über Einstiegspunkte.

## Aufräumen

- **Verwaistes entfernen:** Für jeden Namen, den der Diff löscht oder umbenennt: `git grep <name>`. Was danach keinen
  Nutzer mehr hat (Funktionen, Exporte, Styles, Stories, Tests) oder nicht mehr stimmt (Doku-Absätze), wird im selben
  Diff gelöscht bzw. berichtigt.
- **Toter Code:** Was `pnpm run lint:unused` meldet, wird gelöscht. Ausnahmen: Eine Datei, die ohne `import` geladen
  wird (Modul-Augmentation, Pfad-String in einer Config), kommt in `entry` in `knip.jsonc`. Verlangt die Anfrage, dass
  etwas Ungenutztes bleibt, kommt es in `ignore` in `knip.jsonc`, mit einem Kommentar aus Grund und Ereignis, bei dem
  der Eintrag wieder entfällt.

## Typen

- **Typen ableiten:** Enthält ein neuer Typ ein Feld, das mit gleichem Namen und gleicher Bedeutung schon in einem
  vorhandenen oder generierten Typ steht, wird er daraus abgeleitet (`Pick`, `Omit`, `<Typ>['<feld>']`); nachgebaute
  Typen driften bei Schemaänderungen.
- **Prüfen an der Grenze:** Ein Wert aus Request (Body, Parameter, Query, Header), DB oder fremder API ist `unknown`,
  bis ein Type Guard oder Schema ihn zur Laufzeit geprüft hat; das geschieht in der Funktion, die ihn empfängt, vor der
  ersten Verwendung, nie per `as`. Ein Type Guard (`value is <Typ>`) prüft jedes Feld seines Typs, auch verschachtelte.

## Tests

- **Externe Grenze:** Ein Test prüft Ergebnisse: Rückgabewert, gespeicherten Stand, gerenderte Ausgabe. Ersetzt (Fake,
  Spy, Mock) und auf Aufrufe geprüft wird ausschließlich: ausgehender Request, Mail, Uhr, Prop-Callback, Navigation,
  Zahl der Ladevorgänge bei Cache-Tests, Zahl und Schlüssel der Sperren bei Lock-Tests (als Spy auf das echte Modul).
  Alles andere läuft echt, auch andere Module. Verlangt oxlint dort ein `oxlint-disable`, nennt dessen Grund die Grenze
  aus dieser Liste.
- **Mutationstests:** Ändert der Diff eine Datei, die `mutate` in `stryker.config.mjs` nennt, nach grünem `check`
  `pnpm run test:mutation:changed` ausführen (Basis `origin/main`, sonst `MUTATION_BASE=<ref>`); `check` enthält ihn
  nicht. Je überlebendem Mutanten in Fachlogik: einen Test schreiben, der ihn tötet, oder den mutierten Code löschen.
  Liefert der mutierte Code für jede Eingabe dasselbe Ergebnis (äquivalenter Mutant), bleibt er; der Abschlussbericht
  nennt ihn.

## Server: Zugriff und Daten

Ein Bruch der ersten vier Regeln ist ein Datenleck.

- **Lesen mit Nutzerrechten:** Jeder Lesezugriff, den ein Request von außen auslöst, reicht den aufrufenden Nutzer an
  den Datenzugriff durch und liefert nur, was dieser Nutzer sehen darf.
- **Umgehung im Namen:** Eine Funktion, die ohne die Rechte des Aufrufers oder über eine Mandantengrenze hinweg liest
  oder schreibt, nennt im Funktionsnamen, was sie umgeht (`exportArticlesInAnyTenant`); ein Parameter oder Kommentar
  genügt nicht.
- **Serverseitige Einstellung entscheidet:** Ob veröffentlicht, gelöscht oder konfiguriert werden darf, entscheidet
  allein ein Wert, den der Server hält (Konfiguration, gespeicherter Datensatz, Session); kein Feld aus Body, Query oder
  Header fließt in die Entscheidung. Je Schreibweg steht die Prüfung an genau einer Stelle.
- **Statische Ausgabe:** Statisch gebaute oder für alle gecachte Ausgabe bekommt ihren Kontext (Mandant, Locale, Auth)
  als Argument. Aus Headern, Cookies oder Query-Parametern gelesen, würde sie mit dem Kontext eines Aufrufers gebaut und
  an alle ausgeliefert. Ausnahme: Werte, die nur in eine Log-Zeile gehen.
- **Fachlich benannte Methoden:** Routen und Handler rufen für jeden Datenzugriff, auch Schreiben und Löschen, eine
  Methode, deren Name Fachobjekt und Kriterium bzw. Aktion nennt (`findPublishedBy<Kriterium>`, `deletePatient`). Store,
  Tabelle, ORM und Query stehen nur in diesen Methoden; eine Methode mit freiem Filter (`find(where)`) zählt nicht.
  Ausnahme: Dateien, die kein Request ausführt (Skripte, Migrationen).
- **Eigene Datenzugriffsschicht:** Serverseitiger Code ruft diese Methoden als Funktion; ein HTTP-Request an die eigene
  API verlöre Request-Kontext und Transaktion. Ausnahme: Upload eigener Dateien als Binärdaten.
- **Migration im selben Diff:** Macht eine Schemaänderung gespeicherte Daten ungültig (Umbenennen, Typ, Kardinalität,
  Auswahlwert, Struktur) und existiert das Feld auf dem Hauptbranch (`git show origin/main:<schema-datei>`), liegt die
  Migration im selben Diff.
- **Gespeicherter Stand plus Request:** Logik, die anhand eines anderen Feldes entscheidet, liest es als
  `request.<feld> ?? gespeichert.<feld>`; bei Teil-Updates fehlt es im Body.
- **Ein Mechanismus für erzwungene Werte:** Einen Wert, den ein Feld anderen Feldern aufzwingt, schreibt genau eine
  Funktion auf dem Server. Das Frontend zeigt ihn an; es berechnet und sendet ihn nicht.
- **Validieren statt ausblenden:** Schließen sich zwei Felder aus und setzt ein Request beide, antwortet ein Validator
  mit einem Fehler; kein Wert wird still verworfen. Setzt der Request eine Seite oder das entscheidende Feld, wird der
  gespeicherte Wert der Gegenseite geleert. Berührt der Request keines dieser Felder, bleiben gespeicherte Altwerte
  unverändert.

## Frontend (React)

- **Seiten-Komponenten:** Die Komponente, die eine Route rendert, enthält nur Provider, Redirects und Seitenrahmen.
  `useState`, `useReducer`, `useEffect`, Event-Handler und Filter- oder Sortierlogik liegen in einer eigenen Komponente,
  die die Seite rendert.
- **Hooks:** Eigene Hooks liegen in `use-<name>.ts`; oxlint prüft die Hook-Regeln nur dort und in `.tsx`.
- **Schriftgrößen:** Text bekommt seine Größe über die Größen-Tokens bzw. die Typografie-Komponente des Design-Systems,
  nie als Zahlenwert (`px`, `rem`), damit er Bildschirmbreite und Theme-Skala folgt. Icon-Größen sind ausgenommen.

## Medusa

- **Geladene Pfade:** Medusa lädt aus `src/` ohne `import`: `api/**/route.ts`, `api/middlewares.ts`, jede Datei unter
  `subscribers/`, `jobs/` und `workflows/`, jeden Ordner unter `modules/` und `links/`; der Admin-Build lädt
  `admin/widgets/*.tsx`, `admin/routes/**/page.tsx` und `admin/i18n/index.ts`. Eine solche Datei ist nie tot, weil sie
  keiner importiert; ihr Pfad ist Schnittstelle (Routenpfad, Kennung eines Widgets ohne `id`) und bleibt.
- **Hilfsdateien in `subscribers/` und `jobs/`:** Jede `.ts` dort, in jeder Tiefe, wird als Subscriber bzw. Job geladen.
  Gemeinsamer Code liegt außerhalb dieser Ordner oder in einer Datei mit `_` am Anfang.
- **`src/modules/`:** Medusa registriert jeden Unterordner als Medusa-Modul (Default-Export `Module(...)`). Dort liegen
  nur Medusa-Module, keine anderen Deep Modules.
- **Workflows:** Ein Workflow läuft mit dem Container, `<workflow>(container).run({ input })`, in einem anderen Workflow
  über `.runAsStep({ input })`. Step- und Workflow-Ergebnisse sind serialisierbar: keine `Map`, kein `Set`, keine
  Klasseninstanz. Ein Hook hat genau einen Handler; Handler für Hooks fremder Workflows liegen in
  `src/workflows/hooks/<workflow>.ts`.
- **Interna:** Wer ein Medusa-Detail ohne öffentliche API nutzt (Exportname, Step-ID, Lock-Schlüssel, Fehlertext),
  sichert es im selben Diff mit einem Guard-Test in `src/__tests__/medusa-internals.test.ts` bzw.
  `integration-tests/medusa-internals.test.ts` und trägt es in **Remaining Medusa internals** in `docs/reference.md`
  ein.
- **Öffentliche API:** `exports` der `package.json` und die Namen, die `paypal-checkout` und `env-flag` exportieren,
  nutzen Shops. Entfernen, Umbenennen oder eine geänderte Signatur ist ein Breaking Change (siehe **Releases**).

## TanStack Router und Start (`examples/storefront`)

- **Routendateien:** `examples/storefront/routes/` entspricht `src/routes/` der App, die das Beispiel übernimmt: Der
  Dateipfad ist der URL-Pfad, die Datei exportiert `Route = createFileRoute('<pfad>')(...)` mit genau diesem Pfad, ohne
  Default-Export. Jede Route steht in `route-types.ts`, das hier `routeTree.gen.ts` ersetzt.
- **Server und Client:** Loader laufen auf Server und Client. Was ein Geheimnis braucht oder nur der Server darf, steht
  in `createServerFn` aus `@tanstack/react-start`; Routing-APIs kommen aus `@tanstack/react-router`.
- **Loader:** `loader` und `beforeLoad` sind keine Komponenten und rufen keine React-Hooks.
- **Typen:** Was der Router ableitet (Params, Search, Loader-Daten), wird weder annotiert noch per `as` umgewandelt.

## Releases (semantic-release)

- **Commit-Typ bestimmt die Version:** Commit-Nachrichten folgen Conventional Commits; `fix:`/`perf:` ergibt Patch,
  `feat:` Minor, `feat!:` oder ein Footer `BREAKING CHANGE:` Major, alle anderen Typen kein Release.
- **Version:** `version` in der `package.json` bleibt `0.0.0-development`; die Release-Pipeline setzt sie aus den Tags.
