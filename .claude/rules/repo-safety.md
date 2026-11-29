# Repo safety rules (always loaded)

> Excerpted from `.claude/skills/gd-conventions/SKILL.md` (the canonical playbook; a
> change to one of these rules also updates every file that restates it, such as this
> excerpt and the repo `AGENTS.md`). Consult that skill before writing any code here.

1. **Don't edit `src/components/ui/`** — vendored primitives; fix at the call site. That
   folder's `README.md` inventories sanctioned local modifications.
2. **Never repo-wide `cargo fmt`** in `src-tauri`. New files only:
   `rustfmt --edition 2021 <that file>` — and never on a `mod.rs` (rustfmt follows
   `mod` declarations into every child file). Exception: the files under
   `src-tauri/src/git/{branches,remote,submodule}/` stay rustfmt-clean (CI runs
   `rustfmt --edition 2021 --check` on their three `mod.rs`, which follows the
   `mod` lines, writes nothing and exits 1 on a diff); there a child file is
   formatted with `rustfmt --edition 2021 <that file>`, and a `mod.rs` takes the
   hunks of `rustfmt --edition 2021 --check < mod.rs` (stdin: follows nothing,
   writes nothing, exits 0 even on a diff, so count `Diff in`), applied by Edit,
   never by a writing rustfmt.
3. **`gd/session/*` branches are filtered from every branch surface** and never deleted —
   the user dogfoods agent sessions on them; deleting one breaks Resume.
4. **`pnpm lint` is a rewrite, not a check** (`biome check --write` over `src/` AND
   `site/`). Check form: `pnpm exec biome check ./src/`. In a task worktree that check
   false-fails on CRLF, so the remedy splits by role. WRITERS: use the per-file LF-copy
   `biome ci` gate (gd-conventions), whose `__cigate__<name>` sibling is deleted after
   the check, or whatever the spec's Verification field names. REVIEWERS: run the
   check-only form scoped to the package's own files, and in a fresh worktree treat
   tree-wide formatting as unverifiable and report it as such — never create files (an
   LF copy is a file), never any `--write` form.
