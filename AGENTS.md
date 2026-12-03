# AGENTS.md — GitDesktop

GitDesktop is an AI-native, keyboard-first Git desktop client (Tauri 2 +
React 19) with an Astro marketing site in `site/`. Codex and other agents that
follow the AGENTS.md convention auto-load this file whatever their role (Claude
sessions load `CLAUDE.md` instead), so it carries repo context and hard
boundaries only.

## Binding context — read before substantive work

`CLAUDE.md` is the binding agent brief. Consult the local playbook at
`.claude/skills/gd-conventions/SKILL.md` when installed. `CONTRIBUTING.md`
holds the human conventions, `PRODUCT.md` the product intent.

## Hard boundaries

- **Never edit `src/components/ui/`** — vendored shadcn/Base UI primitives; fix
  at the feature or call site (that folder's `README.md` inventories the
  sanctioned local deltas).
- **Rust stays `cargo fmt`-clean.** Run
  `cargo fmt --manifest-path src-tauri/Cargo.toml` in your own task
  worktree, never in the shared main checkout, where other sessions'
  uncommitted work sits; there, run it with `--check` and format only the
  files you edited with
  `rustfmt --edition 2021 --config skip_children=true <file>`. CI checks
  the whole crate; `cargo fmt` leaves the vendored
  `src-tauri/vendor/portable-pty` package alone.
- **`gd/session/*` branches are filtered from every branch surface** and never
  deleted — the user dogfoods agent sessions on them; deleting one breaks
  Resume.
- **`pnpm lint` is a rewrite, not a check.** It is `biome check --write` over
  `src/` AND `site/`; the check form is `pnpm exec biome check ./src/`. In a
  task worktree even that tree-wide check false-fails on CRLF, so the
  trustworthy gate is the per-file LF-copy `biome ci` form (gd-conventions),
  whose `__cigate__<name>` sibling lives beside the original for the length of
  the check and is deleted after, or whatever the spec's Verification field
  names. A run that must not create files (a reviewer's) runs the check form
  scoped to the package's own files instead, reports tree-wide formatting as
  unverified, and never runs any `--write` form.
- **Keep local skill mirrors in sync.** When a skill has copies in both
  `.agents/skills/` and `.claude/skills/`, update both. Run
  `node scripts/check-skill-mirrors.mjs` to check locally.

## Verification commands

- `pnpm build` — typecheck plus frontend bundle. Plain `tsc --noEmit` is a no-op
  in this repo; only `tsc -b` (or `pnpm build`) typechecks.
- `pnpm run checks` — the repo guard scripts CI runs.
- While iterating, SCOPED tests only: Rust
  `cargo test --manifest-path src-tauri/Cargo.toml <module path>::` for each
  edited module plus the modules that call each changed item (from
  `git grep -n "<item>" -- src-tauri/src`; a source-scan test that only names
  the item counts); frontend
  `pnpm exec vitest related --run <changed src files> <edited test files>`.
- Before reporting done, the FULL suites ONCE through the lock wrapper:
  `pnpm test:rust:full` (Rust changed), `pnpm test:vitest:full` (frontend
  changed, Vitest component tests on jsdom), `pnpm test:all:full` (both).
  Start it in the background: it may wait for another session's run.
- A raw full `cargo test --manifest-path src-tauri/Cargo.toml` (no filter),
  `pnpm test` or `vitest run` outside the wrapper is the violation: two full
  suites overlapping across sessions time out git calls and red tests that
  pass solo. Details: `.claude/skills/gd-conventions/SKILL.md`, "Scoped while
  iterating, full once at the end".
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
- `cd site && pnpm build` — the marketing site.

## When the run was given a task spec

Stay strictly inside its stated file scope: a spec that looks wrong, or a fix
that would need a file the spec did not list, is reported back rather than
improvised around. A Permission-denied on a path outside the workspace is an
environment limit — report it, don't work around it.
