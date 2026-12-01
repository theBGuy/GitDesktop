---
paths:
  - "src-tauri/**"
---

# Rust / Tauri quick rules (the most-violated subset)

> Excerpted from `.claude/skills/gd-conventions/SKILL.md` §Rust / Tauri conventions —
> read that section in full before substantive Rust work; this file is the tripwire, not
> the playbook.

- Rust stays `cargo fmt`-clean. Run `cargo fmt --manifest-path src-tauri/Cargo.toml` in
  your own task worktree, never in the shared main checkout, where other sessions'
  uncommitted work sits; there, run it with `--check` and format only the files you edited
  with `rustfmt --edition 2021 --config skip_children=true <file>`. CI checks the whole
  crate; `cargo fmt` leaves the vendored `src-tauri/vendor/portable-pty` package alone.
- Large ints over IPC serialize as strings (u64 loses precision as a JS number).
- GraphQL fields without `!` deserialize into `Option<T>`; never `unwrap_or_default()` a
  `from_value`.
- Untrusted JSON (CLI output, forge APIs): tolerant serde (`Option<T>`, null-tolerant
  defaults); timestamps validate before formatting.
- User input → git refspecs/argv routes through the existing chokepoints
  (`validate_ref_name`, `validate_tag_name`, `build_push_args`,
  `forge::validate_compare_branch`) — never an inline refspec.
- Tests never read the real settings store — `TEST_STORE_DIR` seam in `app_store.rs`;
  new store modules mirror an existing seam and adopt `store_lock` when a second process
  writes.
- Sync Tauri commands run on the main thread — take the value under the lock, drop the
  guard, then block.
- Compound working-tree ops hold the per-repo lock across read → write → stage; the
  non-re-acquiring runner inside, or you deadlock.
- Advisory probes fail SAFE toward inaction: verdict "unknown" on any failed sub-probe;
  destructive actions target the measured sha, never a re-resolved ref.
- Tests: iterate SCOPED with
  `cargo test --manifest-path src-tauri/Cargo.toml <module path>::` for each edited
  module plus the modules that call each changed item
  (`git grep -n "<item>" -- src-tauri/src`; several modules go after `--`). A test
  that only names the item counts (source-scan rosters such as `repo_meta.rs`'s), so
  take the module set from the grep's output, never from memory. Before
  done, run the full suite ONCE through the wrapper, `pnpm test:rust:full`
  (`pnpm test:all:full` when the frontend changed too), in the background. A raw
  unfiltered `cargo test` is the violation: full suites overlapping across sessions
  time out git calls. Shared test infrastructure goes straight to the full run
  (gd-conventions, "Scoped while iterating, full once at the end").
- Verification: the tests above +
  `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`;
  a `///` line starting with `+`/`-`/`*` mid-sentence lints as `doc_lazy_continuation`.
