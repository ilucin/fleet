# Fleet's plain specs

[PlainLang](https://plainlang.org/docs/) specs of how Fleet works **today**, written from the code,
`docs/` and the tests. They fix the decisions behind each behaviour so that a change, or a port of
a change to another copy of Fleet, can be checked against them: a port must not break a spec.

They describe; they do not drive the code. Nothing is rendered from them, and no test names a
spec id yet.

## Layout

```
plain/
  README.md            this file
  plain.config.json    what the plain tooling skips (the architecture fragment)
  open-questions.md    where code and docs disagree or a decision is unclear
  internal/
    fleet.plain        import module: shared concepts, stack, test rules
    core/<module>.plain     the core: sessions, hosts, spawn, bridges, web server…
    features/<module>.plain the optional features of web/lib/features.mjs
  architecture/        the repo's architecture fragment (its own grammar, not PlainLang)
```

Every module imports `internal/fleet`. A module that needs another module's concepts `requires`
it and uses only what that module lists in `exported_concepts`.

Not specified here: Veranda connections, the Fin/Brain desktop profiles, the iOS app and the embed
view.

## Conventions

- One module per subsystem; its `key:` (frontmatter) is short, unique and never changes.
- Spec ids: `§<key>.<slug>`, written as `> spec: §<key>.<slug>` on the line above the functional
  spec. The slug says what the clause decides, in kebab case. An id never changes once used and is
  never reused.
- Behaviour that only one surface has (CLI, web UI) names the surface: `fleet list --json`,
  `GET /api/fleet`, the session list in the :WebUi:.
- Exact names stay exact: commands, flags, config keys, routes, file paths, status codes and
  messages are quoted in backticks as the code has them.
- Where the code and the docs disagree, or a decision is unclear, the spec states what the code
  does and the question goes to `open-questions.md` with the spec id.

## Build contract

- Spec ids: `§<key>.<slug>` (above); a test title or a commit subject names the id first.
- Test command for one id: none yet (no test names a spec id).
- Unit tests for the code touched: `cargo test`; `cd web && node --test tests/`; `cd web/ui && npm test`.
- Per-id static checks: `cargo clippy --all-targets -- -D warnings`; `cd web/ui && npm run lint`.
- End-of-range checks: the unit tests above and the spec validation below.
- Spec validation: from `plain/`, `plain-parser check <module>.plain --template-dir .` for each
  module under `internal/core/` and `internal/features/` (plain-parser below 0.2).
  `internal/fleet` is an import module, so its "does not have any functionality" message is
  expected.
- Size bound: upstream's complexity limit.
- Not counted in the size: the specs themselves, `docs/`.
- Approved commit: the commit that last changed the module.
- Port docs: none.
- Tests go in: `crates/fleet/tests/` and the `#[cfg(test)]` modules (Rust), `web/tests/` (web
  server), `web/ui/src/**/*.test.*` (web UI).
- API source: `docs/architecture.md` (JSON contracts, web API), `web/README.md`.

## Modules

| Module | Key | What it covers |
| --- | --- | --- |
| `internal/fleet` | – | shared concepts, stack and test rules |
