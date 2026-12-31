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
- A neutral forge field that one provider fills from server truth is never a confident
  constant for another: make it `Option`, or, where a placeholder stays
  (`ExternalReviewItem.is_bot`, always true on GitLab), have every consumer that trusts it
  branch per provider (`isReviewerFinding`). Before hardcoding one in a mapper, grep its
  consumers on both sides of the IPC.
- An MCP tool that returns prose other forge or Jira users wrote (titles, bodies, comments)
  answers through `json_result_untrusted`, and a pull request's raw diff or CI logs through
  `text_result_untrusted`: both prepend a treat-as-DATA note. Local git reads and the local
  PR and issue tools need no note. The note is defense in depth only; the real guards are
  the `--allow-*` flag on every write tool and human review.
- User input → git refspecs/argv routes through the existing chokepoints
  (`validate_ref_name`, `validate_tag_name`, `build_push_args`,
  `forge::validate_compare_branch`) — never an inline refspec.
- A file in `.git` that we replace by rename keeps the permissions Git gave it
  (`core.sharedRepository`): a new file has only what the umask leaves. Copy them from the
  file git wrote, as `IndexLock::put` (`git/repo.rs`) does for the index.
- Tests never read the real settings store — `TEST_STORE_DIR` seam in `app_store.rs`;
  new store modules mirror an existing seam and adopt `store_lock` when a second process
  writes.
- Sync Tauri commands run on the main thread — take the value under the lock, drop the
  guard, then block.
- A command that spawns a child and is cancelled by id: cancel creates the entry when absent
  and calls `notify_one` (a stored permit; never a lookup only, never `notify_waiters`), and
  schedules a sweep for an entry no run adopts. Register with `entry().or_insert_with`
  before the first await, with an RAII unregister (`forge/session.rs`). Where an id is
  reused across runs, register adopts such a tombstone only inside a short window
  (`TOMBSTONE_ADOPTION_WINDOW`, `state.rs`) and replaces an older one. StrictMode's double
  mount cancels before the spawn, so verify by counting OS child processes.
- Compound working-tree ops hold the per-repo lock across read → write → stage; the
  non-re-acquiring runner inside, or you deadlock.
- Advisory probes fail SAFE toward inaction: verdict "unknown" on any failed sub-probe;
  destructive actions target the measured sha, never a re-resolved ref.
- Tests: iterate SCOPED with
  `cargo test --manifest-path src-tauri/Cargo.toml <module path>::` for each edited
  module plus the modules that call each changed item
  (`git grep -n "<item>" -- src-tauri/src`; several modules go after `--`). A test
  that only names the item counts (source-scan rosters such as `github/write.rs`'s), so
  take the module set from the grep's output, never from memory. Before
  done, run the full suite ONCE through the wrapper, `pnpm test:rust:full`
  (`pnpm test:all:full` when the frontend changed too), in the background. A raw
  unfiltered `cargo test` is the violation: full suites overlapping across sessions
  time out git calls. Shared test infrastructure goes straight to the full run
  (gd-conventions, "Scoped while iterating, full once at the end").
- Verification: the tests above +
  `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`;
  a `///` line starting with `+`/`-`/`*` mid-sentence lints as `doc_lazy_continuation`.
