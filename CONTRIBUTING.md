# Contributing to GitDesktop

Thanks for your interest in improving GitDesktop — an AI-native, keyboard-first
Git desktop client built with Tauri 2 + React 19.

This guide covers how to set up the project, the conventions we follow, and what
makes a change easy to review and merge. By participating you agree to abide by
our [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- For **bugs** and **feature ideas**, please open an issue first using the
  [issue templates](.github/ISSUE_TEMPLATE) so we can agree on the approach before
  you write code. Small, obvious fixes can skip straight to a PR.
- For **security vulnerabilities**, do **not** open a public issue — follow
  [SECURITY.md](SECURITY.md).
- For **usage questions**, see [SUPPORT.md](.github/SUPPORT.md).

GitDesktop has a clear product intent — calm, precise, dependable, with the repo
(not the chrome) as the focus. Skimming [PRODUCT.md](PRODUCT.md) before proposing
larger UI changes will save a round-trip; in particular, contributions are
expected to respect its Design Principles.

## Prerequisites

- **Rust** toolchain (stable) with the rustfmt component
  (`rustup component add rustfmt`) — <https://rustup.rs>
- **Node 24.15+ or 26+** (Node 25 is not supported)
- **pnpm** (`corepack enable` will use the version pinned in `package.json`)
- Tauri's platform build dependencies — see the
  [Tauri prerequisites guide](https://v2.tauri.app/start/prerequisites/).
  On Linux the same packages the release workflow installs are required
  (`libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`,
  `patchelf`, `build-essential`, `libssl-dev`).

For running the app's GitHub and Actions features you'll also want **`git`** on
`PATH` and the **GitHub CLI (`gh`)** authenticated (`gh auth login`). GitDesktop
talks to GitHub exclusively through `gh` — there is no OAuth app and the app never
stores your tokens.

## Getting set up

```sh
pnpm install
pnpm tauri dev    # run the app with hot reload
```

Other useful commands:

```sh
pnpm build                                        # typecheck (tsc) + bundle the frontend
pnpm lint                                         # Biome — formats and lints ./src and ./site (a --write rewrite)
cargo fmt --manifest-path src-tauri/Cargo.toml    # formats the Rust crate (CI runs it with --check)
pnpm test                                         # Vitest component tests (jsdom)
cargo test --manifest-path src-tauri/Cargo.toml   # Rust unit tests
```

When several checkouts or agent sessions share one machine, run the full suites
through `pnpm test:vitest:full`, `pnpm test:rust:full` or `pnpm test:all:full`
instead: each waits for any full run another wrapper started on the machine,
so two wrapped suites don't compete for the CPU and time out each other's git
calls. Any process holding the port makes the wrapper wait; after 30 seconds
of consecutive bind errors other than the port being in use, it says so and
runs the suite unserialized.

Each wrapper also keeps a record of its run, so that when one is killed the
next waits for the tests it left behind. Checkouts from before the container
runner keep that record in the temp dir; newer ones keep it in a per-user dir
(`~/.cache` on Linux, `~/Library/Caches` on macOS, the profile's `AppData\Local`
on Windows). The port still serializes live wrappers of both kinds, but neither
waits for tests a killed wrapper of the other kind left running: while both
share a machine, check that a killed wrapper's test processes (cargo and its
test binaries, or Vitest) have exited before starting the next full suite.

On a machine with Docker, `pnpm test:rust:container` runs the Rust suite in a
warm Linux container, for iterating. It holds a lock of its own (port 27484
by default, `GD_RUST_CONTAINER_PORT` to change it), so it never waits for a
native or Vitest full suite, and it logs whether one was running. It cannot
run `cfg(windows)` tests or check CRLF behavior or Windows path rules, so a
change still needs one `pnpm test:rust:full`. Put no `--` before the cargo
arguments (pnpm 11 passes a leading one through to the script); a later `--`
still reaches the test binary. Its Docker volumes outlive a removed worktree
(a warm target volume measured about 10.6 GB); to reclaim the space, run
`node scripts/rust-container.mjs clean --worktree <path>`, or `clean --stale`
for every worktree that no longer exists.

We use **Biome** for both formatting and linting the frontend — there is no
separate Prettier/ESLint step. Run `pnpm lint` before committing. An older
clone, or a checkout of a branch whose `.gitattributes` lacks the
`* text=auto eol=lf` line, can still hold files checked out with CRLF line
endings, which Biome flags.

This lists them, from any folder of the repository (the commands here use
Git Bash syntax):

```sh
git ls-files --eol -- ':/' | awk '$2 == "w/crlf" || $2 == "w/mixed"'
```

To convert such a checkout, once:

1. Close editors and other git tools. If `git status --long` names a
   merge, rebase or other operation in progress, finish or abort it
   before you commit anything: aborting a rebase later drops any commit
   made during it. An abort can also discard uncommitted edits, so copy
   out any you want to keep before you abort. Then commit your changes.
   The conversion rewrites every tracked file from the last commit, so
   an uncommitted edit to a tracked file, staged or not, is lost.
2. On a branch without the line, merge an up-to-date master first: without
   the line and with `core.autocrlf` set to `true`, the conversion checks
   the files out with CRLF again. A merge can overwrite an ignored file at
   a path it adds as tracked, such as a locally ignored `.editorconfig`, so
   copy any such file out of the checkout before you merge.
3. Check that `git status --porcelain --untracked-files=no` and
   `git ls-files -v -- ':/' | grep -v '^H'` both print nothing, and that
   `git status --long` names no merge, rebase or other operation in
   progress. Finish any it names: if step 2's merge stopped on a
   conflict, aborting it leaves the branch without the line. A file
   marked assume-unchanged or skip-worktree can hide edits from
   `git status`, and the conversion can overwrite them. A merge,
   cherry-pick or revert whose result matches the last commit passes the
   first two checks, and the conversion abandons it.
4. Run:

   ```sh
   git rm -r -q --cached -- ':/' && git reset -q --hard HEAD
   ```

   The conversion leaves untracked and ignored files alone. If the reset
   fails because another program holds a file open, close that program,
   copy out any file you changed since the failure (the retry rewrites
   every file of the last commit), and run `git reset -q --hard HEAD`
   again.
5. Run the `git ls-files --eol` command above again. If it still lists a
   file, its row says why:
   - An `attr/` column that does not end in `eol=lf`: a line in
     `.git/info/attributes` (a linked worktree reads the main checkout's),
     in a subfolder's `.gitattributes` or later in the top-level
     `.gitattributes` overrides the `* text=auto eol=lf` line. Remove or
     change the overriding line, committing the change when its file is
     tracked, then repeat steps 3 to 5.
   - `i/crlf` or `i/mixed`: the file was committed with CRLF line endings,
     which the conversion keeps. Commit any other edit to that file first
     (the next command stages the whole working file), then run
     `git add --renormalize -- ':(literal)<path>'`, commit that on its
     own, and repeat steps 3 to 5. Without `:(literal)`, git reads a path
     such as `[slug].astro` as a pattern and can stage other files too.

Rust is formatted with **rustfmt**: run
`cargo fmt --manifest-path src-tauri/Cargo.toml` before committing Rust
changes. CI checks the whole crate and fails a PR that isn't
`cargo fmt`-clean. In a checkout that other sessions or agents also work in,
run it with `--check` and format only the files you edited with
`rustfmt --edition 2021 --config skip_children=true <file>`.

## Project layout

A quick map of where things live (see the README's *Architecture* section for
more):

- `src-tauri/src/git/` — typed Tauri commands that shell out to system `git`
  (porcelain v2 parsing, per-repo mutation locks, timeouts).
- `src-tauri/src/github/` — `gh`-backed commands: pull requests (`pr.rs`) and
  GitHub Actions (`actions.rs`).
- `src-tauri/src/{hooks,secrets,instructions}.rs` — git-hook management, OS
  keychain storage, repo instruction/rule files.
- `src-tauri/src/live/` — the engine behind agent sessions: each session's
  process, queue, log and commits, with a driver per agent CLI.
- `src-tauri/src/agent.rs` — runs those CLIs (Claude Code / Codex / GitHub
  Copilot / opencode / Google Antigravity) for generation and reviews, and for
  sessions that can't be live.
- `src-tauri/src/agy.rs` — the Google Antigravity CLI: its version and
  platform checks, run folders and settings, and stream parser.
- `src/lib/` — invoke bindings + TanStack Query hooks (`git/`, `github/`), the AI
  layer (`ai/`), settings, and the hotkey registry.
- `src/features/` — the screens: repository, changes/diff, commit, history,
  compare, pulls, actions, agent, hooks, branch-rules, settings, and updates.
- `site/` — the Astro marketing site (separate pnpm workspace).

## Making changes

### Commit messages

We follow [Conventional Commits](https://www.conventionalcommits.org/) with a
scope, matching the existing history:

```
feat(github,issues): add issue drafting
fix(diff,highlight): handle TSX grammars
chore(deps): bump tauri to 2.x
```

Common scopes mirror the feature areas: `repos`, `changes`, `branches`, `history`,
`pulls`, `actions`, `hooks`, `ai`, `github`, `diff`, `ui`, `settings`, `site`.

### Code comments

Write comments as constraint-statements: the decision plus one sentence of why —
three lines is plenty for almost anything. A comment earns its place by saying
something the code can't: an invariant, a deliberately non-obvious choice, a
cross-module contract, or hard-won external-API/platform behavior. Skip what the
git history already owns (what the code used to do, which PR changed it, how a
bug was found), don't narrate the next lines, and don't argue the change is
correct — that's for the PR description. Genuinely multi-constraint blocks may
run to ~6 lines, and measured figures a later reader would otherwise have to
re-measure (payload sizes, timed runs) may stay and cite their source (a PR or
run reference is fine there). When you touch a file, trimming its comments to
this standard in passing is welcome.

### Convention checks

Eleven dependency-free Node scripts guard convention classes a past audit
already paid to close once. Run them before pushing:

```sh
# banned patterns · Rust invariants · OG card references ·
# IPC surface drift · skill-mirror drift ·
# Tauri npm/crate parity · lockfile singleton dedupe · AppImage env twins ·
# installed-only suites enforced · record-scoped pending reads ·
# workflow Node setup, job timeouts and inline programs · guard self-tests
pnpm run checks
```

They run as the `guards` job in [`quality.yml`](.github/workflows/quality.yml),
a required check on master, and cover banned frontend UI and state patterns
(hover-revealed row actions, hand-rolled modifier keys, bare `.mutate(` calls
anywhere under `src/`, `setQueryData(key, undefined)`, inline clip-measured
tooltips), the thirteen Rust invariants (one line each in the list below),
blog OG-card references (every post's `ogImage` must resolve to a committed
card plus its `.webp` sibling — a missing file ships as a 404 social card),
Tauri IPC drift (every registered command needs a caller, every `invoke()`
a registration), drift between the two trees that ship the same skills
(`.claude/skills/` for Claude Code, `.agents/skills/` for the other agent
lanes), the major.minor parity of each Tauri package's npm and crate
halves (each declared npm half needing a crate half to compare against),
a single resolved version in `pnpm-lock.yaml` for each CodeMirror/Lezer
core package, and parity between the AppImage guard's allowed exports and
the Rust child-environment tables, and that every node suite which reads
`GD_EXPECT_DEPS` (the ones that skip without `node_modules`) is listed in
`frontend.yml`'s installed, enforced step (otherwise its skipped tests run
in no CI job), and that the detail views one mounted instance reuses across
records don't read a write's pending state from a mutation observer (which
would show one record's in-flight write on the next), and that every job
that runs steps carries a `timeout-minutes` bound and a job running Node
sets it up from `.node-version` first, and that no workflow step carries an
inline interpreter program (`node -e`, `python -c`, a multi-statement
`bash -c`, an interpreter `shell:`, `actions/github-script`), since biome,
`node --test` and these check scripts neither lint nor test a program
written inline in YAML.

The Rust invariants, one letter per check in
[`check-rust-invariants.mjs`](scripts/check-rust-invariants.mjs):

- A. refspec templates
- B. secret-shaped argv
- C. sync `#[tauri::command]`
- D. stderr-only `AppError::Git`
- E. compare basehead
- F. short ref names
- G. bare branch revs
- H. merge into a checkout without the ignored-file guard
- I. test-held update-marker branch names
- J. gh exit read as absence
- K. external diff drivers
- L. test git spawns on the product timeout
- M. local branch ref delete outside the primitive

The pattern, Rust-invariant, surface, and pending-read checks carry allowlists;
the AppImage environment-twins and workflow Node-setup checks carry exemption
maps. They ratchet one way (Tauri parity and lockfile dedupe carry none — there
is nothing to exempt). Adding an entry is a reviewed change like any other: it
needs an inline rationale naming what makes that site safe, and it isn't the
way to quiet a fresh violation. The ratchet is enforced, not just documented —
an entry that no longer suppresses anything (its site gone, or its command back
in live use) fails the gate as a stale allowlist entry, so the PR that removes
the site removes its entry too. An AppImage exemption is live only while its
variable is allowed by the guard and absent from the child-environment tables;
otherwise it fails as stale. The workflow check carries two maps: `EXEMPT`
waives only a container job or a composite action running Node, never a
setup-node mistake or a missing bound, and `INLINE_EXEMPT` waives an inline
program at one named step. An entry in either goes stale once its site no
longer fails a rule it may waive.

Skill-mirror drift declares its skips rather than allowlisting sites: the ones
rewritten per harness, and the ones living in a single tree, each entry naming
the reason it belongs there. Those two lists do **not** ratchet the way the
allowlists above do. The gate reports some stale skips as a `NOTE`: a *committed*
single-tree skill that has gone absent from both trees, or an exempt skill whose
copies now match exactly. Entries that are gitignored junction mounts are listed
in `EXPECTED_ABSENT` and stay quiet, since being absent is their normal state off
the machine that mounts them. A skip can still go stale with no signal at all, so
treat both lists as reviewed prose a reader has to re-justify, not as
self-cleaning.

`knip` and `jscpd` run in the same workflow's `advisory` job — non-blocking on
purpose. The job publishes unused-export and duplicate-code reports to the run
summary for a human to triage, and never fails a build.

### Changelog

For any **user-facing** change, add a **changelog fragment** — a small Markdown
file under [`changelog.d/`](changelog.d/) named `<added|changed|fixed>-<slug>.md`
(e.g. `changelog.d/added-gitlab-time-tracking.md`). Its body is the finished
[Keep a Changelog](https://keepachangelog.com/)-style bullet, written **for
humans** — a clear sentence about what changed for the user, not a copy of your
commit subject. One file per change means parallel branches never conflict on the
changelog; see [`changelog.d/README.md`](changelog.d/README.md) for the format.

CI keys on paths, not user impact: `fragment` is a required status check on
`master`, so a PR that touches `src/` or `src-tauri/` without adding a fragment
can't merge. If a change genuinely doesn't need one, label the PR `no-changelog`
or put `skip-changelog` in the title.

Don't edit `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) directly — the
fragments are assembled there at release time. Preview the pending changelog with
`pnpm changelog:preview`; `pnpm changelog` still drafts starting-point bullets
from the git history.

### Docs and the marketing site

For any **user-facing feature**, keep the docs in step in the same change:

- **README.md** — only when a change adds, retires or reshapes a headline
  capability (a one-line bullet under *Highlights*) or changes setup,
  requirements or AI configuration. The README is an overview; every feature's
  detail lives in the site catalog and the in-app guide.
- **`site/`** — add the capability to `site/src/data/capabilities.ts` (the
  catalog's source of truth — `index.astro` and `features.astro` render from it),
  and a `FeatureRow` section in `site/src/pages/index.astro` when it warrants
  one; non-AI features belong in both the **AI-native** and **Just Git** views,
  AI features in the AI view only. `cd site && pnpm build` to verify.
- Marketing-site screenshots for the **Just Git** view should be captured with the
  app's *Hide AI features* setting on, so they match the AI-hidden experience.

A truly minor feature can settle for just the capability line + changelog — but make
that call on purpose.

### UI changes

GitDesktop is keyboard-first and aims for WCAG AA. When you add or change UI:

- Wire up **arrow-key navigation** for any new selectable list, in the same change.
- Keep **destructive paths safe** — anything that can lose work (discard, reset,
  force-push, merge) must confirm clearly and give feedback (Design Principle #2).
- Don't convey meaning by color alone; keep focus indicators visible.
- The shadcn / Base UI primitives under `src/components/ui/` are vendored — fix
  things at the feature/call-site level rather than editing those files, except
  the sanctioned local deltas inventoried in `src/components/ui/README.md` (a
  re-vendor silently reverts them).

### AI-assisted contributions

Using AI tools to help write your change is fine — but **you own the diff**.
Review everything you submit, make sure it actually works, and never paste
secrets, tokens, or proprietary code into a prompt.

If you relied on AI assistance to make a pull request, you **must disclose it in
the pull request**, together with the extent of the usage. For example, if you
used AI to generate docs or tests, you must say so. An example disclosure:

> This PR was written primarily by Claude Code.

> I consulted ChatGPT to understand the codebase but the solution was fully
> authored manually by myself.

Providing this information helps reviewers understand the context of the pull
request and apply the right level of scrutiny, ensuring a smoother and more
efficient review process. AI assistance isn't always perfect, even when used with
the utmost care.

## Opening a pull request

1. Branch off `master`.
2. Keep PRs small and focused; one logical change per PR is easiest to review.
3. Link the issue it addresses (`Closes #123`).
4. Run `pnpm lint`, `pnpm test` and, if you touched Rust,
   `cargo fmt --manifest-path src-tauri/Cargo.toml` and
   `cargo test --manifest-path src-tauri/Cargo.toml`.
   When other sessions or agents share the machine, run the full suites through
   `pnpm test:all:full` instead, or a per-suite wrapper (`pnpm test:vitest:full`
   or `pnpm test:rust:full`).
5. Add a `changelog.d/` fragment if the change is user-facing — the required
   `fragment` check blocks merge on `src/` or `src-tauri/` changes without one
   (see the Changelog section for the escape hatches).
6. Fill out the PR template — including screenshots or a short screen recording
   for UI changes.

A maintainer will review and may suggest changes. Thanks for contributing!

## License

By contributing, you agree that your contributions will be licensed under the
project's [Apache License 2.0](LICENSE).
