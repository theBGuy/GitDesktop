# Repo safety rules (always loaded)

> Excerpted from `.claude/skills/gd-conventions/SKILL.md` (the canonical playbook; a
> change to one of these rules also updates every file that restates it: this excerpt,
> `.claude/rules/rust-tauri.md` (rule 2), the root `CLAUDE.md` (rules 1, 2 and 4),
> `CONTRIBUTING.md` (rules 1, 2 and 4), `.github/skills/code-review/SKILL.md` (rules 1
> and 3), the repo `AGENTS.md`, the gitignored local mounts `.claude/agents/` and
> `.claude/skills/delegate/` where present (rule 4), and any carrier added later).
> Consult that skill before writing any code here.

1. **Don't edit `src/components/ui/`** — vendored primitives; fix at the call site. That
   folder's `README.md` inventories sanctioned local modifications.
2. **Rust stays `cargo fmt`-clean.** Run `cargo fmt --manifest-path src-tauri/Cargo.toml`
   in your own task worktree, never in the shared main checkout, where other sessions'
   uncommitted work sits; there, run it with `--check` and format only the files you
   edited with `rustfmt --edition 2021 --config skip_children=true <file>`. CI checks
   the whole crate; `cargo fmt` leaves the vendored `src-tauri/vendor/portable-pty`
   package alone.
3. **`gd/session/*` branches are filtered from every branch surface** and never deleted —
   the user dogfoods agent sessions on them; deleting one breaks Resume. A session's
   branch may have a name of the user's instead. It is then listed like any other
   branch, but Resume still needs it, and while the session is open it can't be switched
   to or deleted.
4. **`pnpm lint` is a rewrite, not a check** (`biome check --write` over `src/` AND
   `site/`), never run tree-wide. Check form: `pnpm exec biome check ./src/`; per file,
   `pnpm exec biome ci <files>` (CI runs `biome ci` over `./src/` on every PR and over
   `./site/` on PRs that match site.yml's paths). Both work directly on LF files, which
   the `* text=auto eol=lf` line in `.gitattributes` gives a fresh checkout of any
   commit that carries that line. Files still checked out CRLF (`git ls-files --eol`
   shows `w/crlf`) false-fail.
   `git ls-files --eol -- ':/' | awk '$2 == "w/crlf" || $2 == "w/mixed"'` lists them
   from any folder (read-only); ask the owner to convert the checkout with the
   clean-tree steps in `CONTRIBUTING.md`. Never run those steps yourself, never
   convert line endings yourself and never build LF-normalized copies.
   WRITERS run whatever the spec's Verification field names. REVIEWERS stay check-only,
   scoped to the package's own files: they create no files and run no `--write` form.
