# Coding Standards

`pnpm run check` enforces what can be measured: format, lint, import boundaries, unique names, dead code, types and
tests with coverage. Its messages say what to do. This document states what no tool checks.

What a message reports must be fixed in the code. These stay unchanged: `.guardrails/`, `.githooks/`, the CI files, the
configurations of the checking tools (rules, thresholds, `include`, `exclude`, `ignore`) and every existing test
(neither delete it nor weaken its expectation, unless the task changes or removes the behavior it checks). The only
changes allowed there are those the task demands literally or this document names: a group for a new folder, an `entry`
in `knip.jsonc`, in `checks.config.mjs` an entry in `tsdocFiles` (Comments, case 3) or `entrypointsWithoutImporter` (a
file that is loaded without `import`). If a message can only be fixed by loosening: stop and report the message to
whoever gave the task.

**Domain logic** in this document means: code that branches on domain data, calculates with it or holds state.

## Comments

What a comment or JSDoc would say becomes a name, a type or a function of its own. This applies to production and test
code. JSDoc type annotations (`@type`, `@param`) in JS files outside `src/` are types and stay.

A comment is allowed only in these three cases:

1. **Justified exception:** Every `oxlint-disable` and every exception in the configuration of a checking tool carries
   its reason in place, for `oxlint-disable` after `--`. The reason names what is different here from the normal case
   (`-- output format of dependency-cruiser`); "necessary" or the rule in other words is not a reason. A new
   `oxlint-disable` is allowed only where this document names it (Tests, **External boundary**); everywhere else the
   code must be changed.
2. **Invisible why:** an external constraint, a bug in a third-party library or a domain requirement that cannot be
   expressed as a name, a type or a test. Test for it: whoever deletes the comment and "simplifies" the line causes a
   bug that no test reports. Exactly one `//` line; if there is a ticket, issue or docs page for it, the line contains
   its ID or URL.
3. **TSDoc on external API:** on exports that code outside this repo imports (published package).

Every other comment must be deleted, including an existing one in any function in which the diff changes a line.

## Deep Modules

Domain logic lives in a module under `src/workflows/<name>/` or `src/providers/<name>/` (`moduleRoots` in
`checks.config.mjs`), nowhere else.

```
<module>/
  index.ts    ← entrypoint; every file in the module root is one (server.ts, client.ts, components)
  _testing.ts ← entrypoint for test tools (fakes, stubs) that tests of other groups need
  lib/        ← implementation; every subfolder is internal
  __tests__/  ← tests and fixtures; private
```

- **Small interface:** New code goes into `lib/`. An entrypoint gets a new export only if a file outside the module
  imports it in the same diff; it exports individually listed names, never everything from `lib/`. If callers need
  separate parts (server and client), each part gets its own entrypoint (`server.ts`, `client.ts`).
- **Thin callers:** Routes, pages and files directly in `src/` read the input, call entrypoints and pass the result on;
  mapping the result to a response, status code or redirect is part of that. If domain logic arises there, it becomes a
  function in `lib/` of a module: the frame is outside the coverage.
- **Groups and directions:** Every code file belongs to exactly one group of the table. A new folder that
  `pnpm run lint:boundaries` reports as `unknown-folder` gets, in the same diff, a group in `groups` in
  `.dependency-cruiser.cjs` and a row in this table.

| Group                                                   | imports                                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Module `src/workflows/<name>/`, `src/providers/<name>/` | its own files freely; entrypoints of other modules, `src/shared/`                                           |
| `src/shared/`                                           | itself                                                                                                      |
| Frame (files in `src/`)                                 | itself, entrypoints of the modules, `src/shared/`, other groups of the project                              |
| `src/api/`: routes and middlewares                      | itself; entrypoints of `providers/paypal`, `payment-links`, `paypal-checkout`, `paypal-reconciliation`      |
| `src/admin/`: admin extension (browser)                 | itself                                                                                                      |
| `src/jobs/`: scheduled jobs                             | itself; entrypoints of `providers/paypal`, `paypal-checkout`, `paypal-reconciliation`                       |
| `src/subscribers/`: event subscribers                   | itself; entrypoints of `providers/paypal`, `payment-links`, `paypal-notifications`, `paypal-reconciliation` |
| `src/workflows/hooks/`: hook handlers                   | itself; entrypoints of `paypal-checkout`                                                                    |
| `storefront/`: published component                      | itself                                                                                                      |
| `integration-tests/` (tests only)                       | itself; entrypoints of `providers/paypal`                                                                   |
| `examples/backend/`                                     | itself                                                                                                      |
| `examples/storefront/`                                  | itself                                                                                                      |
| `.github/`: release script                              | itself                                                                                                      |
| Repo root and `.guardrails/`                            | itself                                                                                                      |

Tests have the directions of their group: their own module freely including `lib/`, others through entrypoints.

## Cleaning up

- **Remove what is orphaned:** For every name the diff deletes or renames: `git grep <name>`. What has no user left
  after that (functions, exports, styles, stories, tests) must be deleted in the same diff, and what is no longer true
  (docs paragraphs) must be corrected in the same diff.
- **Dead code:** What `pnpm run lint:unused` reports must be deleted. Exceptions: A file that is loaded without `import`
  (module augmentation, path string in a config) goes into `entry` in `knip.jsonc`. If the task demands that something
  unused stays, it goes into `ignore` in `knip.jsonc`, with a comment that gives the reason and the event at which the
  entry is removed again.

## Types

- **Derive types:** If a new type contains a field that already exists with the same name and the same meaning in an
  existing or generated type, it must be derived from that type (`Pick`, `Omit`, `<Type>['<field>']`); rebuilt types
  drift when the schema changes.
- **Check at the boundary:** A value from a request (body, parameters, query, header), DB or third-party API is
  `unknown` until a type guard or schema has checked it at runtime; this happens in the function that receives it,
  before the first use, never through `as`. A type guard (`value is <Type>`) checks every field of its type, including
  nested ones.

## Tests

- **External boundary:** A test checks results: return value, stored state, rendered output. Only these may be replaced
  (fake, spy, mock) and checked for calls: outgoing request, mail, clock, prop callback, navigation, number of loads in
  cache tests, number and keys of the locks in lock tests (as a spy on the real module). Everything else runs for real,
  including other modules. If oxlint demands an `oxlint-disable` there, its reason names the boundary from this list.
- **Mutation tests:** If the diff changes a file that `mutate` in `stryker.config.mjs` names, run
  `pnpm run test:mutation:changed` after a green `check` (base `origin/main`, otherwise `MUTATION_BASE=<ref>`); `check`
  does not include it. For each surviving mutant in domain logic: write a test that kills it, or delete the mutated
  code. If the mutated code gives the same result for every input (equivalent mutant), it stays; the final report names
  it.

## Server: access and data

Breaking any of the first four rules is a data leak.

- **Read with the user's permissions:** Every read access that a request from outside triggers passes the calling user
  through to the data access and returns only what this user is allowed to see.
- **Bypass in the name:** A function that reads or writes without the caller's permissions or across a tenant boundary
  names in its function name what it bypasses (`exportArticlesInAnyTenant`); a parameter or comment is not enough.
- **The server-side setting decides:** Whether publishing, deleting or configuring is allowed is decided solely by a
  value the server holds (configuration, stored record, session); no field from body, query or header enters the
  decision. For each write path the check exists in exactly one place.
- **Static output:** Output that is built statically or cached for everyone gets its context (tenant, locale, auth) as
  an argument. Read from headers, cookies or query parameters, it would be built with the context of one caller and
  served to everyone. Exception: values that only go into a log line.
- **Methods named after the domain:** For every data access, including writing and deleting, routes and handlers call a
  method whose name states the domain object and the criterion or action (`findPublishedBy<Criterion>`,
  `deletePatient`). Store, table, ORM and query appear only in these methods; a method with a free filter
  (`find(where)`) does not count. Exception: files that no request executes (scripts, migrations).
- **Own data access layer:** Server-side code calls these methods as functions; an HTTP request to its own API would
  lose request context and transaction. Exception: upload of own files as binary data.
- **Migration in the same diff:** If a schema change makes stored data invalid (rename, type, cardinality, select value,
  structure) and the field exists on the main branch (`git show origin/main:<schema-file>`), the migration must be in
  the same diff.
- **Stored state plus request:** Logic that decides based on another field reads it as
  `request.<field> ?? stored.<field>`; in partial updates it is missing from the body.
- **One mechanism for forced values:** A value that one field forces on other fields is written by exactly one function
  on the server. The frontend displays it; it does not calculate or send it.
- **Validate instead of hiding:** If two fields exclude each other and a request sets both, a validator answers with an
  error; no value is dropped silently. If the request sets one side or the deciding field, the stored value of the
  opposite side is cleared. If the request touches none of these fields, stored old values stay unchanged.

## Frontend (React)

- **Page components:** The component that renders a route contains only providers, redirects and the page frame.
  `useState`, `useReducer`, `useEffect`, event handlers and filter or sort logic live in a component of their own that
  the page renders.
- **Hooks:** Custom hooks live in `use-<name>.ts`; oxlint checks the hook rules only there and in `.tsx`.
- **Font sizes:** Text gets its size through the size tokens or the typography component of the design system, never as
  a numeric value (`px`, `rem`), so that it follows screen width and theme scale. Icon sizes are exempt.

## Medusa

- **Loaded paths:** Medusa loads from `src/` without `import`: `api/**/route.ts`, `api/middlewares.ts`, every file under
  `subscribers/`, `jobs/` and `workflows/`, every folder under `modules/` and `links/`; the admin build loads
  `admin/widgets/*.tsx`, `admin/routes/**/page.tsx` and `admin/i18n/index.ts`. That nothing imports such a file never
  makes it dead; its path is an interface (route path, identifier of a widget without `id`) and stays.
- **Helper files in `subscribers/` and `jobs/`:** Every `.ts` there, at any depth, is loaded as a subscriber or job.
  Shared code lives outside these folders or in a file that starts with `_`.
- **`src/modules/`:** Medusa registers every subfolder as a Medusa module (default export `Module(...)`). Only Medusa
  modules live there, no other Deep Modules.
- **Workflows:** A workflow runs with the container, `<workflow>(container).run({ input })`, inside another workflow
  through `.runAsStep({ input })`. Step and workflow results are serializable: no `Map`, no `Set`, no class instance. A
  hook has exactly one handler; handlers for hooks of foreign workflows live in `src/workflows/hooks/<workflow>.ts`.
- **Internals:** Whoever uses a Medusa detail without a public API (export name, step ID, lock key, error text) must
  secure it in the same diff with a guard test in `src/__tests__/medusa-internals.test.ts` or
  `integration-tests/medusa-internals.test.ts` and enter it in **Remaining Medusa internals** in `docs/reference.md`.
- **Public API:** Shops use the `exports` of `package.json` and the names that `paypal-checkout` and `env-flag` export.
  Removing, renaming or a changed signature is a breaking change (see **Releases**).

## TanStack Router and Start (`examples/storefront`)

- **Route files:** `examples/storefront/routes/` corresponds to `src/routes/` of the app that adopts the example: the
  file path is the URL path, the file exports `Route = createFileRoute('<path>')(...)` with exactly this path, without a
  default export. Every route is listed in `route-types.ts`, which replaces `routeTree.gen.ts` here.
- **Server and client:** Loaders run on server and client. What needs a secret or is allowed only on the server goes
  into `createServerFn` from `@tanstack/react-start`; routing APIs come from `@tanstack/react-router`.
- **Loaders:** `loader` and `beforeLoad` are not components and call no React hooks.
- **Types:** What the router infers (params, search, loader data) is neither annotated nor cast through `as`.

## Releases (semantic-release)

- **The commit type determines the version:** Commit messages follow Conventional Commits; `fix:`/`perf:` gives a patch,
  `feat:` a minor, `feat!:` or a footer `BREAKING CHANGE:` a major, all other types no release.
- **Version:** `version` in `package.json` stays `0.0.0-development`; the release pipeline sets it from the tags.
