---
name: gd-conventions
description: GitDesktop repo playbook — hard repo rules, frontend and Rust/Tauri conventions, verification commands, and hard-won gotchas that are NOT in CLAUDE.md. Consult this before writing, refactoring, or reviewing ANY code in this repo, even for small changes. Preloaded into the implementer, spec-reviewer and spec-writer subagents; the main conversation should read it before direct implementation work too.
---

# GitDesktop conventions & gotchas

You are working in the user's real repository. CLAUDE.md covers the project
brief and docs-sync; this file adds what past sessions learned the hard way.
Where this file and generic best practice disagree, this file wins.

## Hard rules

1. **Don't edit `src/components/ui/`** — vendored shadcn/Base UI primitives.
   Fix at the feature/call-site level. That folder's `README.md` inventories
   the sanctioned local modifications (a re-vendor silently reverts them);
   any future sanctioned edit updates it in the same change.
2. **Rust stays `cargo fmt`-clean.** Run
   `cargo fmt --manifest-path src-tauri/Cargo.toml` in your own task
   worktree, never in the shared main checkout, where other sessions'
   uncommitted work sits; there, run it with `--check` and format only the
   files you edited with
   `rustfmt --edition 2021 --config skip_children=true <file>`. CI checks
   the whole crate; `cargo fmt` leaves the vendored
   `src-tauri/vendor/portable-pty` package alone.
3. **`gd/session/*` branches are filtered from every branch surface** and
   never deleted — the user dogfoods agent sessions on them; deleting one
   breaks Resume. A session's branch may have a name of the user's instead. It
   is then listed like any other branch, but Resume still needs it, and while
   the session is open it can't be switched to or deleted.
4. **`pnpm lint` is a rewrite, not a check** (`biome check --write` over
   `src/` AND `site/`), never run tree-wide. Check form:
   `pnpm exec biome check ./src/`; per file, `pnpm exec biome ci <files>`
   (CI runs `biome ci` over `./src/` on every PR and over `./site/` on PRs
   that match site.yml's paths). Both work directly on LF files, which
   the `* text=auto eol=lf` line in `.gitattributes` gives a fresh
   checkout of any commit that carries that line. Files still checked out
   CRLF false-fail (below):
   `git ls-files --eol -- ':/' | awk '$2 == "w/crlf" || $2 == "w/mixed"'`
   lists them from any folder (read-only); ask the owner to convert the
   checkout with the clean-tree steps in `CONTRIBUTING.md`. Never run those
   steps yourself, never convert line endings yourself and never build
   LF-normalized copies.
   WRITERS run whatever the spec's Verification field names. REVIEWERS stay
   check-only, scoped to the package's own files: they create no files and
   run no `--write` form.

## Verification commands (allowlisted — run, don't ask)

```sh
pnpm build                             # tsc + bundle — the frontend gate
pnpm exec tsc -b --noEmit              # typecheck alone — plain `tsc --noEmit` is a NO-OP here (project refs); only -b checks
pnpm exec biome check ./src/           # lint/format CHECK (no mutation)
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path src-tauri/Cargo.toml --check   # the crate stays rustfmt-clean, as CI's whole-crate step checks
pnpm build:site                        # when the marketing site changed
pnpm run checks                        # guard scripts + self-tests — CI quality.yml guards job
# while iterating: SCOPED tests (rules below)
cargo test --manifest-path src-tauri/Cargo.toml <module path>::
pnpm exec vitest related --run <changed src files> <edited test files>
# before done / commit-ready / handback: the FULL suites ONCE, through the wrapper
pnpm test:rust:full                    # Rust changed
pnpm test:vitest:full                  # frontend changed (Vitest component tests, jsdom; CI runs Vitest in frontend.yml)
pnpm test:all:full                     # both
```

Frontend changes run the first pair; Rust changes add clippy and the
`cargo fmt --check` line; both run the scoped tests while iterating and the
matching full suite once at the end. Not "done" until all of it is green.

### Scoped while iterating, full once at the end

Two full suites overlapping across sessions on one machine time out git calls
and red tests that pass solo. `scripts/full-suite.mjs` (the `test:*:full`
scripts) serializes FULL runs machine-wide by holding localhost port 27483 for
the length of the run; its exit code is the suite's.

- **Scoped, while iterating.** Rust: the tests of each edited module,
  `cargo test --manifest-path src-tauri/Cargo.toml <module path>::` (file
  `src-tauri/src/git/branches/delete.rs` → `git::branches::delete::`;
  several modules go after `--`:
  `cargo test --manifest-path src-tauri/Cargo.toml -- git::branches:: git::remote::`),
  plus the modules that CALL each changed item, found with
  `git grep -n "<item>" -- src-tauri/src`. A test that only NAMES the item
  counts as a caller: source-scan rosters (tests that read other files' source,
  such as `ROSTER` in `github/write.rs`) list functions by name with the calls
  each one makes, so renaming a function or moving its call into a helper reds
  them.
  Take the module set from the grep's output, never from memory. Frontend:
  `pnpm exec vitest related --run <changed src files> <edited test files>`,
  plus `node scripts/check-banned-patterns.mjs` on every frontend step: it
  scans `src/test/` too, and tsc, biome and vitest all pass code it fails; the
  required `guards` job runs it.
  In a session whose worktree-isolated Bash guard refuses a cargo filter
  containing `git::`, run the same command with the PowerShell tool. The same
  guard refuses `for` loops over files and compounds with `$()`: send plain
  single commands, or use the PowerShell tool.
- **Full, once, at the end.** Before reporting done, commit-ready, or handing
  a package back: `pnpm test:rust:full` (Rust changed),
  `pnpm test:vitest:full` (frontend changed), `pnpm test:all:full` (both). It
  is mandatory because which surfaces a suite exercises is not decidable
  locally. Extra args pass through:
  `node scripts/full-suite.mjs vitest [args]`,
  `node scripts/full-suite.mjs rust [args]` (`all` takes none).
- **Shared test infrastructure goes straight to the full run**, not a scoped
  one: tests of one binary share a process, so state that several modules'
  tests mutate interferes only when they run together, which a module-scoped
  run never does. Rust members, and the greps that find them:
  - in-process test seams: `git grep -nE "static TEST_[A-Z_]+" -- src-tauri/src`;
  - env-var seams:
    `git grep -nE "env::var(_os)?\(\s*\"GD_[A-Z_]+\"" -- src-tauri/src`, and
    tests that set process env: `git grep -n "env::set_var" -- src-tauri/src`;
  - the shared runners and their process-wide state:
    `src-tauri/src/git/runner.rs` (the one spawn path under every git call)
    and `src-tauri/src/github/runner.rs` (auth epoch, body cache, rate gate);
  - shared test helpers: `git grep -n "mod test_support" -- src-tauri/src`,
    and the source-shape scanner `src-tauri/src/source_scan.rs`;
  - what every module compiles against: `src-tauri/src/error.rs`, `state.rs`,
    `lib.rs`, `build.rs`, `Cargo.toml`, `Cargo.lock`;
  - the rest, measured: an item whose caller grep spans more than five
    modules counts as shared.

  Frontend members: `package.json`, `vite.config.ts` and `vitest.config.ts`
  (Vitest's `forceRerunTriggers` reruns every file for them, so `related` over
  them IS a raw full run); `src/test/setup.ts` and everything it imports
  (`@/lib/transport`), since a changed setup dependency returns every spec;
  `pnpm-lock.yaml` (a dependency move is in no import graph `related` walks).
- **The violation:** a raw full
  `cargo test --manifest-path src-tauri/Cargo.toml` (no filter), `pnpm test`
  or `vitest run` outside the wrapper, which re-opens the cross-session overlap
  above.
- **Unlocked:** scoped runs and clippy never take the lock (nor does
  `pnpm run checks`).
- **Always in the background** (the Bash tool's `run_in_background`, or the
  PowerShell tool's): a full run may wait for another session's, and a
  foreground tool timeout on Windows kills the shell but not the wrapper and
  its children, which keep running and holding the lock with nobody reading
  them. Read its `full-suite:` lines (`waiting - …`, `lock acquired …`,
  `<suite> exited <code> after <n>s`); never work around a wait with a raw
  run, and never set `GD_FULL_SUITE_PORT` to get past one. Before quoting a
  chain's end time, grep its log for `full-suite: waiting`: a chain that
  looked busy had run 0 tests while it waited 10 minutes on another
  session's `all` run (measured, #729). Don't force-stop a
  full run mid-run except deliberately: its verdict is lost. On Windows a hard
  kill of the wrapper ends cargo and its test binary with it (measured), so no
  orphan outlives it there. On POSIX cargo and its test binary run in the
  suite's own process group (the app's git and CLI children start groups of
  their own, which it does not cover). The wrapper forwards signals, job
  control included, to that group and holds the port until the group is
  empty, or about 10 s after cargo exits (SIGKILL, then released anyway); the
  next run waits on a killed wrapper's group, so a test binary that outlives
  cargo still blocks it. A container needs an init (`docker run --init`):
  without one, a killed run's unreaped zombies read as alive until the 2 h cap.
- **Not yet evidence:** a `vitest related` run that finds no test files exits
  0 and is NO coverage (say so; the end run is that file's coverage). A red in
  a scoped Rust run and a red in a full run are each re-run alone,
  `cargo test --manifest-path src-tauri/Cargo.toml -- --exact <full::test::path>`,
  before they are believed: the lock serializes full suites only, and another
  session's scoped run can still overlap.
- **CI can disagree:** the local end run is `cargo test`, which runs a
  binary's tests as threads of one process; a CI leg under nextest gives each
  test its own process, so in-process interference shows up locally or not at
  all. On Windows the rust step puts the real git's `<prefix>\bin` first on
  PATH, skipping the `Git\cmd\git.exe` shim; when a change touches `proc_tree`
  or the git runner's kill paths, also run it with `GD_FULL_SUITE_KEEP_PATH=1`.
  In CI the Windows shards skip the shim too, and the Windows lint row runs the
  tests of those two modules through it.
- **Large test modules are dealt between the two macOS jobs,** because one build
  of all the tests takes more memory than GitHub's Mac has. A module tagged
  `#[cfg(not(test_half = "2"))]`, on the line above its `#[cfg(test)]`, is left
  out of job 2 (P13 in `scripts/check-rust-gate.test.mjs` holds that shape). Give
  a new test module of 500 lines or more a tag for either half, unless a module
  around it has one; without a tag it runs on both Macs, which costs time and
  drops nothing. A helper that tests elsewhere in the crate use belongs outside a
  tagged module, or the other half doesn't compile. The ubuntu-26.04 job builds
  both halves and fails on a test that neither holds
  (`src-tauri/compare-test-halves.sh`). It can't see a test that only a Mac
  compiles, so P13 also refuses `#[path]` and `include!` in the library, and any
  test outside the library: in `main.rs`, `bin/`, another program or a `tests`
  folder. To build a half, from Git Bash or on a Mac:
  `GD_TEST_HALF=1 cargo test --manifest-path src-tauri/Cargo.toml --lib <module>::`.

⚠ **Formatting fixes stay in scope:** implementers format only their own files,
never the tree-wide `pnpm lint` (hard rule 4), which would rewrite the user's
parallel work too. The targeted `pnpm exec biome check --write <file>` is for
files you created this session; a checked-out file you fix by hand from
`pnpm exec biome ci <file>`'s output, since `--write` rewrites the whole
file, including any other session's uncommitted edits in it.

⚠ **Checkouts are LF; files still checked out CRLF false-fail.**
`.gitattributes` sets `* text=auto eol=lf`, overriding `core.autocrlf`, so
`pnpm exec biome check ./src/` and per-file `pnpm exec biome ci <files>` read
what CI reads on a fresh checkout of a commit that carries the line. Under
`core.autocrlf=true` git checks text files out CRLF, so files stay checked
out CRLF (`git ls-files --eol` shows `w/crlf`) in a tree checked out before
the line reached its branch, and in any checkout of a branch without it;
`biome check` (formatter included) flags a CR on those **unedited** files —
a red result that isn't yours.
`git ls-files --eol -- ':/' | awk '$2 == "w/crlf" || $2 == "w/mixed"'` lists
them from any folder of the repository (read-only; without `-- ':/'` it lists
only the current folder). Ask the owner to convert the checkout with the
clean-tree steps in `CONTRIBUTING.md`: they rewrite the index and every tracked
file, so an uncommitted edit is lost, which is why they need a clean tree and
why agents never run them. Never convert line endings yourself and never build
LF-normalized copies. `biome lint` is NOT a gate — it skips the formatter
and assist layers `biome ci` enforces (a measured false clean, three CI
reds).

## Frontend testing — two layers, routed by what the test asserts

Two frontend test layers exist; pick by assertion kind, never by habit:

- **Behaviour a user could observe** (render, interact, assert the outcome) →
  a Vitest interaction test in `src/test/**/*.test.{ts,tsx}` (RTL + user-event
  on jsdom), run scoped with `pnpm exec vitest related --run <files>` while
  iterating and through `pnpm test:vitest:full` at the end (CI runs the layer
  in frontend.yml). Never add a NEW source-scan pin for behaviour a jsdom test
  can exercise.
- **"Every X does Y" class invariants** (roster/adopter scans over `src/`) and
  **pure-logic `.ts` imports** → `scripts/*.test.mjs` as before (installless:
  the `guards` job runs that glob with NO node_modules — a vitest-style test
  there reds every PR).

**Conversion is opportunistic, never a mass rewrite:** when a change touches
behaviour an existing scan suite pins, convert those pins to interaction tests
in the same change and delete only the pins the new tests replace; shape-guard
scans stay scans. A conversion proves itself the way scan suites always have —
a mutation of the pinned wiring goes red under the NEW tests before the old
pin is deleted.

Component-layer mechanics (set by the spike; extend, don't re-derive):
- `src/test/setup.ts` installs a transport that REJECTS any unmocked `invoke()`
  command (and records it in `unmockedCommands`) — mock at the api-module seam
  (`vi.mock("@/lib/<area>/api")`), and never spell `invoke("literal")` in a
  test: the dead-surface guard pairs those with registered Rust commands. A
  module importing `@tauri-apps/api/core` or a Tauri plugin directly bypasses
  that transport (five src files outside `src/lib/transport/` import the core
  module today), so a test reaching one mocks that module itself. Every
  clipboard write goes through `writeClipboard` / `copyText`
  (`src/lib/clipboard.ts`): a test asserting a Windows copy mocks
  `@tauri-apps/plugin-clipboard-manager` and `isWindows` and stubs the
  `isTauri` global (`vi.stubGlobal`); most tests mock `@/lib/clipboard`
  instead of reaching the real helper, and a test that does reach it without
  those mocks takes the web branch and stubs `navigator.clipboard` itself,
  since jsdom defines none. The `raw-clipboard-write` guard fails the raw
  clipboard spellings it lists, in `src` outside that file and `src/test/`.
- The React Compiler is ACTIVE under Vitest (vitest.config.ts merges
  vite.config.ts) — tests exercise the shipped artifact, so no render-count or
  referential-identity assertions. The same config makes the diff library draw
  from its store's release code (Node would load a development build whose
  effect cleanups, as published, differ);
  `src/test/diff-library-release-build.test.tsx` pins it.
- jsdom shims live in setup.ts (`matchMedia`, `ResizeObserver`,
  `Element.prototype.getAnimations` — Base UI's ScrollArea and Dialog need the
  last one; without it every test still passes, but Vitest reports the thrown
  errors as unhandled and exits non-zero). Add a shim only on an observed
  failure, with the failing module cited beside it.
- tsconfig.test.json puts the test project under `tsc -b`, so every app module
  a test imports is also typechecked with `types: ["vite/client", "node"]`: a
  `pnpm build` error naming an app file can come from the test project.
- The src-wide guard scans read `src/test/` too — a guard red against a test
  file is fixed in the test, never by widening the guard.
- Under an agent session vitest picks its minimal reporter, which hides console
  output from passing tests — act warnings and the unmocked-command warning only
  show under `--silent=false`, added to a scoped run
  (`pnpm exec vitest related --run <files> --silent=false`) or passed through
  the wrapper (`node scripts/full-suite.mjs vitest --silent=false`).
- A negative control that swaps source in memory (a Vite plugin's `load` or
  `transform`) runs with `test.fsModuleCache: false` in its own config: the
  on-disk cache keys on plugin names, not their code, so with it on a control can
  silently rerun the previous one's code. Print how many files the swap hit.
- Never wait by role over a long list: in jsdom one `getByRole` over 200 rows
  can take a second, which is all a wait has by default. Wait for the element
  itself, and check it by role once, where the page is small.

## Frontend conventions

**React best practices.** Before writing or refactoring any React component or
hook, invoke the `vercel-react-best-practices` skill (Vercel's 70-rule
performance + correctness playbook) and apply it as you write — it does not
auto-load, so pull it in yourself; don't defer it to an after-the-fact review pass.

**Design tokens.** Mono + dark + one mint accent; semantic state tokens in
`src/App.css`: `--success`, `--warning`, `--info`, `--merged`; danger is
`--destructive`. No hardcoded green/amber/red classes in new code (a few
*intentional* pre-existing hardcodes exist, e.g. file-list status colors —
leave them, don't re-flag them). Never convey meaning by color alone (WCAG AA).

**Keyboard-first.** Every new selectable list gets arrow-key navigation in
the same change (`listKeyboardNav` in `src/lib/list-keyboard-nav.ts`) — an
invariant, not polish. A list container that co-hosts a text editor (inline
edit field, reply box) passes `ignoreTextEntry` so arrows keep moving the
caret; leave it off where arrows deliberately drive nav from a filter input.
A dialog opened from inside a list is still its React child, and its arrows,
Home and End bubble to the list. `listKeyboardNav` drops the ones it handles
(Up and Down) through `fromOtherModal` (`src/lib/hotkeys/open-modal.ts`), and
a hand-written handler for any of those keys, Home and End included, on a
container that can hold a dialog calls it first (a plain DOM containment test
would also drop a key pressed while a row menu fades out).
A combobox-driven listbox whose rows aren't tabbable (My work, Explore, the
guide search) takes `keepNonRowPressOffList` (same module) as its
`onMouseDown`, so a press off the rows never moves focus out of the input.
The clamped pickers (command palette, task picker, the co-author and
Bitbucket add-reviewer popovers, RepoList, the guide search, the session
composer's @ and / menus) read one cursor that `clampHighlight` derives from the
stored index (`src/features/shortcuts/palette-highlight.ts`; RepoList keeps a
-1 no-cursor sentinel ahead of it), so the marker, Enter and any aria or scroll
the picker has read one clamped index even when the list shrinks under it. They
step with `stepHighlight`, except the composer's @ and / menus, which wrap with
a modulo from the clamped cursor (don't move them onto `stepHighlight`: it
clamps at the ends). `scripts/palette-highlight.test.mjs` pins each one, uniform
palette-shaped pickers in `CALL_SITES` and the rest in per-site `SITE_PINS`.
Not adopters: `mention-autocomplete.tsx` keys its highlight by candidate (a later
read's rows can land above it); `listKeyboardNav` lists are a separate primitive.
Destructive paths stay behind confirmation via the
shared `useConfirm`/`ConfirmDialogHost` primitive (`src/lib/stores/confirm.ts`,
host in `src/components/confirm-dialog-host.tsx`) — never a bespoke confirm
dialog. A prompt is repo-scoped by default: switching or closing the repository
while it is open cancels it (the caller gets `false`, an info toast names what
didn't happen). Prompts that act outside the open repository (quit/update,
recents, Settings, Explore, task deletion) pass `scope: "app"`. A prompt whose
confirm button must hold or annotate LIVE asks with `heldReason` and updates
through `setRequestHold(target, hold)` (same store): identity-pinned, a no-op
once the request moved on; `holdOffline` outranks the hold's reason; and the
reason/note line is reserved from open so it never moves the buttons, and it is
the dialog's one polite live region (the publish routes' fork-PR check is the
reference). Commit-level destructive prompts (checkout, revert, cherry-pick,
undo) share their wording through `src/features/history/commit-confirms.ts`: a
new route to one of those ops imports the existing prompt, never re-spells it.
Staging-over-conflict-markers prompts likewise live in
`src/features/repository/conflict-confirms.ts`: the generic stage gate and
Mark resolved both build theirs there, and so does Continue's question before
it skips a cherry-pick.
A prompt asked from a closing Menu/Popover/ContextMenu item awaits
`useCloseSettled`'s `waitClosed()`
(`src/features/repository/publish-confirm.tsx`, its `onOpenChangeComplete`
spread on that Root) before asking — never a bare rAF from the handler: Base
UI returns focus to the trigger when the closing popup unmounts, which lands
after the dialog's initial focus and steals it.
Whether a push publishes or would CREATE its branch on the remote reads
`willPublish` / `willCreateOnRemote`
(`src/features/repository/branch-sync-state.ts`), never an inline
`!upstream || upstreamGone`; a local upstream (remote `.` or null in the
branch list) is `isLocalUpstream` from the same module.

**Command palette.** Any new tab/surface/action needs an ACTIONS entry in
`src/lib/hotkeys/registry.ts` + `useHotkeyAction` wiring in the same change
(`defaultBinding: null` = palette-only). Missed twice before. Labels use the
words the user reads on screen. Action-text search lives in
`src/lib/hotkeys/search.ts` (`queryTokens` + `matchesActionText`), shared by the
palette and Settings → Keyboard so a query can't hit in one and miss in the
other — a new surface searching ACTIONS imports it rather than re-spelling the
match. It AND-s the query's whitespace-separated tokens over label + category
with hyphens stripped from both sides, so word order, gaps, and hyphenation cost
nothing ("cancel pipeline" finds "Cancel workflow run/pipeline", "rerun" finds
"Re-run…", and #255's "ai excluded" against a tab labeled "AI excluded" would
match today). Each token still has to be a literal substring of what remains, so
a label built from different words than the surface shows stays unfindable.
Keyboard's binding arms deliberately stay literal — key text means its
separators.
A default that differs on macOS lives in `MAC_DEFAULT_BINDINGS` (registry.ts),
never in the ACTIONS row; every read of a default goes through `defaultBindingOf`
(`src/lib/hotkeys/default-binding.ts`), since the row alone holds the
Windows and Linux chord (guard `raw-default-binding-read`, which can't
see a destructured or bracket read). The binding an action answers to
comes from `effectiveBindings` / `useEffectiveBindings`, never a local
override-else-default: a user's override beats another action's default on the
same chord, and that action then reads as Unbound, a reset included.
An action that only some systems have goes through `isActionHere`
(registry.ts): every list of actions for the user leaves out what this system
lacks, a registration takes its `enabled` from it, and `effectiveBindings`
gives such an action no key. A settings row that a palette action or a link
lands on takes `useAnchorLanding`
(`src/features/settings/use-anchor-landing.ts`: the scroll, the focus, the
ring, and staying in view as rows grow), never a copy of it. The landings that
are older than the hook (`TerminalCommandRow.tsx` has one) still have code of
their own.

**Mod-key display.** Shortcut hints render via `isMac` / `formatBinding` from
`@/lib/hotkeys/binding` — never a literal ⌘ or "Ctrl+"; only labels branch.
A dropdown menu that shows a shortcut takes `w-auto max-w-(--available-width)`
beside its `min-w-*`: the vendored popup pins its width to the trigger and
clips, and a rebound shortcut can be long.

**Key-dispatch guards are shared, never re-derived:** `hasModifier`,
`isTypeaheadTarget`, `isTypeaheadKey`, and `isEditableTarget` / `firesInEditable`
all live in `src/lib/hotkeys/binding.ts`. Any path that compares
`eventToBinding(e)` against a user binding and then `preventDefault`s applies the
same three-predicate clause the global listener does — `isEditableTarget`,
`isTypeaheadTarget`, `isTypeaheadKey` — because bindings are rebindable down
to a single key, a dispatcher missing any of them either steals keystrokes from
a text field or typeahead list, or withholds a named key that should still fire.
Inner-clause drift between two dispatchers is the regression this prevents; the
`unguarded-binding-dispatcher` guard in `pnpm run checks` is the ratchet.
Each dispatcher also takes the listener's bare-Space carve-out: it consumes
`space` only when its action ran (`consumeRequiresDispatch`), so a disabled
one leaves the press to the focused control. An Enter/Space handler that
activates a focused row, card or chip, or a list's marked row from its filter
input, returns on `hasChordModifier(e)` (binding.ts) before any preventDefault,
so bound chords reach the window listener, except inside a modal that owns no
chord of its own, whose sites keep their swallow under an `OWNS_CHORD` entry
(app chords other than app zoom are inert under a modal anyway).
The `scripts/activation-key-chords.test.mjs` scan is the ratchet.
A handler that acts on a bare ArrowLeft or ArrowRight and can run outside
a modal dialog returns on `hasChordModifier(e)` first, so Go back's
Alt+arrow reaches the window listener. One that renders only inside a modal
keeps its swallow under an allowlist entry: under a modal, Go back and every
other app chord but app zoom are inert anyway (guard `chorded-arrow-handler`;
its message names what it can't see, such as a second handler in a file that
already holds a guard token). A surface that swallows chords it does not
own lets the effective `go-back`, `go-forward`, `next-repo-tab` and
`previous-repo-tab` bindings through after its own chords, without
preventing them (the Projects board card and table row are the reference;
a roadmap row lets them through unless the chord is one of its date
chords).

**Patterns the user has ruled on:**
- No hover-revealed per-row buttons — contextual actions are always-visible,
  or live in keyboard/context-menu/toolbar.
- Truncated user/repo content gets a `title` tooltip, added
  only-when-actually-clipped via `clipTitle`/`clipTitleFromText`
  (`src/lib/clip-title.ts`) — never inline: blanking with `title=""`
  suppresses a titled ancestor's tooltip, and the `inline-clip-title` guard
  in `pnpm run checks` fails on rewrites. Base UI Select popup rows route
  through `SelectClipText` (`src/components/select-clip-text.tsx`), which
  must be the row's SOLE child. A bare truncate child never engages there and
  an item-level handler is dead once the row span self-bounds (the
  `select-item-clip-title` guard fails on both); the closed field takes
  `onMouseEnter={clipTitleFromText}` on its `SelectValue`.
- A label that shrinks in a flex row but keeps its first letters (the header's
  repository, worktree and branch names) is a `FlooredLabel`
  (`src/components/floored-label.tsx`): its floor is its own width or a cap,
  whichever is less. Never pick a width class from the text's length, since a
  letter's width depends on its script and the installed fonts. The flex item
  the row shrinks (the repository button, the branch button's wrapper) takes no
  `min-w-0` or `overflow-hidden`: either removes the floor.
- File/directory paths middle-truncate through `PathText`
  (`src/components/path-text.tsx`) — head context and the filename both
  survive. It owns its only-when-clipped tooltip (allowlisted in
  `inline-clip-title`: the outer span it titles never overflows itself). A
  new path display hand-rolling `truncate` re-mints the inconsistency this
  fixed. Label composites (`Saved to <PathText/>`) space via `gap-*` on the
  flex row, never a trailing space in the label — flex line boxes trim it.
  Non-flex-item text is exempt: the absolutely-positioned `sr-only` badge
  spans keep their trailing announcement space. A path with a directory takes
  its accessible name from a visually hidden full-path copy behind
  `aria-hidden` visual spans, so a text query on such a path finds that copy
  and an exact `textContent` holds the path twice; a test reads the shown text
  with the copy removed. Use `PathText` only in a monospaced font with no
  letter-spacing, because its limit is counted in `ch`.
- A `SelectControl`/`SelectField` `items` Record silently reorders integer-like
  keys to the front (JS object semantics) — any picker whose option values are
  user-supplied identifiers that can be all-digits (logins, slugs) must pass
  the `order` prop with the sequence it means (exactly the keys of `items`).
- Per-file `+added -deleted` counts render through `DiffStat`
  (`src/components/diff-stat.tsx`) — plain numbers in, optional `isBinary`
  (a muted `bin`) and `format` (Insights abbreviates via `fmt`); never
  hand-rolled, and the `hand-rolled-diff-stat` guard in `pnpm run checks`
  fails on a new pair. A file-list row whose counts load after the row (the
  Changes list, the commit dialog) renders `DiffStatSlot` from the same module
  on EVERY row, stat or not: it reserves the cell's width, so late counts don't
  reflow the names. The `list-row-diff-stat-slot` guard fails on any
  conditionally rendered `<DiffStat>` in a feature `.tsx` (`&&`, `||`, `??`,
  either ternary branch); a non-row total hidden on purpose takes an
  allowlist entry with its rationale. DiffStat itself keeps no width.
- Byte sizes render through `formatBytes` (`src/lib/format-bytes.ts`, base 1024,
  shared by Insights, tag detail and the binary-diff summary); never a local
  formatter. A full object id is tested with `FULL_OID_RE` (`src/lib/git/oid.ts`:
  40 or 64 hex, so SHA-256 repos pass). `scripts/oid-width-guard.test.mjs` fails
  on a new 40-only width in `src/` (a `{40}` quantifier with no `{64}` beside it,
  a 40-zero literal, a length compared to 40); slices, named constants and split
  lines are out of its reach.
- Insights blocks take their accessible name from visible text
  (`src/features/repository/insights/primitives.tsx`): a card is `InsightCard`
  and a titled block (in a card or the sidebar) is `TitledSection`, each a named
  `role="group"` (not a region, which would flood the landmark list). A figure in
  a card is labelled by the card title through the card title context
  (`ChartFigure` does this itself; a hand-built figure takes `useCardTitle()`),
  its chart svg is `aria-label` "<title> chart" via `useChartLabel()`, and a
  `DataTable` is named "<title> data" (unnamed outside a card), so nested names
  stay distinct. Never a recharts `title` prop, which also renders a hover
  tooltip.
- Icon-only copy buttons are `CopyIconButton`
  (`src/components/CopyIconButton.tsx`), never a raw button around `CopyIcon`;
  it always stops click propagation, and the `raw-copy-icon-button` guard in
  `pnpm run checks` fails on a new one. A code block in a rendered Markdown
  body is injected HTML, so its button is a DOM twin
  (`src/components/markdown/markdown-code-copy.ts`), which
  `src/test/markdown-code-copy.test.tsx` compares with the component. In such a
  block the `code` scrolls and takes focus, never the `pre`, which holds the
  button as well.
- Disabled actions explain why via `DisabledReasonButton`
  (`src/components/disabled-reason-button.tsx`) — reason as tooltip + AT
  announcement; menu/popover trigger sites take the render arm with `disabled`
  on the BUTTON, never the Trigger — a disabled Trigger leaves the tab order,
  so its reason would reach hover only. The exact composition to copy is
  `<Trigger render={<DisabledReasonButton disabled reason/>}>`; the full
  contract sits in the primitive's doc comment. A disabled submit may instead
  explain via the field's `warning` hint. Raw-`<button>` sites the vendored
  Button can't size (reaction chips, the discussion upvote chip) take the SAME
  contract from the shared `useDisabledReason` hook + `ARIA_DISABLED_CLASS`
  (`src/lib/use-disabled-reason.ts`) — never hand-rolled. A vendored Button the
  render composition can't reach because a form component wraps it
  (`form.SubmitButton`, which forwards props but isn't itself a Trigger) takes
  the same hook directly: `focusableWhenDisabled`/`aria-describedby`/
  `wrapperTitle` passed straight through, plus its own sr-only reason span
  alongside (`src/features/welcome/CloneRepoDialog.tsx` is the reference).
  Base UI swallows every key but Tab on a disabled `focusableWhenDisabled`
  button, so a tag carrying that prop takes its `render` from the helper
  `heldButtonRender(held, render)` in `src/lib/use-disabled-reason.ts`, `held`
  true exactly while it is disabled and focusable (a busy Load more: its
  fetching flag), and a new site pairs it with `ARIA_DISABLED_CLASS`; Escape
  and app hotkeys then still work with focus on it. DisabledReasonButton
  applies the helper and the class itself; form.SubmitButton applies only the
  helper, so its caller passes `className={ARIA_DISABLED_CLASS}`
  (`src/features/welcome/CloneRepoDialog.tsx` is the reference). The
  `focusable-held-button-render` guard fails any other tag carrying the prop
  as a literal JSX attribute without that `render`. Out of its reach: a
  spread or a props object, whether `held` is right (any helper call passes),
  and a spread after the helper's `render=`, which can override it.
- A status badge or chip whose explanation isn't visible text is a
  `StatusDetailChip` (`src/components/status-detail-chip.tsx`) — a click popover
  keyboard, touch, and AT all reach, and a plain Badge when there's no detail. A
  `title` alone is mouse-only; the `titled-badge` guard bans it on Badge.
- ICON-LED informational strips (InfoIcon + one line of muted text above a pane
  body: a hint, a disclosure, a capability note) are `InfoNote`
  (`src/components/info-note.tsx`) — never a hand-rolled InfoIcon +
  `border-b bg-muted/40` row; a plain div, not a live region, with a trailing
  `action` slot for a dismiss control. Icon-less `border-b bg-muted/40` rows
  (action strips, section headers) are a different class and stay as they are.
  A note that must hold its place while hidden (a loading frame's reservation)
  passes `reserve`: same box, children invisible, the whole strip `aria-hidden`.
  The `hand-rolled-info-strip` guard in `pnpm run checks` fails an InfoIcon beside
  a `border-b bg-muted/40` class string outside `src/components/info-note.tsx`
  and the vendored `src/components/ui/`. A one-time tip about selecting several
  rows is `SelectionHint` (`src/components/selection-hint.tsx`), which folds to
  one line with a More popover under 22rem of its own width; its loading
  reservation is `SelectionHintReserve`. Render `SelectionHint` outside any
  branch the list swaps for an empty state, since its focus sink has to outlive
  the strip.
- A conversation surface's own actions sit before the submit button via
  `CommentComposer`'s `leadingActions` slot when submit is the row's last
  action (the issue views); a surface whose right-slot action is itself a
  primary (Approve / Review… on the PR views) keeps it in `actions`, which
  renders after submit — the caller owns the row layout up to that boundary,
  spacers included.
- The AI-generate chord in a dialog goes through `useGenerateChord`
  (`src/lib/hotkeys/useGenerateChord.ts`) — never a hand-rolled handler. Its
  invariants: effective-binding read (null = fully inert), `eventToBinding`
  match, `preventDefault` whatever `enabled` says on any surface WITH a generator
  while `generate-commit-message` is the chord's first holder (`useOwnsChord`; a
  chord an earlier action also holds falls through untouched, neither run nor
  swallowed), bare Space excepted (consumed only when Generate runs, otherwise
  it only stops propagation, so the focused control's native press still
  happens), run only under the visible button's gate, swallow-don't-cancel while
  generating, handler mounted on `DialogContent` (the X close is a form
  sibling). The hook returns the `hint` string so buttons can't forget it, and
  `chord`, the binding while the hook owns it and has a `run` (a control that
  yields Generate's chord reads it). `enabled` may be a function read at
  keydown: a shell whose sections come and go passes its sink's `canRun`,
  never `true`. Any key a control below already default-prevented, chord or
  not, stays that control's, neither run nor stopped, matching the global
  listener's defaultPrevented skip (a Base UI checkbox keeps Space held with
  any modifier); only a chord a control yields through `data-yields-chord`
  passes (`preventedByControl`).
  Recorded exception: surfaces with several per-row generators and no
  focused-row concept (Edit history's reword buttons) carry no chord.
- A generator dialog that stays mounted across its own close rides
  `useFinishAndSurface` (`src/features/conversations/useAiStream.ts`) — closing
  never cancels the run, except a confirmed discard: a dialog that also adopts
  `useDiscardGuard` passes `onDiscard` and calls `surface.discard()` there
  (aborts the run, swallows its settle, drops the latch), and the next seed
  keeps nothing (`scripts/discard-guard-adopters.test.mjs` pins the pair); a
  settle while closed latches skip-seed (the reopen
  shows the whole draft) and toasts it with a "View" reopen. The
  `generator-dialog-finish-and-surface` guard in `pnpm run checks` is the
  ratchet; the deliberate abort-on-close surfaces (the PR edit dialogs, branch /
  rename / task dialogs) are exempt by hook choice or by having no
  `useSeedOnOpen`. A generation belongs to the repo it started in: the hook takes
  `repoPath` plus the dialog's own `cancel` and `close`, and a switch aborts the
  run and closes an open dialog — `<RepositoryView>` is a single instance across
  repo switches, so dialog state outlives the repo. A settled-unseen latch is
  STAMPED with its run's repo and survives navigation; the first open releases
  it, this repo's showing the draft and a foreign one destroying latch and toast
  with the form its seed resets, while the toast's View re-checks the live repo
  and names the origin on mismatch. Two contracts the types can't enforce: the
  seed guard is `surface.shouldSkipSeed(generating)`, never a caller-owned
  `generating ||` arm (a cancelled run keeps that flag true through its context
  fetch; `consumeSkipSeed` is only for a caller discarding the waiting draft on
  purpose — an identity axis that moved on, or an explicit draft request that
  outranks it), and the repo-description store delivers only while the dialog
  reports General active, stashing otherwise. While a dialog's own form submits,
  its Generate holds with a reason (`CREATE_PENDING_GENERATE_REASON` from
  useAiStream.ts for creates) and its chord's `enabled` carries `!isSubmitting`:
  the draft is already sent and the settle closes the dialog holding it (the
  `generate-held-while-submitting` guard in `pnpm run checks` is the ratchet). A
  dialog a settle may close without a generation stamp carries an open-session
  token (`{}`) minted in its open handler, its `useSeedOnOpen` seed, or the open
  branch of a latched seed effect (re-minted when a reseed replaces the draft),
  captured at submit, dropped on every close and compared after the await. When
  the settle CLOSES the dialog it is never minted in an `[open]` effect whose
  cleanup clears it: an `<Activity>` hide runs that cleanup, so a create
  settling while hidden would leave its dialog open. A settle that only
  navigates may (`RunWorkflowDialog`): a cleared token lands its safe arm. A
  dialog its parent re-keys per entity under one shared open flag
  (`SubmitReviewDialog`) is unmounted by a switch without seeing a close, and
  an unmount cleanup cannot be told from an `<Activity>` hide, so its token is
  per instance instead: instance state, recorded in a module map keyed per
  entity from a layout effect with no cleanup, and the settle closes only while
  the map still holds it. The map only tells two instances of the SAME
  entity apart: after a switch to another entity the sender's own key still
  holds it, so the parent's close callback is entity-scoped as well
  (`useEntityOpenChange`), and the pattern needs both.
- Worktree actions gate on in-flight removal/promote state: menu items disable
  with the parenthetical reason riding the label (a disabled menu item can't
  carry a tooltip), and mutation choke points re-check at fire time —
  `useIsRemovingWorktree`/`useWorktreeRemovals` for render,
  `refuseWhileLeaving` (WorktreesDialog.tsx) plus `isWorktreePromoting`
  (worktree-removal store; fire-time only, deliberately non-reactive) for the
  refusal toast.
- Per-variant copy/labels/glyphs are `Record` lookups, never ternary chains:
  an exact union discriminant gets a total `Record` (compiler
  exhaustiveness); a wide wire string gets `Partial<Record>` + explicit
  fallback (precedents: `PICKER_COPY`, `OP_LABELS`, `KIND_GLYPH`); a
  genuinely mixed-predicate chain is written as an IIFE `switch (true)`,
  never a nested ternary.
- API-impossible features get an explicit "… on GitHub/GitLab" link item,
  not a silent gap.
- Never degrade a surface to dodge machinery: no plain `<pre>` where the app
  highlights, no spinner where skeletons exist.
- A docked action bar that a bottom-right toast can cover publishes its top
  edge through `useToastClearance(ref, active)`
  (`src/lib/use-toast-clearance.ts`), which lifts every toast above it while
  `active`; when several bars are active, toasts clear the highest. A docked
  `CommentComposer` passes its `toastClearance` prop instead and measures its
  own root: a call-site wrapper would break its scroll-pin lookup over its
  preceding siblings (`scripts/toast-clearance-adopters.test.mjs`). Beyond
  `position` and `closeButton`, only `theme` and the offset props ride along on
  the app Toaster (`AppToaster` in `src/main.tsx`): the vendored wrapper spreads
  caller props last, so `toastOptions` would drop its `cn-toast` class,
  `className` its `toaster group` class, and `style` its CSS variables. `theme`
  comes from `useIsDark`, since the wrapper's next-themes read has no provider
  and would follow the OS scheme instead of the app's.
- Caught errors surface via `toastError` (`src/lib/toast.ts`), or `errorMessage`
  (`src/lib/tauri/invoke.ts`) where a toast is wrong (a terminal buffer) — never
  `String(e)`: `invoke` rejects a PLAIN AppError, stringified "[object Object]".
  A run the user may have left behind in another repository fails through
  `toastErrorFrom` (`src/lib/origin-toast.ts`), which names that repository; its
  success line appends `landedIn(repo).away`.
- External links open through `openExternalUrl`
  (`src/lib/open-external-url.ts`), never the opener plugin directly. A link
  that can't be opened raises the shared failure toast (`toastOpenLinkFailed`
  in `src/lib/toast.ts`: the reason, a Copy link button, Details for a long
  error), is then reported to analytics with the link itself redacted
  (`trackOpenLinkFailure`, never a bare `trackCaughtError`), and resolves
  `false`; the helper never rejects, so a caller reads the result only when
  it does more after a successful open. `toast.ts` doesn't import the helper:
  the helper imports it, and under that cycle a test's `@/lib/toast` mock
  misses the helper's toast. So `toastComposedError`'s `view` takes the opener
  from its caller (`open: openExternalUrl`). The `raw-opener-import` guard in
  `pnpm run checks` fails every spelling of the plugin's name or IPC command
  (`plugin-opener`, `plugin:opener`) that survives its comment stripping, in
  `src` outside the helper and `src/test/`, with no other exception. Out of
  its sight, as its message lists: a specifier or command built at runtime
  from pieces, a glob whose wildcard stands for the package, the helper
  handing out the raw opener as a property (`openExternalUrl.raw = openUrl`),
  and code the stripper blanks by mistake (for example a `/*` inside a
  multi-line template literal). A test reaching a link mocks the plugin
  module itself.
- A failure line rendered in place (not a toast, not a terminal buffer) shows
  `presentError(e).summary` from `@/lib/error-summary`, never a raw
  `errorMessage(e)`, which keeps the Rust error-kind lead (`invalid argument: …`)
  and every line of a multi-line message.
- An error shown under a field that takes the focus is revealed together with
  it. `landFocus` reveals the field alone, so in a short window (640 by 600 is
  the smallest) the text below it can stay out of sight: after the landing, call
  `revealFocusLanding` (`src/components/confirm-swap-focus.tsx`) on the element
  that holds both. The author name in `src/features/welcome/CreateRepoDialog.tsx`
  is the reference.
- An error whose cause the user can put right in Settings names it as `fix` in
  `presentError`; a toast about that one error and its `ErrorDialog` then offer
  Open Settings, one about several errors doesn't (`composedErrorPresentation`
  keeps no `fix`). It opens through `src/lib/settings-opener.ts`, since
  `toast.ts` can't import the ui store. An open of a folder the user named that
  Git calls no repository ends in `openOrOfferInit`, never a toast of its own (a
  Recents row keeps Locate and Remove, a submodule its own toast).
- A caption over a GROUP of controls rides `LabeledGroup`
  (`src/components/form/labeled-group.tsx`), which ties the group to it via
  `role="group"` + `aria-labelledby` — a `<Label>` that associates with nothing
  names nothing for assistive tech, however it is styled; the `bare-group-label`
  guard in `pnpm run checks` fails on any `<Label>` carrying neither `htmlFor`
  nor `id`. Existing idioms that already do their own aria wiring stay as they
  are: the CreatePrDialog / CreateIssueDialog field-group wrappers and
  McpServersSection's `role="group"` scope groups. A single control that carries
  its own group role (a `RadioGroup`) takes its name through `aria-labelledby`
  on an id'd caption (a `<Label id>`, or an existing caption element) instead
  of a LabeledGroup wrapper, whose group would repeat the name
  (BoardBulkFieldsDialog's mode picker, ProjectLifecycleDialogs' Layout,
  RepositoryMenu's fork intent, the Diff options sheet's Diff display); a group
  with no visible caption takes `aria-label` instead. The `unnamed-radio-group`
  guard in `pnpm run checks` fails on a `RadioGroup` carrying neither.
- A lazy panel's `Suspense` fallback is `LazyPanelFallback`
  (`src/components/lazy-panel-fallback.tsx`) — never `fallback={null}`: a blank
  region has no aria-busy and announces nothing to assistive tech. The
  carve-out: a boot-path boundary over a panel with a settled resting state
  renders that state as its fallback (`DiffRestingFallback`, sharing its
  message with DiffViewer through `diff-resting-message.ts`), with an aria-busy
  region and its sr-only status beside it rather than inside it, so the first
  frame already shows the panel's own resting message. The lazy DiffSurface and
  DiffContent wrappers (`DiffSurfaceLazy.tsx`) fall back to `DiffPaneFallback`
  in the same shape, which paints the file's path row. Still never
  `fallback={null}`.
- Loading placeholders for a bordered row list are `ListRowSkeletons`
  (`src/components/list-row-skeleton.tsx`), with `lines` matching the real row's
  line count and `name` naming the content ("Loading pull requests…") — flush
  `border-b px-3 py-2` rows, never a padded stack of fixed-height bars, so a
  cold load doesn't shift the list as rows arrive. It carries the group's
  `aria-busy` + sr-only status; `ListRowSkeleton` is the single row it wraps,
  not a call-site component.
- A panel with a probe arm and a list arm paints the SAME skeleton row count in
  both (one shared constant or prop), so a load whose probe hasn't failed
  never grows at the probe→list flip; while a probe has failed with nothing
  loaded, its retries may pin 1 row.
- The diff panes swap files through a two-slot hold: `useFileSlots` +
  `FileSlots` in `src/features/diff/file-slot.tsx` is the reference
  implementation (the Changes pane and every file-rail host render it; it
  imports nothing that reaches `./DiffSurface`, so hosts stay off the diff
  chunk), with its transitions in `diff-pane-slots.ts` and the `DiffPaneHold`
  context (`diff-pane-hold.tsx`) carrying `interactive` and the settle reports
  down to the surfaces. The held view (the last settled one) stays in flow and
  `inert`; a held FILE slot is also dimmed (`PLACEHOLDER_FADE` +
  `opacity-80` + `delay-100`), while a held placeholder stays undimmed. The
  target prepares out of sight at full size, clipped over the held view (how
  the slot hides, and what the guard enforces: the preparing-slot rule below).
  It is promoted on its first settled report or a 400 ms bound. A slot
  reports both edges of its settle, so a shown file that is not settled right
  now (one the bound promoted, or one loading again after Raw to Preview or a
  rebuild) is replaced outright on the next click, never held; it is held
  again once it settles. `aria-busy` sits on the non-inert pane root while
  holding, since an inert subtree is out of the accessibility tree. A slot
  counts as settled once it has at least one reporting gate and every gate
  that HAS reported is settled, so a render-null arm that never reports lets
  the slot promote early onto blank content: every such arm under a slot calls
  `useReportPaneSettled` before its early return. Entity detail views (PR,
  issue, workflow run) hold through `useEntityHold`
  (`src/lib/use-entity-hold.ts`; pure transitions in the import-free
  `src/lib/entity-hold.ts`, pinned by `scripts/entity-hold.test.mjs`) and
  `HeldFrame` (`src/components/held-frame.tsx`: the same dim, `inert`, and a
  sibling focus sink; its non-inert parent spreads `heldParentProps` for
  `aria-busy`). A single-instance host paints its held item from reads keyed
  on the hold's `shownKey`, while the selection's own reads decide `settled`
  (the PR and issue views read details on both keys), so no part of the new
  item lands inside the held one; `canHold` means the same repo and lens over
  a settled shown item, never "the target is a placeholder" (a hover-prefetched
  target has none). The 400 ms bound runs from the hold's START, so a fast run
  through a list holds the item it left once, never per step (the diff pane
  re-arms per target). Phase `loading` (bound expired, target unanswered)
  paints the target's loading frame, never a placeholder, which react-query
  keeps serving as the item the hold left; phase `offline` (the target's read
  paused) never holds and keeps the undimmed "showing the last opened …"
  notice; a move made while the tab is hidden shows directly. A keyed two-slot
  host renders `entityHoldSlots` (held, preparing, shown) over the same
  transitions. Runs use `RunSlots` (`src/features/actions/run-slots.tsx`): one
  keyed slot per run, promoted on `useReportRunSettled`, which the run view
  calls before any early return so a render-null arm still reports.
  The PR, issue and workflow-run views paint `loading` as a slot-shaped
  frame (`PrLoadingFrame`, `IssueLoadingFrame`, and the run view's shared
  `RunHeader` over `RunLoadingFrame` for its jobs slot), never generic bars; the
  PR view reserves its strip line and waits for its feed (`feedReady`), the
  issue view's late sections reserve their minimum loaded height with an error
  arm (`SectionReadLine`), and the run frame's jobs slot fills downward under a
  header seeded from a cached row and latched for the frame (a late forge-status
  answer, or a stale row when the run's detail lands, can still re-lay it).
  Each frame mirrors the loaded header's rows, titled from the cached list row
  of the LIVE selection (the view's own number lags a reveal), latched when the
  frame starts so a row that lands later never re-lays it. `RepositoryView`
  feeds detail views `deferred ?? live`, never an empty state over a selection.
  Every host computes `active` and its reveal frame through `useRevealGuard`
  (same module), never a deferred tab flag: a navigator that reveals the tab
  and moves the selection in one update leaves the deferred selection behind
  the reveal, so while `revealing` the host paints its loading frame, never
  the stale item, and `active` stays false until a visible commit painted the
  view's item, so that move shows the new item directly instead of holding
  one the user never saw on screen. History's detail pane
  (`src/features/history/HistoryDetailPane.tsx`) holds through `HeldFrame`
  without `useEntityHold` or `useRevealGuard`: its transitions live in
  `history-detail-view.ts`, its 400 ms run from the moment the user stops
  picking or from the first commit asked for, whichever came first, and its
  commit view stays mounted in a hidden `TabPanel` under a range. File rails
  (History's commit, several-commit and file-history panes, Compare,
  stashes, the agent worktree, a pull request's Files pane and commit
  drill-in) hold through `FileSlots`, not `useEntityHold`: they are arrowed
  at keyboard speed, and the diff pane's bound re-arms per target where the
  entity hold's runs from the hold's start. A change of the entity a host's
  `keyedPaneView` carries never holds (it is whatever the rail lists files
  of: a commit, comparison, stash or pull request; file history's entity is
  its file, so its commit moves hold, and the agent view's is the worktree):
  the shown slot re-targets in place under its slot id, so a read that keeps
  previous data serves it there (History's commit view and Compare dim it,
  never over a held slot; the several-commit view keys its slot child on the
  range, so it starts empty there instead). Each slot child paints its own
  file: it owns that file's read or takes the host's (the pull request Files
  pane's patch and composer belong to the parent and are handed down), and
  builds the comment anchors for its own path. It calls `useSlotRead` with
  the read it shows (a not-pending stand-in for an in-memory patch), so the
  host's busy and dim follow the shown slot and a previous entity's answer
  never counts as settled, and passes any line widget through
  `useSlotWidget`, so a held slot's composer stays as it was. A value only
  the shown slot's read supplies, kept for when the slot is held, goes
  through `useSlotRetained` (`heldRetained`): it comes back only to a held
  slot of the entity and path it was read under, never to a shown or
  preparing one. `scripts/diff-pane-hold.test.mjs` pins the host roster
  (`SLOT_HOSTS`, closed by the lazy diff wrapper's consumers). A placeholder
  across a key whose response can't prove identity may drive RENDERING only,
  with every interactive or forge consumer gated on `!isPlaceholderData`
  (commit-on-remote is the example); the Changes diff takes none, since
  `FileDiff` echoes only the path and a same-path staged/unstaged placeholder
  would put live buttons on the other side's hunks. `inert` covers pointer,
  focus and AT but NOT global hotkeys (gate `useHotkeyAction` on `interactive`)
  or portals: gate dialogs' `open`; a menu or popover open when the hold starts
  stays live, so it closes then (key it on the identity, or pass `held`) or its
  handlers refuse, and per-item dialog state resets on both edges of the hold.
  The held paint keeps its look: render gates read only the rendered item's
  placeholder, while the hold and the deferred selection's one-render lag feed
  interaction gates (handlers, hotkeys, palette); a render gate that reads the
  lag flickers before the hold starts.
- The preparing-slot rule: every two-slot host's preparing slot (the diff
  panes' `FileSlot`, the Actions tab's `RunSlots`, and any host that adopts the
  pattern) hides only by a full clip (`[clip-path:inset(50%)]`) plus `inert`,
  set as the `preparing` entry of the host's role-keyed class map, written as a
  plain class string (a literal, a literal-only `+` chain or interpolation-free
  template, or a same-file const of one) whose only clip-path token is the
  clip. Never `invisible` or `collapse`: the vendored Button's `transition-all`
  transitions the inherited visibility, so its buttons paint a frame late when
  the slot shows. Never an opacity below full: the slot would fade in instead
  of showing at once (both hosts' frames carry `PLACEHOLDER_FADE`). Never
  `hidden` or `sr-only`: the slot must lay out at full size before it shows.
  The `preparing-slot-hide` guard in `pnpm run checks` reads slot-host files and
  slot-shaped class maps (a `preparing` key beside `held` or `shown`; outside a
  host, a class-valued one), and fails on those utilities in any preparing-slot
  class it reads (role-keyed entries, role guards, role branches), on class code
  it cannot read there, and on a slot host whose slot maps' `preparing` entries
  aren't plain clipped class strings, or that keeps no slot map; its message
  names the spellings it does not read yet.
- A diff pane's path row and its lazy-chunk fallback both come from
  `src/features/diff/DiffPathRow.tsx` (`DiffPathRow`, `DiffPaneFallback`; it
  imports nothing that reaches `./DiffSurface`), so the pane paints its file
  header before the diff chunk loads. The pane's scroll keys, the hunk-focus
  landing (`landHunkFocus`) and the layout-switch line anchor's pure math live in
  `src/features/diff/diff-rows.ts`, shared by the rendered diff and the staging
  viewer; never a local copy (`scripts/staging-scroll-keep.test.mjs` pins the
  staging viewer's import). A scrolling diff host keeps its top line across a
  split/unified switch through `useModeLineAnchor` (`DiffSurface.tsx`), passing
  its scroller ref, the effective mode, the path and the built diff, and
  rendering the `mark` it returns inside the arm that mounts its rows: a
  `SnapshotMark` (`src/features/diff/snapshot-mark.tsx`) whose
  `getSnapshotBeforeUpdate` reads the pane's top line in the commit that
  switches the layout, before any DOM change, so the restore never rides the
  frame-deferred scroll sample; the hook's layout cleanup takes the same read at
  hide time. An expand of the same diff (Show full diff) calls the hook's
  `keepLine` before it flips, so the line read before the press is restored
  after the browser re-lays the rows. A host that changes the layout above the
  rows in a commit of its own (the image panes) takes the hook's keeper: it
  renders a `SnapshotMark` on its own trigger calling the keeper's `read`, and
  calls `restore` in its layout effect. Every library view (`<DiffView>`,
  `<DiffViewWithMultiSelect>`) is keyed on its retained source's `getId()`: the
  library clears the on-screen clone during render when it sees a new source, so
  an unkeyed view repaints light when React discards that render.
  `scripts/diff-view-host-key.test.mjs` pins the keys, the marks and the keeper
  sites. Every library view also sits inside a `DiffRowsRoot`
  (`src/features/diff/diff-rows-root.tsx`): the `@container/diff-rows` the
  narrow-pane gutter rule queries (sized to the file's digits through
  `--gd-diff-digits`), and the host of the hover title for an `@@` row clipped
  by its one-line rule. A new host wraps its view the same way; the same suite
  pins it. Every library view also renders under a `DiffErrorBoundary`
  (`src/features/diff/DiffErrorBoundary.tsx`): `landing` takes the focus dropped
  when the error pane appears or goes, and `onError` clears host state that acts
  on the rows; the same suite pins its presence. `resetKey` names the path and
  holds the diff's text itself, never its length: another diff of the same
  length must clear a held error, and the key is compared only while one is held.
  A dialog a crash closes, or finds closing, takes a `finalFocus` onto that same
  landing, for that crash alone (`crashedDiscard` in `DiffViewer.tsx`), since its
  opener went with the rows.
  One gap remains: the staging viewer's Show full diff doesn't keep the line
  (only a focused press moves focus to the first revealed hunk).
- A file rail's filter rides `DetailRail`'s `filter` prop
  (`src/components/detail-rail.tsx`), built by `useFileListFilter`
  (`src/components/use-file-list-filter.ts`), or by `useFileListTree` over that
  hook's result, and renders its field in the caret strip. With a filter, the
  strip and the collapsed caret box wrap an `h-7` line in the same `FILTER_BOX_Y`
  padding, so the caret sits at the same height in both branches: the expanded
  strip adds its bottom border (41px, matching the diff path row) and the
  collapsed box has none (40px); without one, both stay `h-7`. A consumer
  derives its rendered rows, its `listKeyboardNav` items and its open path
  from the hook (`visible`, `activeIndex`, `openPath`), never from the full
  list (a rail that offers the tree view calls the tree hook's `onKeyDown` in
  place of `listKeyboardNav`), and renders `DetailRailFilterStatus` outside its
  own `aria-busy` wrapper. The pull request view is the sanctioned exception,
  with three placements: the Files status renders in its hold frame's host
  (`aria-busy` only during a hold) before `<HeldFrame>`, outside the inert frame
  that holds the field; the Commits drill-in's renders inside the frame, first in
  `PrCommitDetail`'s own host above its arms; and the conflict-resolve takeover's
  host renders an always-blank status as its first child, so the same node
  survives leaving the takeover. A rail without a filter takes no header line and
  never a first-child band inside `children`: the strip is already a bordered
  row, so a band under it stacks a second border and spends vertical space the
  list wants. When a whole rail goes away with its field focused, a same-scope
  rail mounting in that commit takes focus over by itself, onto its field, or
  onto its caret when it mounts collapsed (the module's `fieldHandoff`, cleared
  by a microtask; only while focus fell to `<body>`); a host that swaps views of
  different types lands the rest with `useRetryFocusRescue`, one instance per
  view on a keyed `contents` wrapper, so focus moves only when it was inside the
  view that left (`armRef` on the keyed arms of
  `src/features/compare/ComparePanel.tsx`).
  In a row under 512px an open rail stacks above the diff: the row turns into a
  column and gives every child that is not the rail's `<aside>` `min-h-0`, so a
  new host keeps the rail first and its diff in one sibling. Its scroll reveal
  keys on what the user would call a change (view mode, entity, open file), never
  on the row standing for it, which a fold swaps, nor on focus, which WebKit
  doesn't give a clicked button (`revealKey` in `detail-rail.tsx`).
- A file rail's tree view: the consumer passes its files through
  `useFileListOrder` straight into `useFileListFilter` (so the default open
  file, the first match and the field's Enter follow tree order in tree mode).
  The filter takes `useFoldHidden(kind, scope, entity)` as `defaultHidden`
  (with no pick, layout carry or query, on a settled list, the default opens
  the first file the kept folds leave showing, or the first file if all are
  hidden; a fold pins the open file first, so folding never moves it;
  `useFileListTree` throws in development builds when the fold identity it
  carries is missing or is not its own kind, scope and entity), and the
  consumer calls `useFileListTree` right after the filter (or, when a host
  builds the filter, in the child that receives it), above every early return
  (`src/components/use-file-list-tree.ts`). The consumer renders the rows
  through `FileTreeRows`, its path cell in `FileRowPath`
  (`src/components/file-tree-rows.tsx`), puts only `tree.onKeyDown` where
  `listKeyboardNav` was, and hands `<DetailRail filter>` `tree.rail`
  (`DetailRailFilterStatus` keeps `filter.rail`). The mode is the one
  `fileListViewMode` setting, written only by `useToggleFileListViewMode`. Tree
  keys act on the FOCUSED row, never a cursor. Folds live in `useFileTreeStore`,
  keyed `fileTreeKey(kind, scope)` and stamped with the entity, so a drill-in
  and its way back keep their own folds and another entity of the same kind
  resets them. A flip the rail issued while it held focus arms a token that its
  landing effect consumes in the flipped commit (the removal rescue stands down
  meanwhile); no "last rendered mode" ref, which an `<Activity>` show would
  replay. A focused row the flip's re-order moves keeps its focus (React's
  commit restores it), and the landing scrolls it into view. `treeArrowStep`,
  the folder label, the indent and the folder row's class and content are shared
  with the Changes list through `src/lib/path-tree.ts` and
  `src/components/path-tree-folder-row.tsx`; a file row's content is not:
  `FileRowPath` mirrors `FileRow`'s tree spelling
  (`src/features/repository/FileRow.tsx`).
- Avatars: vendored `Avatar`/`AvatarImage`/`AvatarFallback` (canonical:
  `AuthorAvatar` in `src/features/conversations/Thread.tsx`) — never
  hand-rolled `<img>`/background divs. Biome-ignore comments use `/*`, not `/**`.
- A surface that draws a user's picture on a fixed dark or light background
  puts its own backing behind the see-through parts, or a picture in that color
  vanishes there. The full-size viewer's gray squares (`SQUARES` in
  `src/components/image-lightbox.tsx`) and the Difference view's
  `DIFFERENCE_BACKING` (`src/features/diff/image-views.tsx`) are the references.
- Shared-ContextMenu suppression for non-target right-clicks goes through
  `suppressContextMenu` (`src/lib/context-menu.ts`) — `preventDefault` alone
  still opens Base UI's menu as an empty popup. A surface that opens such a
  menu from the keyboard by sending its own `contextmenu` (the Menu key,
  Shift+F10) calls `openContextMenuFromKey` in the same module, the one
  place that builds that event, anchored `MENU_KEY_ANCHOR_INSET_PX` inside
  the row (`scripts/context-menu-key-opener.test.mjs` fails a second
  copy); each surface keeps its own row lookup. A keydown that opens an
  app menu for the Menu key arms `useMenuKeyFollowUpCanceller`
  (`src/lib/menu-key-follow-up.ts`) right after its own dispatch, so
  WebView2's trusted follow-up `contextmenu` can't stack the native menu
  over it.
- CI copy comes from `src/features/actions/status.tsx`, never hand-spelled: the
  provider's noun via `ciRunNoun` (labels and toasts derive from it, so no
  surface says "run" beside another's "pipeline"), the gitlab-or-bitbucket test
  via `isPipelineProvider`, and the re-run offers, titles, and cancel wording
  via `rerunOffers`/`RERUN_TITLES`/`cancelLabel` — shared so the runs list and
  the run detail view can't drift.
- Per-repo/per-item labels name the DETECTED provider ("View on GitLab"),
  derived from the item's own host, which is persisted on `RecentRepo` so the
  first frame is right; unrecognized hosts label as GitHub; the static
  command-palette registry entry is the one sanctioned combined label.
- Header meta fields (the PR header's label/value grid: labels, assignees,
  projects, reviewers) render through `MetaValueCell` / `MetaFieldLabel`
  (`src/components/meta-field-cells.tsx`) — never a hand-rolled `role="group"`
  value cell or a re-spelled empty-dash placeholder. A forge user inside one of
  those cells is a `UserChip` from the same module — never a hand-rolled
  avatar + truncating-label span — and any chip that shares a value cell with
  another but keeps its own markup wears the `USER_CHIP_CLASS` box. The
  pickers emit those two cells only under their `cells` prop; unset, each still
  renders its own inline trigger+chips row. Scope is that grid alone:
  `MrTimeTracking` (GitLab-only) deliberately keeps its own full-width row below
  it, and form-dialog field groups (CreatePrDialog / CreateIssueDialog's `Label`
  + `aria-labelledby` wrappers) are a richer separate pattern this rule doesn't
  govern.
- A dialog whose search input sits over a filtered list pins to the top inset
  through `PINNED_DIALOG_CLASS` (`src/features/shortcuts/palette-dialog.ts`), so
  a filter moves only the bottom edge and the input never shifts under typing.
  The caller adds its own width and lets the list be the member that shrinks
  (`min-h-* flex-1`); `scripts/palette-dialog.test.mjs` covers the adopters.
- A long-form description box (an issue, pull request, discussion, Jira issue,
  project draft or status update body) passes `longForm` to `MarkdownField` /
  `MarkdownEditor`, whose cap is `LONG_FORM_MAX_H`
  (`src/components/long-form-size.ts`); another long-form box imports that
  value, never a hand-written `max-h` (the merge dialog's plain-text box has
  its own constant there, below). A dialog hosting one wires
  `useExpandableEditor(open)` (`src/components/use-expandable-editor.ts`):
  `contentClass` on its DialogContent (both states: it carries
  `transition-none`), `bodyClass` on its scroll body, `composeKeyDown` around
  its existing DialogContent keydown handler, and `editor` as the field's
  `expand` (`scripts/expandable-editor-adopters.test.mjs` checks, per hook
  call, that each use is present on the result: a member read for the two
  classes, `composeKeyDown` on a `<DialogContent` tag, `editor` only as
  `expand={…}`, the argument `open`; it targets accidental omissions, not
  where `contentClass` lands). `composeKeyDown` runs the dialog's handler first,
  and a key that handler prevents is never the chord's, so the dialog's own
  keys (mod+enter submit) win over a rebinding. Its optional second argument
  `skip` hands keys to a popup that owns them: a key it accepts reaches
  neither the dialog's handler nor the chord, and the event is left
  untouched (the label picker's `fromLabelPicker`). Both dialog-local chords
  (Expand and `useGenerateChord`) decline any key a control inside the dialog
  already prevented (a chip's arrows, an option's Enter, a formatting chord,
  a Base UI checkbox's Space held with any modifier, a disabled Base
  UI tab or menu item), except a chord a control yields through
  `data-yields-chord` (`preventedByControl` and `YIELDS_CHORD_ATTR`,
  `src/lib/hotkeys/binding.ts`); a held button never prevents a chord. A
  `CodeEditor` that should give Generate its chord takes `yieldChord`: the
  hook's `chord` while Generate's `enabled` holds, else null, as the Task
  dialog's script box does (`chord` is the binding whenever Generate is
  bound, owns it and has a `run`, a hidden or idle generator included);
  every other CodeEditor keeps CodeMirror's full keymaps.
  The `toggle-editor-expand` chord is that dialog-local matcher on the
  registry's effective binding and deliberately has no `useHotkeyAction`
  handler: the palette lists only registered handlers, and an open modal
  blocks the palette anyway. The expand state resets on the open edge during
  render (`wasOpen`), not through `useSeedOnOpen`: an effect reset paints one
  expanded frame, and an `<Activity>` show leaves `open` unchanged, so it
  never resets.

  `bodyClass` makes the body a flex column in both states and, collapsed,
  keeps every other child from shrinking: a `longForm` field given `expand`
  renders its wrapper and editor root with `display: contents` while
  collapsed (`MarkdownEditor`'s `fit`), so the textarea or Preview is the
  body's one shrinkable item and gives up its height first, down to its
  `min-h-24` floor; only past that floor does the body scroll the later
  fields out of view. That needs the field to be a direct child of the
  scroll body, the body to space its children with `space-y-4` (the field
  restates it as its next sibling's `mt-4`), and nothing to read the editor
  root's geometry. Flex-column wrappers can't do this: `min-height: auto`
  takes the draft's height, and `min-h-0` loses the floor (the box paints
  over the next field). The adopters script pins the `bodyClass` read, each
  body's `space-y-4`, `min-h-0 flex-1` and scroller as arguments its class
  call always applies, the field's `longForm`, and that nothing but
  `form.AppField` sits between the body and the field. Under `fit`, when the
  focused box shrinks, a caret keeper keeps the caret line in view
  (`scrollTopShowingCaret`, `src/components/long-form-size.ts`) only if the
  user's last act in the box was a caret one (a key, an edit, a press in the
  text that moved the selection), never after a scroll (the wheel, a
  scrollbar press, a press that only scrolled); a press that moved the
  selection is a caret act whenever it is read (a shrink mid-press or its
  release), and one that moved neither keeps the act before it. A value set
  under the press (a generated draft) is no evidence of it: the commit that
  sets it re-bases the press, so only later moves count. Other pointers'
  releases are ignored; the press ends at its own release (its scroll read
  then and never after, since a layout clamp in the gap is no thumb drag; a
  selection move after it, such as the browser's own selection change a task
  later, still counts, whether a shrink in that gap or the task reads it), at
  its cancel (a view act: the browser took the gesture over), or at a later
  key other than a bare modifier, an edit, a wheel or a press. It measures the
  line once per shrink.

  A dialog whose box is plain text joins the script's second roster,
  `PLAIN_TEXT_ADOPTERS` (the merge dialog, `src/features/pulls/MergePrDialog.tsx`):
  every rule the script checks but the field's placement holds for it, and in
  place of that it renders `SearchableTextarea` (see *Find in page*) capped by
  `MERGE_MESSAGE_MAX_H`, and no Markdown field. Only that roster may pass the
  hook's second argument, `available` (default true): false while the dialog
  shows no editor, when both classes and the button read as collapsed and the
  chord is left alone, while the user's choice is kept for the editor's return.
  `MERGE_MESSAGE_MAX_H` (`long-form-size.ts`) is not `LONG_FORM_MAX_H` because
  60vh would push the delete option out of view in a destructive confirm, and
  `fit` can't prevent that here: the box is not a direct child of the scroll
  body. Its three caps (one message listed, one open of two, both open) are
  instead what the measured rest of the dialog leaves of its 85vh, never under
  8rem; a change to the dialog's fixed rows re-measures the sums in its comment.
  While the find bar is open, its height (`MERGE_FIND_ROW`, same file) comes
  off after that floor, so opening it adds no outer scrollbar until a box
  reaches its own `min-h-24`: a change to the bar's height or to
  `FIND_BAR_GAP` re-measures it, and no jsdom test can.
- A popup that renders a `<Markdown>` body directly (a vendored
  `DialogContent`, `SheetContent` or `PopoverContent`, or a raw Base UI
  Dialog, AlertDialog or Popover `.Popup`, in the same file) names its
  `initialFocus`, so opening it never lands on a link in the body and a
  reflexive Enter can't follow one: a dismiss button (What's new), the body's
  scroll viewport (the automation result), or the popup itself (a draft's
  notes). `scripts/markdown-popup-initial-focus.test.mjs` pins the hosts; its
  header lists what it can't see (a body reached through another component).
  The body's preview card ignores a focus that a popup's own focus management
  puts on an anchor (its opening focus, a focus return): `onFocusCapture` in
  `src/components/markdown/markdown.tsx` opens the card only for a move from
  inside the same popup or from a Base UI focus guard (a Tab wrap), or for a
  focus nested inside a guard's own focus dispatch (a Tab or VoiceOver's
  cursor reaching a popover trigger's guard), since that guard unmounts before
  it focuses onward and the focus lands with no `relatedTarget`.

**Layout gotchas.** `DialogContent` is a grid — truncating flex content needs
`min-w-0` on the grid item; cap tall dialogs at `max-h-[85vh]`. A Dialog/Sheet
title that can reach the close button (dynamic children, `truncate`, or static
text of >=40 chars) carries `pr-8` on the title or its first-row container;
`showCloseButton={false}` exempts — the `dialog-title-inset` suite in
`pnpm run checks` is the ratchet. Link-styled clickables add `cursor-pointer`
at the call site (vendored Button sets none).
Main-side panels (children of RepositoryView's `<main>`, a display:block host) root
with `flex h-full min-h-0 flex-col` — `flex-1` is inert there, and the panel's
natural height document-scrolls the whole tab, chrome included (#261's
InsightsBoard was the outlier; every other main-side panel already complies).
An element or component root that takes its parent's whole height (`h-full`)
beside in-flow siblings in a flex column carries `min-h-0` (`flex-1 min-h-0` to
take the rest), or sits alone in a `min-h-0 flex-1` box: without it the item
can't shrink below its content, so tall content pushes it past the column and
the app root's `overflow-clip` cuts it off with no scrollbar; the ratchet is
`scripts/flex-column-rigid-fill.test.mjs`, whose header lists what it can't see.
Tailwind animation overrides need the `!` important modifier — tw-merge doesn't
dedupe the animate group, so `animate-none` vs an existing `animate-in` is a
build-order lottery (tailwind-merge 3.6.0; in-repo: `data-open:animate-none!`).
A scroller holding a Checkbox, Radio or Switch anywhere keeps at least
8px of bottom padding, since their hit area overhangs 8px: `DIALOG_SCROLL` /
`DIALOG_SCROLL_X_HIDDEN` carry `pb-2 -mb-2`, a call site never overrides that
padding (a stretched flex-row scroller takes `mb-0`), and other scrollers pad
themselves; the ratchet is `scripts/scroller-toggle-bleed.test.mjs`, whose
header lists what it can't see.
A `ScrollArea` in a `flex flex-col` DialogContent capped by `max-h-*` alone
takes `DIALOG_SCROLL_AREA_FILL` (same module) as its whole className or the
first argument of a single `cn()` call (the fill shrinks only in a flex column,
so a capped dialog without both classes flags even with it): the vendored
viewport's `size-full` never resolves against an indefinite height, so without
it the body spills past the dialog and nothing scrolls (`overflow-hidden` only
clips it); the Fill and fillColumn arms of
`scripts/popup-scroller-containment.test.mjs` are the ratchet.
An `sr-only` copy is `position: absolute`, so in a body-portaled popup it escapes
a scroller that isn't positioned and grows the document (a window scrollbar over
empty space): a scroller inside a popup carries `relative`, and every
`ScrollArea` carries a call-site `overflow-hidden` or `overflow-clip` or an
allowlist row with its reason. A clipped root cuts the viewport's outset focus
ring (WebKit has no `overflow-clip-margin`), so RepoList draws an inset outline;
the ratchet is `scripts/popup-scroller-containment.test.mjs`.
A control folded away at a container or media breakpoint stays in flow: never
switch a flex child between `absolute` and `static` there. WebKit on macOS
(measured on Safari 18.3) keeps the flex parent at its old content width when the
child returns, so its siblings run off the edge; Chromium and WebKitGTK 2.54.3
lay it out right, so look at a new fold on a Mac before merging. Fold it to zero
size and take back the row's gap (`invisible -me-1.5 flex size-0 overflow-hidden`
in a `gap-1.5` row), then undo each at the breakpoint; the diff header's language
picker (`DiffSurface.tsx`) is the reference, and `expectStaysInFlow`
(`src/test/narrow-layout.ts`) pins a wrapper. A button label that folds to
`sr-only` beside a short visible copy is fine: it passed the same Safari test.
Test scroll and focus rules in WebKit too, at 85%, 90%, 110% and 125% zoom: it
cuts scroll positions to whole pixels under zoom and has no scroll anchoring, so
jsdom and Chromium pass code that moves the reader's place on macOS.
An element never answers its own container query, so a named container that folds
its own gap or padding does it on an inner row (`RepoHeader.tsx`).
Text beside buttons in a wrapping row takes a minimum width, and the buttons sit
in one box so they wrap together: `flex-1 basis-0` with `min-w-0` shrinks to
nothing before the row ever wraps (`STRIP_LINE_CLASS` and `STRIP_ACTIONS_CLASS`
in `PrMergeabilityBanner.tsx` are the reference).
Check a fold at every width between its breakpoints, not only at the smallest
window, with the longest name, path and branch and every optional button showing:
a breakpoint that gives room back too early overflows above a minimum that fits.

**State & rendering gotchas.**
- `<Activity>`-hidden subtrees still render but hold no query observers, so
  they fetch nothing while hidden; the re-show refetches anything past its
  staleTime. Keep a heavy query's `enabled` gated on the active tab as a
  backstop; gate agent-surface notifications on the tab being watched.
- **Polls keep running while the window is unfocused** (owner ruling: the user
  works in an editor with GitDesktop on another screen): never pause a poll on
  blur, cut each poll's cost instead; a minimized-only pause is an open owner
  call.
- **CI run polling** (run lists, run details, PR rollups) takes its cadence
  from `src/lib/github/run-poll.ts` (a run-age ladder that `waiting` runs ride
  like any active run, and a list rule congruent with `notifyPollInterval`),
  never a flat per-run interval; the branch badge's `useLatestRun` and the run
  notifier keep their own cadence. GitHub PR rollups watch runs through one
  head-sha list poll plus jobs reads only while the rollup is open
  (`useHeadRuns` / `useRunJobs`). While open, the bounded re-check in
  `src/features/pulls/check-recheck.ts` covers a check still pending over a
  finished row. Keyed on the check's attempt (the run's full job-id set),
  never the row, it reads the head list on first sight, re-reads it with the
  PR's checks at 15/30/60 s, then parks. A row seen executing pauses it and
  its next finish starts one fresh episode; collapsing the rollup or hiding
  its tab pauses it without resolving it.
- Never keep content hidden until an image's `onLoad` without a time limit: an
  `<img>` that mounts or changes `src` in a hidden `<Activity>` tab can lose
  that event for good when its bytes are cached, and the content stays blank.
  The image panes (`src/features/diff/ImageDiff.tsx`) send the `src` again when
  a complete image hasn't reported, and show the pair after `REVEAL_LIMIT_MS`
  either way.
- Open-TRANSITION resets ride `useSeedOnOpen` (`src/lib/use-seed-on-open.ts`) —
  a bare `useEffect(() => { if (open) seed(); }, [open])` re-fires when a hidden
  `<Activity>` tab re-mounts its effects on show, wiping the user's draft. The
  carve-out: data-arrival seeds (`[open, thatQuery.data]`) and `onOpenChange`
  seeds stay bare, and each must be idempotent — never stomping a user's pick.
  The `seed-effect-on-open` guard allowlists the recorded ones.
- Mount a dialog whose success path switches tabs once in `RepositoryView`,
  outside the tab panels, and open it through the ui store
  (`CreateLocalPrDialog` is the reference): in a tab panel the switch hides
  its host, so its close waits until that tab is shown again.
- A tab that isn't Pull requests or Compare opens the forge create dialog with
  `openForgePrCreate(seed)` (ui store), which `ForgePrCreateHost`
  (`src/features/pulls/CreatePrDialog.tsx`, mounted once in `RepositoryView`)
  shows over it; the local one's twin, which leaves the user where they are, is
  `openLocalPrCreate({ …, stays: true })`. Those two openings keep one dialog
  per repository and branch (`src/features/pulls/create-mounts.ts`), since a
  dialog's form is the only place its draft lives; a closed one goes once an
  opening would keep nothing of it. Every other local opener shares one dialog.
  Both return focus to the element that had it, or, once that one is gone, to
  the first rendered `data-create-pr-return` (`use-create-pr-return.ts`), so a
  page whose opener goes away marks its landing and lands nothing itself. From a
  menu item, await `waitClosed()` before the open.
- A create dialog whose form a reopen can reseed while its create runs holds
  through `useDraftCreateHold` (`src/lib/use-draft-create-hold.ts`): form-core
  keeps ONE `isSubmitting` per form, which a reseed clears and an older draft's
  settle clears again under a newer draft's create. The hook owns the draft
  generation (`nextDraft` where the form takes another draft, `begin`/`end`
  around the submit, `holds` at the settle); every submit path asks
  `isRunning()`, and the dialog's `form.SubmitButton` takes `disabled` and
  `pending` from `running`. A dialog whose duplicate guard lives where a reset
  can't clear it (a store lane, a mutation-cache read) takes an allowlist entry
  in the `draft-create-hold` guard instead.
- Zustand + view transitions: navigators (`openRepo`, `openPr`, `closeRepo`,
  `openSettings`, …) apply their set through `startViewTransition`, which runs
  it in a later task wherever the View Transitions API is available (at once
  only under reduced motion or without the API). The repo-view navigators
  (`openRepo`, `openPr`, `openIssue`, `openRun`, `openAgentTab`, `openRepoView`)
  crossfade only when the top-level view changes and otherwise skip the
  animation (`{ animate: false }`), still applying after any pending
  transition's update; the screen navigators always crossfade. A plain `set()`
  right after a navigator can be clobbered by that later apply — navigate in
  ONE atomic action. A side effect that must count only when a navigation
  LANDS (a read-mark, an analytics event) rides the navigator's `onApplied`,
  run inside the transition callback after the landing's set: `openPr`,
  `openRun`, `openAgentTab` and `openRepoView` skip it on a stillValid-refused
  landing and on a cross-repo landing superseded during its warm-up, and
  `openAgentTab` and `openRepoView`'s named tab skip it on a landing
  redirected to the first shown tab (`openIssue` takes none). Those five
  navigators' cross-repo arms hold on that warm-up, so they apply up to its
  budget (250 ms) after the request, or up to `RETARGET_LOOKUP_BOUND_MS`
  (1000 ms) when the warm-up also plans a tab re-point (`claimWarmRepoShell`;
  see "Held repo navigation").
  `openRepo` applies every call that reaches its callback (a skipped view
  transition still runs its update) unless the caller's `stillValid` refuses
  it there, so its callers gate with `claimRepoOpen`/`repoOpenWatermark`
  before calling. `onApplied` itself never bumps the epoch.
- Navigators that can leave Settings open with
  `if (interceptSettingsLeave(() => get().<self>(<original args>))) return;`
  ahead of their own epoch bump: the intercept bumps for the request and hands
  the move to Settings' leave guard (registered while anything is unsaved or a
  save is writing), which asks, holds the move until the write lands, or lets
  it go; the resume re-invokes the navigator with its original arguments.
  System landings escape only via `bypassLeaveGuard: true` (`openRepo`) or
  `closeRepoUnguarded`. The exempt navigators and both escapes are pinned by
  `scripts/settings-leave-guard.test.mjs`.
- Opening a repo the user picked goes through `useOpenRecordedRepo`
  (`src/features/repository/useOpenRepoByPath.ts`): it warms the repo's
  shell reads (`warmRepoShell`, a 250 ms budget on cold keys), records it in
  recents, and switches only if no newer open or navigation arrived — never
  a hand-rolled `addRecent` → `openRepo`. When the departing repository
  has or may have a tab and the target has none it knows of (and is
  another folder), it also plans that tab's re-point (`planRetarget`
  in `src/lib/repo-tabs/store.ts`) and waits for that lookup up to
  `RETARGET_LOOKUP_BOUND_MS`; a tab pick or new-tab open passes `tab: "pick"`,
  plans nothing, and never re-points a tab. A caller whose own awaits are part
  of the request claims first (`claimRepoOpen`); one whose pre-open await
  may end in something other than an open (BranchSwitcher's worktree lookups)
  takes `repoOpenWatermark()` and yields to a newer open instead. The known
  bypasses hold on the same warm-up: RepoDialogs' failure reopen and a worktree
  promote's landing call `openRepo` after awaiting `claimWarmRepoShell`
  (ui.ts), `useOpenWorktree` warms without recording, and the store navigators'
  cross-repo arms (notification, My work and board-card jumps) hold through
  the same `claimWarmRepoShell`, which wraps the provider `useOpenRepoByPath`
  registers (`registerRepoShellWarmup`). Its claim also waits for a tab
  re-point lookup when it plans one; the two direct `openRepo` sites hand that
  plan to no landing, so they never re-point a tab.
  The reads that paint the repo view stay cached `REPO_SHELL_GC_TIME`
  (`src/lib/query-cache-times.ts`) through curated `<thing>Options` factories:
  the local ones are spread by their hook and the warm-up, the network-backed
  ones (`publishTargetsOptions`, `latestRunOptions`) by their hook only. A
  warmed read nothing on the first paint shows warms unheld (`into: []`), so
  it never spends the budget: `remoteBranchesOptions` and `branchesOptions`
  (the closed branch menu's Remote group and its local list). The shell
  factories without a window of their own carry `REPO_SHELL_WARM_STALE_MS`
  (src/lib/query-cache-times.ts), so the mount right after a warm-up serves the
  prefetched answer instead of respawning git; an observer that must re-check
  on open (PromoteWorktreeDialog's status and op-state preconditions) passes
  `staleTime: 0` explicitly. BranchSwitcher still prefetches remote branches
  once per repo for a same-repo remount from a non-repo view, and its hook
  stays open-gated. Never a `["repo"]` prefix default (it would catch the
  notification baselines).
- React Compiler already memoizes call results — don't add `useMemo` for perf
  reflexively (~40% false-positive rate); render reads of mutable module
  state go stale under it.
- Never read the clock in render — live times ride the shared 30s ticker:
  `<RelativeTime>` / `<ElapsedTime>`, `useRelativeNow()` for composed
  strings, `formatDurationBetween` for finished spans
  (`src/components/relative-time.tsx`, `src/components/elapsed-time.tsx`,
  `src/lib/time.ts`).
- Feed/timeline children mixing entity types prefix React keys per slot
  (`comment-${id}`, `event-${id}`) — bare cross-type ids collide and React
  keeps the earlier duplicate's DOM alive.
- Queries with identity axes beyond the repo (entity id, lens, state) keep
  previous data via `keepPreviousDataForKeyAxes`
  (`src/lib/git/queries/core.ts`), and callers gate derived UI on
  `!isPlaceholderData` — a disabled query still renders its placeholder.
- The remote PR and issue list hooks file a SAME-state placeholder through
  `filterPlaceholderRows` (another tab's page passes whole; a non-empty one
  that files down to nothing serves none), and `remoteStateMatches`
  (`src/lib/remote-state-filter.ts`) is the one predicate that files a remote
  row into the Open or Closed tab (`scripts/remote-row-state-wiring.test.mjs`
  pins the sites).
- Virtualized lists: a variable-height first row races `measureElement` —
  mount the virtualizer in a child gated on data (`docs/list-virtualization.md`).
- Multi-toggle settings batch behind a Save/Discard bar (draft + dirty), not
  per-toggle auto-save; a single discrete select may apply-on-change.
- A stored note/verdict that DESCRIBES form-draft values carries the draft
  signature it was produced under — never clear-at-every-writer: the footer's
  Discard `form.reset()`s from outside the section, which no in-file clear can
  reach. An advisory NOTICE is retired — state cleared — on the first mismatch,
  so a draft returning to that signature can't resurrect a dismissed one (`note`
  in KeyboardSection, `warn` in AllowedHostsField); a VERDICT stays render-gated
  (`testConfig` in AiProviderSection), being valid again on return. Imperative
  clears only for validity axes the signature can't see (typed input).
- Repo-content config features (FUNDING.yml, CODEOWNERS, …) scaffold the
  local file for the user to commit — never write repo content via an API.
- A mutation whose host can unmount mid-flight (a dialog closable by Esc / ✕ /
  backdrop, a keyed remount) rides `await mutateAsync` continuations, never
  `.mutate(vars, { onSuccess, onError })` — react-query drops per-call
  callbacks when the observer unmounts, so the toast, navigation, or cleanup
  that lived in them silently never runs. The house idiom is `form.ts`'s
  awaited-submit convention (`SquashDialog` in
  `src/features/history/RewriteDialogs.tsx` is the reference).
- An awaited continuation that writes GLOBAL selection/navigation state
  (`selectIssue` / `selectTag` / `selectDiscussion`, `setRepoTab`,
  `setCommitDraft`) guards on the live `repoPath` — and the live entity, for
  deselects — read via `useUiStore.getState()` after the await: mutateAsync
  continuations outlive Activity hides AND unmounts, so an unguarded write
  retargets whatever repo/entity the user switched to (reference:
  `deselectIfStillHere` in `src/features/issues/RemoteIssueView.tsx`). Toasts
  stay unconditional — the operation happened regardless.
- `interactionEpoch` bumps belong to the user's request, synchronously (the
  store contract on `UiState.interactionEpoch`): a late bump retires whatever
  newer action is pending, a repo open included. Automatic corrections and
  prunes write through setters that never bump (`clearSelectedFile`,
  `advanceSelectedFile`, `clearSelectedCommit`, `landSelectedCommit`,
  `updateCommitPicks`, `defaultCompareBranch` and `clearRemoteSelections`), and a
  navigator's `beforeSelect` never bumps (`noteUserInteraction` is a no-op
  there; the navigator already counted the gesture). A continuation that would
  bump after its await bumps at its request instead, re-checks the epoch and
  live repo after the await, and lands through a non-bumping write
  (`useAmendCommit` + `landAmend` is the reference); the guarded post-await
  writes in the bullet above still bump late, a tracked follow-up. The store's
  one sanctioned late bump: a held cross-repo navigator's settle-time Settings
  re-check, up to the warm-up budget after the request and only while Settings'
  leave guard is registered (it asks about unsaved edits, or holds the move
  while a save is writing). Review-enforced, not guarded: a regex over effect
  and continuation bodies would fail open.
- A follow-up that needs the DOM from a state flip (focus a just-revealed
  input, re-pin a grown scroll region) never rides a bare
  `requestAnimationFrame` from the event handler: when the state lives in
  react-query, the notify-batched re-render can land AFTER that rAF, so the
  callback hits a still-hidden node and silently no-ops. Arm a pending ref and
  consume it in a `useLayoutEffect` keyed on the flipped state's commit; an rAF
  belongs inside that effect only to outlast Base UI's close-time focus-return.
  A new one-frame focus claim after a state flip's commit goes through
  `useFocusHandoff` (`src/lib/focus-handoff.ts`), which is that idiom: `arm` in
  the handler, `commit` in the layout effect. It counts pointer presses and
  fresh non-modifier keys from the arm and leaves focus alone when one came
  and focus is not lost; a refused write's restore arms with `"restore"`, so
  gestures made before the failure still count. The sidebar toggle
  (`RepositoryView`) and `CommentComposer` are the adopters; existing frame
  claims elsewhere are not yet adopted (for example
  `src/features/diff/use-hidden-trigger-focus.ts` and
  `src/components/mention-autocomplete.tsx`).
- A mode swap that unmounts the control holding focus (a toolbar cluster
  swapping its controls) drops focus to `<body>` on the PALETTE route — the
  palette closes-then-dispatches, so its focus-restore lands on the
  about-to-unmount control. Rescue via `useFocusOnControlsSwap`
  (`src/features/diff/use-hidden-trigger-focus.ts`): change-only by design so
  a mount never steals focus; its sibling `useHiddenTriggerFocus` owns the
  container-query-hidden-trigger close arm. A target that is a composite item
  the swap's own commit mounts (a Base UI `TabsList` trigger) passes
  `{ afterCommit: true }`, landing a microtask later, since one focused inside
  that commit takes no roving index. Never a hand-rolled focus effect.
- A dialog whose controls can go natively `disabled` while focused (a picker
  or Generate held by a pending read) calls `useLandStrandedFocus(landId)`
  (`src/features/pulls/use-land-stranded-focus.ts`): the element `landId`
  names (Title in the create dialogs) takes focus before the browser blurs the
  dead control to `<body>`. It acts only inside the open popup (`data-open`)
  holding `landId`, and leaves a reasoned `aria-disabled` hold focused, since
  that doesn't match `:disabled`. Pinned by
  `src/test/land-stranded-focus.test.tsx`.
- Whether focus is lost is `focusIsLost()` (`src/lib/focus-lost.ts`): on
  `<body>`, on nothing, on a detached node, or on an element that isn't
  rendered. The last is the `<Activity>` reveal: the commit that shows a tab
  hides the old one while focus still sits on its control, which a body-only
  test misses. Every LANDING reads it: `RemoteIssueView`, `RemotePrView` and
  `DiscussionView` on mount and show, and ConversationListPanel when its
  detail closes, fed `detailKeyOf` of RepositoryView's deferred selection
  (the one the pane renders from, never a deferral of the list's own). A
  frame rescue that runs while its view stays mounted may keep the body-only
  test. A landing still only TAKES lost focus, never moves it off a visible
  element; the one visible element that counts as lost is the shared focus
  rescue's landing on a detail view's host (Detail column reset, below),
  which a later landing may take over.

## Seam idioms (the spec template's "Idioms at this seam" field reads this list)

Wiring a NEW call site onto one of these surfaces means the governing idiom
applies — cite it in the spec or record "none applies"; the canonical site is
one grep away on the named symbol. Grows via Conventions-sync.

- **Sidebar tabs** — `src/lib/sidebar-tabs.ts` is the one catalog of
  repository sidebar tabs and the one slot rule. A new `RepoTab` joins five
  maps, each total over the union: its catalog (`CATALOG`, a mapped type),
  its group in `SIDEBAR_TAB_GROUPS` (same file; `tsc -b` fails on a tab in no
  group), `SIDEBAR_TAB_ICON` (`src/features/repository/sidebar-tab-icons.ts`),
  `REPO_TAB_KEYS` (`src/lib/stores/ui.ts`) and `NAV_SELECTION_FIELDS`
  (`src/lib/stores/nav-history.ts`). The open Top row, its More menu and the
  landing read `shownSidebarTabs`, never a local list. The full tab bar
  (`SidebarTabBar`: collapsed in either position, and the Side position)
  reads `sidebarBarRows` over the SAVED triple and the hidden set, so it
  draws no AI-off stand-in, and its collapsed pinned-tab rule reads the same
  rows' `pinned`. The Appearance pickers read the SAVED triple and the catalog
  (`SIDEBAR_TAB_DEFS` less `hiddenSidebarTabs`), never `shownSidebarTabs`: a
  picker bound to the shown triple would write the AI-off stand-in over a
  saved Agent.
- **Hotkey dispatch: who answers a key** — every route that is not a press on
  a visible control (the window listener, a palette pick, the macOS menu, the
  mouse side buttons) calls `dispatchShortcut`
  (`src/lib/hotkeys/dispatch-shortcut.ts`); a control's own press calls raw
  `dispatchAction`. Under any open, rendered modal (dialog, sheet, drawer,
  confirm prompt) `dispatchShortcut` reaches only registrations made inside the
  topmost modal's content (app zoom excepted), so a dialog's own shortcuts
  register from inside its `DialogContent` / `SheetContent`, whose
  `PanelPortalReset` gives `useHotkeyAction` its modal scope; an owner
  that would register from its body behind an open-state gate renders
  `<HotkeyAction>` (`src/lib/hotkeys/HotkeyAction.tsx`) inside the content
  instead (CommitDialog is the reference; T1 in
  `scripts/hotkey-registry.test.mjs` is the tripwire, and T2 there fails a
  `keepMounted` dialog outside the vendored primitives, whose mounted scope
  would outrank the dialog actually open). A drawer opens no scope, so under
  one every entry but app zoom is inert, its own included. Precedence is a tier
  per entry: an app-level fallback takes `tier: "fallback"` (AppCreateHotkeys,
  RepositoryView's create-issue pair), a popup's content takes `tier: "popup"`
  (RepoList), and an entry without `tier` is a surface. The highest tier among
  enabled entries answers (popup, then surface, then fallback); registration
  order decides only inside one tier, where the newest wins: among entries
  registered in one commit a later sibling, or a parent over its children,
  and after that whatever registered last (a later mount, a tab shown again,
  an `enabled` flip) (`scripts/app-create-hotkeys-mount.test.mjs` pins the
  tiers). A local matcher
  comparing `eventToBinding` against an effective binding swallows only a chord
  its action owns, asked through `useOwnsChord` (the listener's first-holder map,
  from `chordOwners` in binding.ts); the roster in
  `scripts/activation-key-chords.test.mjs` fails a new matcher that skips it.
  The topmost modal is the scope created last, not a DOM lookup, with two
  accepted edges: while a newer dialog plays its exit over an older one, the
  older one's shortcuts stay inert until the newer unmounts, and a tab-panel
  dialog opening by itself after a still-open app-level modal answers though
  that modal paints above it. A route carrying no action id (the native menu's
  File > Open Recent, and a terminal's request, a folder menu's or a GitHub
  link in `useLaunchRequests`) gates on `anyOpenModal()` itself. A
  dialog-local chord handler on a container ignores
  events from a nested modal through `fromOtherModal`
  (`src/lib/hotkeys/open-modal.ts`), because React bubbles synthetic events
  across portals; T3 in `scripts/hotkey-registry.test.mjs` is its tripwire.
  A hard-coded submit chord tests `eventToBinding(e) === "mod+enter"`, never
  `(e.ctrlKey || e.metaKey) && e.key === "Enter"`, which also takes Enter
  with Shift or Alt added (check-banned-patterns fails it).
- **Keydown ownership** — a keydown has one owner, decided in this order, and
  nothing below the owner acts on it or prevents it. First the input method:
  any keydown with `isComposing` or keyCode 229 (`isImeKeydown` in binding.ts,
  which the window listener and `eventToBinding` both check). Then the
  focused control, for a fresh press of the unmodified key it natively means
  (Shift allowed) while no enabled action is bound to that key, or an exact
  `eventToBinding` chord it owns. A text field keeps every key without
  Ctrl/Meta/Alt, bound or not, but the function keys, which type nothing
  (`firesInEditable`; Shift+F10 stays its own, for its menu), and it keeps
  the native editing chords; a typeahead list keeps its bare character keys
  and Space. Every other key bound to an enabled action, and every other key
  carrying Ctrl/Meta/Alt, belongs to the window listener, which consumes a
  fresh press of a registered chord even when nothing runs (bare Space only
  when its action ran). The listener applies the whole order, and
  `eventToBinding` answers null for an input-method key. One exception to
  the order: outside a composition the listener prevents, whatever owns the
  key, what the webview itself would do with bare F7 and, on Windows, with its
  find keys and its reload chords (`isNativeReload` in hotkeys.tsx, by key
  code). A reload drops every unsaved text, so its chords are prevented inside
  a composition too.
  The palette, the shared Markdown editor and its mention list, the projects
  board and table, and Edit History apply the input-method tier; a local IME
  branch also stops propagation, since Base UI's document-level Escape
  dismissal sits above it. The local submit matchers apply the exact-chord
  rule. Older handlers predate it and still break it (text-field Enter
  submits that act with Ctrl or Alt held, the mention list's Enter arm, the
  Escape handlers of full-screen surfaces, the shortcut recorder). The image
  view switcher takes its bare and Shift+arrows even when one is bound to an
  enabled action, on purpose: Settings refuses to record those keys, and
  yielding a bound arrow would leave the press doing nothing in a dialog, where
  app shortcuts are inert.
- **Back/Forward history** — the recorder (the ui store subscriber at the
  end of `src/lib/stores/ui.ts`, whose rules are `recordNavigation` in
  `src/lib/stores/nav-history.ts`) observes committed location changes,
  so no call site pushes: a tab change always adds an entry, a selection
  change only after `markLinkHop()`. A new tab or selection field joins
  `NAV_SELECTION_FIELDS`. A same-tab jump that follows a reference (a `#N`
  link, a linked issue, a badge) calls `markLinkHop()` on the line before its
  select; list browsing never does, since it rewrites the current entry in
  place (a list row's click may mark, its arrow route never: StackSection's
  `followed`). A tab whose place the store can't name registers an anchor
  provider (`registerNavAnchorProvider`) and consumes its return request while
  active, epoch-checked (`useBoardReturn` on Projects is the instance); leaving
  the repo view for an overlay records the current tab's anchor first, since
  the panel unmounts, or hides, under the overlay. A tab whose panel can stop
  rendering is reported through `setNavHiddenTabs`. The history is a list of
  segments, one per stretch of one repository under one lens, and
  `useNavLensSync` re-seeds the current segment alone when the live lens
  differs from the one that segment was recorded under. A repository change
  empties it, unless the landing re-points the departing repository tab or
  restores a tab's saved place (both below), or is a navigator landing
  that passes `carryHistory: true` (the board's card opens, the Activity
  dock's four jumps, and the open from the dock's task row, `openTaskRun`,
  which opens the run's folder): a change of repository or of the same
  repository's lens then starts a new segment, with the departing sidebar
  tab's anchor read at the landing; from under an overlay the departing
  stop is the stored one, its anchor read when the view left. A landing
  that re-points the departing repository tab carries the history as
  well, and the segment it starts is marked `retargeted` (nav-history.ts): a
  Back or Forward over that boundary re-points the tab back through the same
  `planRetarget` / `retabAt` path. Across a marked boundary the walk passes
  over a stop whose repository now has a tab of its own (the tab probe:
  `registerNavTabProbe` in nav-history.ts, registered from ui.ts), and the
  chords' enabled state reads the same walk (`canReachBack` /
  `canReachForward`, through `navReach`), so a trail with nothing
  reachable reads as disabled. Each tab keeps a place while the app is
  open (`src/lib/stores/repo-place.ts`, memory only): a landing that moves
  to another folder saves the departing tab's place and restores the
  arriving tab's (only into the checkout it was saved in, else drops it),
  its trail included, so a tab pick adds no Back stop; a re-point saves and
  restores no place. Instead, the tab's `repointedPlaces` keeps the list
  state (`listFilters`, `findingsLimits`, `listScroll`) of each repository it was
  re-pointed away from (a `PLACE_RESET` field, so it rides the place): only a
  landing that re-pointed adds an entry (`repointedPatch`, after `retabAt`),
  dropping the arriving folder's entry and every repository with no segment
  left in the departing trail (`repointedPlacesAfter`, repo-place.ts), and
  only a Back or Forward that re-points the tab back restores an entry, into
  the folder it was saved in (`repointedPlaceFor`); a forward open onto such
  a repository lands it fresh. Closing the tab of the repository on screen
  parks its `repointedPlaces` (ui.ts); a re-list of that tab (Keep, Add to
  tabs, a rollback, another window's list) while the same visit is on screen
  restores them, and any later one drops them. A new field a repository change
  resets goes in `PLACE_RESET` (kept as a tab's place) or `TRANSIENT_RESET`
  (reset every time), ui.ts; a new `NavSelectionKey` fails `tsc -b` until
  `PLACE_RESET` holds it. A stamped segment left from under an overlay for
  another repository keeps its stamp and its stops up to the current one,
  whatever the live lens; a same-repository hop that lands under that stamp
  after the live lens moved off it rejoins the segment the same way.
  `openPr` and `openIssue` report the state they left from, read before
  `beforeSelect`, on every landing; a landing that stays in its segment and
  is known to stay under the departing segment's lens records from that
  stop and trail, since a selection clear in the callback is no deselect of
  the user's. Every writer that keeps or adds entries returns through the
  module's one normalizer (seeding writes one entry, and the stamp-only
  lens path returns the entries unchanged). Back and Forward restore
  inside a segment in one set and never call a navigator; a step into another
  segment goes through `restoreNav`'s cross-segment arm (ui.ts): into the same
  repository under the other lens it lands with no hold, its set applied through
  `startViewTransition` (a task later, unless motion is reduced or the API is
  missing); into another repository it is a held landing that warms the
  repository shell and validates the target folder beside it, for at most 10 s.
  Two answers each drop every segment of that repository and toast once: gone
  (the backend answers not a directory or not a repository, or answers another
  root) and refused (git answers and the folder cannot be opened: its fatal exit,
  or a working tree it names that is not a directory, whose name ends in a line
  break, or whose path isn't valid Unicode). A check that fails any other way, or
  passes the 10 s, drops nothing, lands nothing and toasts once.
  All three act only while their press is still the current one. When the
  repository's cached remotes list no longer holds `upstream`, a landing on a
  segment stamped upstream applies no lens, drops the restored remote pull
  request or issue, re-seeds that segment as origin and arms no board return.
  When the list loses it under a segment stamped upstream while the stored choice
  is still Upstream, `useNavLensSync` drops the remote selection and re-seeds the
  segment as origin, without waiting for the forge status. `restoreNav` is the
  sixth hold site `scripts/settings-leave-guard.test.mjs` pins, under its own
  `RESTORE_HELPER` constant outside the five held navigators. A mouse side-button
  press a surface spends on something else (cancelling a drag) calls
  `vetoSideButtonNavigation` from its mousedown, so the release doesn't also
  navigate.
- **List state per tab** — a list's filter, search, state tab, picks or
  Load-more depth, and the view toggles kept beside them (the Projects board's
  Show archived cards, the Dependencies card's Direct only, the Insights
  period), live in `UiState.listFilters` (`src/lib/stores/ui.ts`; the Findings
  depth in `findingsLimits`) and are carried per repository tab by the place.
  Not per tab: the Mine, team and review-grouping scope (saved per repository
  on disk, `src/lib/conversation-filters/store.ts`), History's and Actions'
  loaded depth (their infinite queries, in the query cache), list chrome
  (Actions' Show all workflows and section collapse, the code-TODO groups'
  collapse, the Tasks list's Other repositories section) and the Projects
  board picks (project, grouping, view, zoom). Panels read it with
  `useListFilter(repoPath, key)` (`src/lib/stores/list-filters.ts`) or a
  selector, and write it only through the store actions that are stamped with
  the repoPath (`setListFilter`, `patchListFilters`, `toggleListFilterValue`,
  `flipListFilter`, `setPrListState`, `settlePrAlign`, `setIssueListState`,
  `settleIssueAlign`), a flip or toggle computed from the live value, never
  a render-time copy. A new key goes in `ListFilters`, one interface member
  per line, and `DEFAULT_LIST_FILTERS`, with a row in
  `scripts/list-filters-roster.test.mjs` (the roster reads the interface
  line by line and fails on a line it cannot read). A write equal in
  content sets nothing and keeps the stored reference: `sameListValue` compares
  arrays by index, plain objects (prototype `Object.prototype` or null) by
  their enumerable own keys (`Object.keys`), recursively, and anything else by
  `Object.is`, so an object value (`actionsFacets`) rebuilt from the same picks
  counts as equal.
  Scroll offsets live in `UiState.listScroll`, one per sidebar tab (every
  RepoTab but `projects`; an absent key means the top), ride the place and
  `repointedPlaces` beside `listFilters`, and are written only through
  `setListScroll` (stamped with the repoPath, silent on an equal value, never
  an `interactionEpoch` bump). Every sidebar list adopts `useListScroll`
  (`src/lib/stores/list-scroll.ts`), which restores once per sidebar tab,
  repository visit and stay in the repository view, only once the panel
  reports `ready` (rows or a settled answer, never a skeleton or offline arm),
  and records every scroll after that, except one within 1 px of what the
  latest write read back (its echo, a virtualizer's sub-pixel adjustment, or
  an adjustment announced through `expectEcho`). An offset read from the DOM
  (a scroll, a gesture, a new scroller's attach, an arrival) is clamped to the
  scroller's range before it is stored, since WebKit's rubber-band reports one
  past either end; a stored target never is. A restore the browser clamps
  short (rows still arriving) stays pending: it re-applies on a resize of the
  scroller or its content (a child a later commit adds is observed then, and
  its first notification re-applies) and on an `<Activity>` show, never on an
  ordinary commit, until reached, and ends on a user scroll, a gesture, an
  arrival (which records where the list is), a new visit or leaving the
  repository view; the store keeps the target meanwhile. The scroll listener
  runs in the capture phase, so it records the user's move before any
  listener registered on the scroller without capture, a virtualizer's
  included.
  `returning()` is true only in a commit that writes a stored offset (the
  pass, or a show's re-apply), so a selection's reveal in an ordinary commit
  runs and ends the restore. A not-ready arm counts only when the forge probe
  answered, never after a failed probe; an error arm counts only when the list
  error is permanent (`isPermanentListError`, which the panel passes as
  `remoteErrorSettled`), and a Jira section's error arm always counts, since a
  broken Jira link must not hold the list. An open the list didn't make
  passes `arrival`: the pull request and issue aligns (their read gate, owed
  scroll, `arrival`, id test and settle re-read come from `useOpenAlignRead`,
  `useOwedAlignScroll`, `useOwedAlignReveal`, `openAlignNumber` and
  `rereadAfterAlign` in `src/features/conversations/useOpenAlign.ts`;
  `useOpenAlignRead`'s `answered` already waits for a forge answer read
  after the arm, so a list adds no check of its own; a list that gains an
  align adopts them, never a copy of a panel's; the Issues list's Jira arm reads
  its state through a panel-local detail read, by owner ruling (the pull request
  list's merge-state probe is the other panel-local read): it settles on the Jira
  detail at rest, and its timing limits are recorded, not fixed), and an explicit
  commit open (`openCommit`, from Blame or History's own off-branch **Open
  commit**), which arms `pendingCommitReveal` for History's reveal to consume
  through `settleCommitReveal`. The reveal runs even for an unchanged selection,
  since a return restores it, and an armed one waits for the scroller to
  attach, since the rows can mount in the scroller's own commit. The visit
  settles at the top, or a pending restore ends without a write, and the
  align or reveal scrolls to its row when the list holds it; an off-branch
  commit, or a row filtered out or past the loaded pages, leaves the list
  where the arrival put it.
  A user's gesture before the restore keeps the list where it is: a touch, a
  primary-button pointer press or a key without Ctrl, Meta or Alt (AltGr text
  counts), anywhere on the sidebar (`data-repo-sidebar`) but its own tab strip
  (`data-repo-sidebar-tabs`), never a wheel, a bare modifier, CapsLock or Tab
  (a chord or a side button is navigation). The listeners act only while the
  hook's last committed repository is the live one, and the hook re-renders on
  a new visit, so a batched A -> B -> A still settles it. A list that empties
  and refills inside one visit is not restored: a new scroller starts where
  the DOM puts it, and a retained scroller whose restore is still pending gets
  it re-applied when its content grows back. Adopter contracts: a virtualized
  list passes `scrollTo` as its virtualizer's `scrollToOffset` and passes
  `echoingScrollToFn(hookRef)` as its `scrollToFn`, which routes row-measure
  adjustments through `expectEcho`; a reveal effect that consults
  `returning()` lives in the same component, after the hook call; a
  ScrollArea's scroller is read through `scrollAreaViewport`. A new sidebar
  list takes a row in `scripts/list-scroll-roster.test.mjs`.
  A sidebar list with a filter passes `filter` and never scrolls itself on a
  filter change (Changes does, always to the top). A change within a visit shows
  the highlighted row, else the top; a visit's first key is a baseline, so a
  repository switch still restores. From the top, a highlighted row landing
  within ten seconds (`LATE_ROW_MS`) is shown, unless the user pressed in the
  sidebar outside its tab list (any button or plain key but Tab), moved focus
  into the list or scrolled; none ends a move owed. `key` comes from the stored
  choices (Actions' This branch: the resolved name), never the forge status: one
  string, or parts, one to each choice that can be unknown; the rest may share. A
  part not known now (a choice being read, text not asked yet) is null: its first
  value moves nothing; a known one gone null stores the top till it's back. Every
  lens change calls `noteFilterChange`, by `noteLensFlip`. `drawn` is false only
  while another filter's rows are on screen (not a growing Load more page's, nor
  a parked read's); History also until both Search all reads settle, Actions and
  Code TODOs over loading rows. `reveal` answers false while the row is about to
  move: among another filter's rows, ahead of its grouping, a remote row before
  the stored lens and scope are read, a Jira row under a remote page still to
  land, a run before This branch's first status read, and under Actions' section
  pick. A move owed stores the top alone; a hidden tab's change counts on its
  next show. A virtualized list reveals through its virtualizer, others through
  `revealRow`. If its hook host unmounts when nothing matches (History), a parent
  that stays calls `useListFilterMark`. The roster requires `filter`, or an
  `UNFILTERED` reason. A filtered list with no saved offset (dialogs, My work,
  Dependencies) calls `useFilterScroll` below its `useVirtualizer`, keyed on what
  the user set, never what the loaded rows leave of it, except Repository files'
  rule filter (a reload with fewer rules clears it).
  `<RepositoryView>` is one instance across tabs, so a panel `useState` for
  such state leaks into every tab. The user guide hides it instead of
  unmounting it (`KeptRepositoryView`), so a half-written comment survives F1;
  any other screen, and a return to another visit, unmounts it. The header
  mounts anew on the return; the banners and the hoisted dialogs get the same
  `<Activity>` hide as the panels, but their floating UI stays at `<body>`
  (`ScreenPanel` publishes no portal target), so a raw `Popover.Portal` in the
  header needs no container. A poller or sweep that takes a mount for a
  fresh start goes in `RepositoryWatchers`, which the guide unmounts, never in
  `RepositoryView`. A panel tells repository visits apart through
  `UiState.repoVisit`, which every `crossRepoReset` advances, read
  through `useRepoVisitKey(repoPath)` for a remount key or an effect's
  compare, or `useRepoVisitReset(repoPath, reset)`, whose `reset` calls only
  the panel's own setters in the render that first sees a new visit (both in
  `src/lib/stores/repo-visit.ts`); or read as `repoVisit` itself where a value
  is stamped in a handler or compared across renders (HistoryPanel's search
  debounce and CTA stamp, ActionsPanel's focus landing, `useLoadMoreGuard`'s
  Retry). A panel never detects a repository switch by comparing a `repoPath`
  it rendered and holds no `key={repoPath}`, outside one recorded exception
  where a return to the same repository must not count as a new visit
  (`useAiStream`'s cancel): one hidden under `<Activity>` may never render a
  switch away and back. The `rendered-repo-switch` guard in `pnpm run checks`
  fails a `useState` holding `repoPath` and a bare `key={repoPath}` under
  `src/features` and `src/lib`; chrome outside every tab panel, or a recorded
  exception (InsightsBoard's error memory), takes an allowlist entry with its
  reason.
- **Repo-identity keying** — per-repo state keys on the repo IDENTITY
  (`useRepoIdentity` / the shared `--git-common-dir` resolver), never a raw
  checkout path; a raw-path key diverges across worktrees of one repo. The
  GUI and the MCP server share one Rust resolver,
  `git::repo::repo_identity`. A store file that both TypeScript and Rust
  write needs a cross-side check of its layout: each side's own tests
  round-trip only itself.
- **Per-repo state outside `ui.ts`** — a separate Zustand store either keys
  its state by repository or clears it itself, in a `useUiStore.subscribe`
  that fires when `repoPath` changes (`src/lib/stores/confirm.ts`):
  `CROSS_REPO_RESET` can't reach it, so unkeyed state leaks into the next
  repo, where remounted views act on it.
- **My work account isolation** — a route that changes the signed-in forge
  account calls `bumpMyWorkGeneration` (`src/lib/account-change.ts`) once the
  change has succeeded; inbox page and review keys come from the builders in
  `src/lib/git/queries/forge-repos.ts` (`myWorkPageEntryKey`, `myWorkReviewsKey`),
  which carry the generation; nothing resets or removes under the inbox root,
  since a fetch that has already resolved still writes its result after a reset.
- **Held repo navigation** — every route that opens a repo warms the shell
  first and, except the worktree promote's landing (a system move off
  a folder it is deleting), yields to newer intent: picked opens via
  `useOpenRecordedRepo` / `useOpenWorktree`, and the ui-store navigators'
  cross-repo arms (same-repo arms stay synchronous), the two direct
  `openRepo` sites and the cross-segment Back/Forward restore (`restoreNav`)
  via `claimWarmRepoShell` (ui.ts), which wraps the `registerRepoShellWarmup`
  provider (registered in useOpenRepoByPath.ts) and plans the departing tab's
  re-point; only the navigators land that plan (`restoreNav` plans its own
  over a re-pointed boundary). A new route that opens a repo goes through
  one of these, never a bare `openRepo`. Except at the promote's landing,
  which ignores its claim and keeps `bypassLeaveGuard`, a held landing checks
  a `claimRepoOpen` claim (plus RepoDialogs' request-time `repoOpenWatermark`)
  for supersession and re-runs `interceptSettingsLeave` at settle — the guard
  can be registered during the hold without an epoch bump. `restoreNav` is
  the one held landing that doesn't re-run it: it lands only while the repo
  view shows and its press's epoch stands, and opening Settings moves both. A
  caller whose own awaits precede the navigator call claims (`claimRepoOpen`)
  before them and checks that claim before calling, so a newer click retires
  an older held landing and a newer open retires the click (My work's
  `openItem`, `cloneForReview` and `openClonedPr`, the board's `openInClone`).
  `openNotification` and `openTaskRun`
  (`src/features/activity/open-notification.ts`) reserve ONE place instead
  (`reserveRepoOpenOrder`; an OS click's is reserved when the click is
  reported), claim it at their start and hand it to the navigator as `place`,
  whose landing claims that same place (`claimWarmRepoShell(root, place)`), so
  an open requested after the click retires it; a stored automation result
  opens no repository and claims nothing. A navigator called without a `place`
  claims a fresh one. A bell row and an OS
  notification click both go through `openNotification`, so a new notification
  target is routed there once. A click that left the process (our Windows
  sender, `src/lib/notifications/os-clicks.ts`) is read through `readOsClick`
  and opened with `knownOnly`, which hands Git only a folder on screen, in the
  repository list or in a tab, or a worktree of one, spelled as the app or Git
  lists it; a new `NotificationTarget` type or field joins `TARGET_READERS`
  there, and a new producer the rows in `src/test/os-click-reader.test.ts`.
  Requests from outside (an OS click, a terminal command, a folder menu's
  choice, a GitHub link) are ordered by the moment the user made them, not by
  which take answers first: `src/lib/outside-order.ts` keeps the newest one
  noted, only a request that can open a repository or the Clone dialog is
  noted, each hook waits for the other's takes before it lands, and an
  overtaken request lands nothing and says nothing, except a terminal command,
  a folder menu's choice or a link whose click then opened nothing: it lands on
  that click's moment and place, up to 15 s after it was asked for. The one
  exception is a link whose view is already opening, or that landed with a
  question or a file still to come: an overtaking click ends it for good. So an
  exit of `openNotification` that says why it opens nothing goes through its
  `ended`; a dialog's refusal doesn't. `take_launch_request` hands over
  `askedAt` and `os_notification_take_clicks` `clickedAt`, both in
  milliseconds; a click the notification plugin reports has only its callback's
  `Date.now()`. A new kind of request from outside notes itself there with its
  backend's moment.
  A folder chosen in the system's own menu arrives as `--from-folder-menu` and
  the folder: Explorer, Dolphin and Thunar start the app with it, and on a Mac
  `finder_service.rs` hands the same arguments to `launch::hand_off` in the
  process. The single-instance plugin hands arguments over as lossy text, so a
  start that holds a folder's name in raw form never gets that far: it starts
  the program over with `--from-folder-menu-not-unicode` and the name to show,
  and the app says why. (Dolphin puts U+FFFD into the name itself, before the
  start.) The page gets `origin: "folderMenu"`, and what it says and records by
  origin is one table (`ORIGINS` in `useLaunchRequests.ts`). A new way to hand
  over a folder takes that road. On Windows and Linux the menu entry itself is
  the truth about the setting (`folder_menu.rs`): there is no record file.
  Beside the claim, the caller
  captures the departing tab (`captureDeparture`, `src/lib/repo-tabs/store.ts`)
  and passes it as the navigator's `departure`, so the landing re-points only
  the tab the click left; a new-tab jump passes `NEW_TAB_DEPARTURE`
  (`src/features/repo-tabs/use-tab-open.ts`) instead, which re-points none.
  A landing that moves to another folder decides a re-point only through
  `retabAt` (ui.ts), which calls its request's `RetargetPlan.land`: that
  re-points the tab captured at the request, and only while it is the tab
  of the repository on screen and the target has no tab of its own.
  A submodule opens as a repository only through `useOpenSubmoduleAsRepo`
  (`src/features/repository/`), which claims before its probe, drops
  a press retired while the probe ran, and reports a bad folder by its
  submodule-relative path. A terminal's or a folder menu's request lands only
  through `useLaunchRequests` (`src/features/launch/`), which opens through
  `useOpenRepoByPath` and claims before it shows the Clone dialog. A GitHub
  link lands there too, through `landLink` (see "GitHub links"). A dialog
  that opens its own result (Clone, Create, Explore's Clone) ends through
  `openFinishedRepo` (useOpenRepoByPath.ts) with a `reserveRepoOpenOrder`
  place taken before its first await and `ownDialog`, a live read of its own
  popup element (null once the run no longer owns it), so a newer open, or any
  other dialog open when it requests the switch, one stacked over its own
  included, keeps the screen and the result is recorded with a toast that
  offers Open. A clone a link asked for is checked again as its switch applies
  (`useLinkedCloneOpener`) and ends in that same toast (`offerFinishedRepo`).
  A terminal's request, a folder menu's, a link, a finished dialog, a
  notification click (bell row or OS) and a task row all claim the place they
  reserved at the request, never a fresh one, which would outrank every open
  requested meanwhile.
- **GitHub links** — an `x-github-client:` address is a stranger's text. The
  backend looks for one before any other argument (`launch_args.rs`), reads it
  in one place (`github_link.rs`) and hands over checked parts or a refusal,
  and only while the setting's record exists (`github_links::is_on`). The
  frontend shows what a link names. Before a press, a link by itself clones and
  checks out nothing and starts no fetch (opening a repository can still run
  the app's own periodic one), and no copy says where one came from
  (`link-notices.tsx` holds the notices; the Clone dialog's note and the
  branch question keep their own lines). A new thing a link may ask for is a
  checked field in `github_link.rs`, never the raw text. In a dialog a link
  opened, a button that acts (Switch, Clone, the changes dialog's) takes no
  press in the first 700 ms (`early-press.ts`), and a link that brings another
  repository or pull request on screen moves focus out of a text field
  (`link-focus.ts`), so typing never goes on in the other one. Before a link
  by itself opens a dialog or moves the app, and before a terminal's open
  switches, it waits for `outsideTakesAnswered` and then asks its checks again:
  that dialog, or Settings' question about unsaved edits, would refuse a newer
  request still being taken. `LinkBranchQuestion` copies BranchSwitcher's
  switch, so a change to its refusals, its hint or its stash strings goes in
  both. On top of that, before each fetch or checkout from a remote it asks git
  whether that remote is still the one the question came with
  (`remoteStillNames`), and it switches to a local branch with `noGuess`, or git
  could make a missing one from another remote. The setting claims the link type
  only on the user's press, never at a start, and turning it off removes only
  what is ours (`github_links.rs`). The Windows uninstallers run the app with
  `--give-back-links` for the same (`src-tauri/windows/`), and that start takes
  the folder menu entry out as well. They never do it during an update, which
  would leave the links' setting on with nothing registered and turn the folder
  menus' off.
- **Repository tabs** — the kept list lives in `src/lib/repo-tabs/store.ts`
  (`repo-tabs.json`): one ordered list keyed by repository identity, each
  entry naming the main checkout or, where none is known (a bare repository, or
  a separate Git folder asked from a linked worktree: the list's main row is
  then bare or equals the identity), the checkout it was made from.
  `git_worktree_list_user`'s `isMain` row names the main CHECKOUT where one is
  known, a submodule's included, while `list_worktree_records` keeps git's own
  rows. `healRepoTab`, called on every landing by `repo-tabs/subscribe.ts`,
  corrects a saved entry that names its Git folder, a main row that is no
  checkout, a linked worktree while the main checkout is known, or a folder
  that is gone (asked of the folder itself, since the list can leave out a
  main checkout), in place and through its own change
  (`healTab`, list.ts), never through `retargetRepoTab`, which is announced as
  a re-point. Every mutation is a pure change, applied to
  the in-memory view at once and again to the disk list re-read under
  `withAppStoreLock` + `writeWithRollback`; nothing saves the view. The one
  insert is `addRepoTab`, which returns a tab of the same identity unchanged
  and heals a tab at the same folder to the new identity in place
  (`insertOrHeal`, list.ts). The one re-point is `retargetRepoTab`, reached
  only through a plan's `land`, and a relocate re-homes a tab through
  `rehomeRepoTabs` (repo-data-migration.ts), not `IDENTITY_STORES`, since an
  entry holds a path. Which checkout a tab opens comes from the last-checkout
  record (`findReopenRecord`), never the entry's path alone. A folder's tab
  is `tabForPath`, or `tabKnownForPath` where "memory can't tell" (undefined)
  must stay apart from "no tab" (null). A close, a close-others or a move
  resolves to a `TabSaveFailure` (null when saved or when nothing changes)
  and never rejects; features call them only through `useTabCommands`
  (use-tab-open.ts), which owns the failed-save notice, since the store
  imports no toast. `onRepoTabsChange`'s second argument carries a change's
  id on its optimistic delivery and again, with `rollback: true`, on the
  undo of its failed save, and a per-tab store (`tab-marks.ts` dot boundaries,
  `repo-place.ts` places) that parks state when a tab leaves restores it on a
  rollback only while `removalUndone` holds for the change that parked it:
  that change's save failed, the saved list (as this window last loaded or saved
  it) still has the tab, and no load or successful save here saw it arrive from
  another window or leave since that change. Hidden tabs are watched by
  `HiddenTabWatchers` (App level beside `RepoTabActions`, outside every
  `<Activity>`): the first `HIDDEN_TAB_WATCH_CAP` non-current tabs in strip
  order, through `useLatchedWatchedTabs` given the store's own array (it
  compares tab objects by reference). A tab's watch folder is its reopen
  hint held to the tab's identity, else the entry's own folder; both are re-checked
  every `WATCH_IDENTITY_RECHECK_MS` whether the page is hidden or not; while
  re-checks fail, the last confirmed answer holds until the first re-check
  after the identity read's grace (two memo windows) runs out. Marks
  (`tab-marks.ts`) exist only under a mounted watcher, each write pinned to
  the tab instance listed at mount (`tabInstanceListed`). Background PR sync
  reads `watcherCovers` (`src/lib/repo-tabs/watch.ts`) and stands down for a
  lifecycle only when the covering watcher's folder resolves to the row's
  own automations entry, keeping any lifecycle whose rule the watcher's
  lookup missed.
- **Terminal processes** — every terminal process (task runs, agent session
  shells) lives in the session registry (`src/features/terminal/sessions.ts`);
  a view only attaches and detaches, so no mount or unmount starts or kills
  one, and `startTerminalSession` callers are pinned by
  `scripts/pty-open-single-caller.test.mjs`. A folder delete or move (a
  worktree rename) first awaits `releaseFolder`
  (`src/features/terminal/session-shells.ts`), which stops what runs under the
  folder and holds new starts there; a failed stop rejects, and the caller
  leaves the folder alone and shows why. Its handle brackets the write as
  `try { <write>; await r.forget(); } finally { r.done(); }`: `forget` drops
  what the release found (agent-shell records too) once the write succeeded,
  and `done` lifts the hold either way. A non-forced removal (the worktree
  dialog, Clean up branches, a promote, a session's Keep, a submodule) that
  git is CERTAIN to refuse never runs the removal (the read before it does run
  git: rev-parse, ls-files and status, plus a worktree list in Clean up): it
  stops nothing, releases and holds nothing, and shows git's own refusal
  (for a submodule, the backend's own) as the route shows a real one, its
  Force offer included, so a wrong prediction costs a needless prompt,
  never a deletion while something runs inside. An agent session's Keep, Discard
  and Resume release through `withFolderReleased`
  (`src/features/agent/store/actions.ts`), and the rest is the engine's
  (`src-tauri/src/live/manager/life.rs`): Keep refuses whatever would lose work
  (`nothing_is_lost`), and looks again under the lock right before git deletes
  (`remove_worktree_after`). Before the folder goes the log says so
  (`removingBy`), so a removal that was cut off is known as one, and what is left
  of the folder is deleted only when nothing in it is anybody's. The user's
  Discard never removes unasked, and then removes by force. Every unforced removal in
  `git/worktree.rs`, and the refusal read, runs git with
  `status.showUntrackedFiles=normal`, since git would otherwise delete a new file
  the user's config hides.
  `certainRemoveRefusal` in
  `src/lib/stores/worktree-removal.ts` first asks `nestedWorktreeRefusal` (same
  file): the backend's own refusal, forced or not, while another worktree would go
  with the folder. It is an `invalidArgument` that names the other one's path, so
  every reader of refusal words checks that kind first, and a failed ask is doubt.
  A forced removal asks it alone. A session's Keep and Discard ask by the
  session's id (`agent_session_nested_refusal`), which answers none for a folder
  that isn't the session's: before their question and again before the release,
  where a Keep asks by path first (`certainRemoveRefusal`), and by id only when
  that answers `invalidArgument` or the folder is only partly there. The other
  sessions that a Keep discards ask only before their release. Resume doesn't ask,
  since it doesn't always delete. `certainRemoveRefusal` then reads the
  backend's refusal axes
  (`git_worktree_remove_refusal`: git's lock, submodule and status checks;
  the read skips git's `validate_worktree` check) and walks the axes in
  git's order, locked, then submodules, then dirty: the first axis that
  isn't false decides, true giving that refusal and an unread axis giving
  doubt. `worktreeRemoveRefusalError` (`src/lib/git/worktree.ts`) spells
  it in git 2.51.1's measured words, a lock's reason (every line of it) as
  git prints it from the worktree's `locked` file, which the same read
  returns; every route, Clean up included, spells it from that read. A pinned
  Clean up delete that predicts git's refusal first answers as the backend's pin
  check, which runs before git's refusal, would (a moved tip or a gone branch;
  a clean row's moved tip still releases first), judged from the fresh
  list's HEAD, which case-twin refs can make differ from the backend's tip
  read. A submodule remove walks the backend's own check order in
  `certainSubmoduleRemoveAnswer` (`useRemoveSubmodule`). The refusal read
  takes the repository the removal runs against and errs for another
  repository's worktree; a copied worktree folder reads doubt on every axis, and
  a folder without a checkout of its own (a subdirectory, or one git no longer
  lists) answers `leftover`. Any doubt (a failed read, an unread axis, a lock
  whose reason the read can't name, a pin it can't compare with the fresh list's
  HEAD) releases first and runs the removal, and so does a Keep that will
  squash, since the squash can leave the tree clean. Git decides for a
  registered worktree (an unreadable list counts as one); for a path git doesn't
  list, or lists only as prunable, `remove_worktree`'s fallback deletes the
  folder itself once git refuses, unless the folder holds a checkout of its own
  or is a bare repository (`holds_checkout`): then it refuses too. So does an
  unforced call while the unlisted folder holds files. The second try
  (`turn: "second"`) after a delete that a file in use stopped goes on unasked
  only while all in the folder is what that delete left (`keep_left_entries`),
  or while it holds no file. A session's own removal (`Answered`) looks at the
  files itself. The dialog's Remove and Force, Promote and Clean up branches
  send the worktree that the user saw (`shown`) with every try, and another one
  listed there by then stays. Git's `worktree` commands match a path by
  `core.ignoreCase`, so a command that names a worktree needs
  `-c core.ignoreCase=false` while the list holds another one whose path differs
  in letter case alone. A forced removal always releases first, except over
  another worktree, forced or not: for a worktree `nestedWorktreeRefusal` (one
  in the folder, one in git's data for it, or one elsewhere whose record is
  there), for a submodule `worktreeInsideRefusal` (one
  inside the folder). The worktree dialog offers Force only for the refusals its
  classifier reads (dirty, locked), and git's submodule refusal is not among
  them. Every release first awaits the close of the terminals a previous page
  load left running (`closeLeftoverTerminals`, a success-only latch): while it
  fails, no start and no folder write runs. A task run's stop has one owner,
  `stopRun` in `src/lib/stores/taskRun.ts`, which a press, a replacement, a
  Clear and a release join; a Clear whose close a newer start joined leaves the
  run to that start. Every delete site's release and its `done()` in a `finally`
  are pinned by `scripts/folder-delete-release.test.mjs` (a certain-refusal arm
  that writes nothing passes it as any early exit does), the forget half and the
  certain arms by the component and store tests.
- **Forge item in a local clone** — opening a forge issue or pull request in a
  local clone of its repository goes through `src/lib/local-landing`: the
  synchronous candidate check (`openableMatches` in `match.ts`, which
  `openKind` reads), whose matches carry a side (`origin`, or `upstream` for a
  recents row the probe recorded as a fork of the item's repository), and
  `resolveLocalLanding` (`resolve.ts`, one `LOCAL_LANDING_BUDGET_MS` budget,
  the first folder check included, a folder check for any later candidate it
  proves, and a non-pruning worktree read), never a copy of the matcher. My
  work's `openItem` and the board's `useCardOpen` resolve a recents match
  through `resolveAtClick` (`click-proof.ts`; a review clone's landing proves
  its origin with `originProven` instead), which owns that budget for the
  whole click: it re-reads a cached missing-upstream or upstream-elsewhere
  verdict, which a fresh `upstream` read can overturn (fork-unsupported rests
  on the provider and opens the browser unread), proves first the fork clone
  whose fresh read landed, and lands an upstream-side match only where
  the view's lens gate holds (forge status cached at any age else fetched,
  remotes re-read, both started beside the resolver), else in the proven
  checkout when its gate holds, else the browser. A GitHub link's pull request
  goes through `resolveAtClick` too; a link with no number calls
  `resolveLocalLanding` itself, since switching to a repository reads no forge
  number. What a row, card or menu label may promise is `openKind`
  (`open-kind.ts`), over the matches and the
  fork clones' `upstream` identities (`remote-identity.ts`; the
  missing-upstream and upstream-elsewhere lines render only from a read that
  answered so, fork-unsupported from the provider alone, their words from
  `CANNOT_LAND_REASON`). A fork clone the probe recorded is never a clone
  offer (an unprobed fork recent can still be offered one), and lands only on
  GitHub, under `landing.side`, which the landing applies as the lens in
  `beforeSelect`. Each caller keeps its own generation, claim, `superseded()`
  and wait, and re-checks `superseded()` after the await before acting on any
  result, a browser one included (My work's `openItem` and the board's
  `useCardOpen` are the instances). The wait's spoken line is `openingStatus`
  (`match.ts`). A My work pull request with no match on any side is a clone
  offer: its clones in flight live in `review-clones.ts`, keyed by repository
  and read in render through `useReviewClonesInFlight`, and a finished clone
  writes its recents row's owners, re-reads settings, and holds that key until
  its landing is decided. While nothing superseded the open (its dialog not
  dismissed, no newer open) and its origin proves to be the item's
  (`originProven`), it lands through ONE `openPr` whose `beforeSelect` writes
  the origin lens (never `openRepo` and then a select); a superseded clone's
  toast offers the open instead, and an unproven origin opens the item in the
  browser.
- **Same repository on the board** — whether a Projects card's
  `owner/name` is the open repository (or its other fork side) is
  `sameRepoSlug` (`src/features/projects/card-destination.ts`), the folder's
  one case-insensitive slug compare; a new projects surface imports it rather
  than comparing slugs inline.
- **View on links** — whether a View on item for the open repository shows,
  and which provider a HELD one names, is `useViewOnHost`
  (`src/features/repository/view-on-host.tsx`; it never fetches the forge
  status); a live one names the provider of the remote it opens. A panel calls
  it once and passes the object down. The item is `ViewOnHostItem`, rendered
  inside the menu's content (its mount decides whether it shows, so an open menu
  gains it only when another row is right-clicked), over a `LinkState` from the
  pure functions in `web-link-state.ts` (`commitLinkState`, `branchLinkState`;
  Compare's `compareLinkState` builds on them). Every negative there ("not on
  your remotes", "no web page", "on different remotes") needs a finished run of
  every read it rests on, the forge status included where a remote needed it
  (`ForgeFacts.waits`): one still running, a re-read included, says checking, and
  one that failed says it couldn't check, a running one first (`firstWait`). A
  live item stays live, unless a holder that ranks first turns up and isn't
  checked yet. A re-read of a list a negative doesn't rest on never delays it
  (one that never loaded can), and a holder known to have no page never holds a
  link a later one opens.
  The Rust side holds the same line (`url_if_set` in forge/web_links.rs: a remote
  has no URL only when git exits 2, no such remote, or prints the remote's own
  name; any other failure is an Err).
- **Diff file menus** — the file list of a commit, a run of commits read as one
  diff, a comparison or a pull request wraps its rows in `FileRowActions`
  (`src/features/history/FileRowActions.tsx`). Its **In your working tree**
  group shows only with both props: `workingTree`, true only while the diff
  belongs to the branch checked out here (for a pull request the `checkedOut`
  that `usePrCheckoutPlan` answers, never a bare name compare: the user's own
  branch can share a fork head's name), and `rowsOf`, the name of the diff
  the rows list, undefined while they are still another's (a placeholder). A
  commit and a comparison leave `blameRev` undefined then too; a pull request
  always passes it, since its rows and head come from one read, and so do several
  commits, whose view never draws another range's rows. For those, both
  `workingTree` and `blameRev` go by the newest commit. The path comes from
  someone's commit, so every click checks it on disk again with
  `committed_path_kind` (fsops.rs; it follows no link, and errs for a place
  reached through a linked folder), and a failed check opens nothing: both
  routes, `runOpenWorkingFile` with `"refuse"` and `revealWorkingPath`, go
  through it. For a folder, such as a submodule, or a link, the group has only
  **Show in Explorer**; a link's shows the folder it is in (`openNearestFolder`),
  since `revealInExplorer` follows links.
  The Changes list keeps `path_kind`, whose failure still opens.
- **App-level announcements** — a status a screen reader must hear after the
  view that raised it unmounts (a landing that switches repository) goes
  through `announceApp` (`src/lib/app-announce.ts`), read by the one
  `<AppAnnouncer />` App mounts; never a second app-wide live region. A view's
  own waits stay in its own `role="status"` region.
- **View lens** — a PR/issue number or blob is valid only in the lens that
  produced it (origin vs upstream vs local match); navigation and dock entry
  points thread the lens (`beforeSelect`), never pass a bare number across. The
  open repository's cached lens stays observed app-wide (`OpenRepoLensKeeper`),
  so a session-only lens lives as long as the selections minted under it; a
  repository left behind keeps the default expiry.
- **Timeline references** — every feed that renders `TimelineEventRow` passes
  `useTimelineReferences(repoPath)`; a chip opens in the app only through its
  `onOpenRef`, else on GitHub through `githubReferenceUrl`, and one with no url
  on the viewed host stays plain text.
- **Issue rows from another repository** — on a parent, sub-issue, dependency,
  linked pull request or GitLab related issue, `repo` is `""` when the backend
  guarantees the item is in the repository the read was made for, else the
  item's own full path (a GitLab epic's is its group's), to be treated as
  another repository's. `OtherRepoLink`
  (`src/features/issues/OtherRepoLink.tsx`) is the one arm for the second kind:
  it opens the item in the browser through `forgeReferenceUrl`, and stays plain
  text when that refuses the item's url. A number from such a row
  is never passed alone to a navigator, an exclude set (`viewedRepoNumbers`
  builds those) or a write (a dependency write carries `targetUrl`). A linked
  branch carries `repo` as well; its row only names the repository, since it
  opens nothing.
- **Force/retry threading** — a re-run or retry carries its force/trigger
  marker end-to-end; downstream code distinguishing "original vs re-run" reads
  the marker, never infers from timing.
- **asText rendering** — user-and-forge-supplied strings render through the
  file's asText discipline, never raw interpolation.
- **networkMode / offline parking** — react-query calls on possibly-offline
  surfaces set the documented `networkMode`; the default PARKS offline and the
  query never resolves.
- **Retry focus rescue** — a Retry control whose press can unmount it (an
  error arm swapping to a skeleton or notice) rides `useRetryFocusRescue`
  (ConversationListPanel) with a host that survives the swap: a `tabIndex={-1}`
  box, or a persistent control such as the list's driving search input. A host
  handed to the `hostRef` callback imperatively is captured once, so it must
  outlive the Retry's owner. Focus must never fall to `<body>` on the
  shown→hidden edge. A detail pane's error-arm Retry carries no disabled
  state or in-flight label (the arm unmounts the moment the retry fetches),
  pinned by `scripts/detail-pane-retry.test.mjs`.
- **Detail-pane retention** — a detail pane over a read renders through
  `resolveDetailPane` + `DegradedListNotice`: a failed refresh keeps the loaded
  content under the notice and its Retry, never a swap to an error on a raw
  `isError`, which would make a transient failure read as data loss.
  `scripts/detail-pane-retention.test.mjs` pins the adopters; a new pane joins
  its `SITES`.
- **Empty-picker copy** — a picker's line while it draws no options rides
  `emptyPickerCopy` (remote-section-state); a read parked with nothing loaded,
  or over a failure, says offline; only a successful read may claim none.
- **Degraded-list copy** — a list that may be partial rides `unknownListNotice`
  (remote-section-state), keyed on the read's WIRE flags, never row count:
  truncated says "may be incomplete" with no Retry; a failure offers Retry; a
  park never does. Several sub-lists of ONE read share one line and one Retry
  through `unknownListsNotice`, never stacked per-list notices.
- **Fail toward unknown** — empty, negative or advisory copy ("no X", "not
  pushed", "unavailable") renders only from a SUCCESSFUL read that answered so,
  gated on the read's data, never on its absence: a failed read keeps loaded
  content under a notice or says it couldn't load, with Retry. An infinite query
  splits a failed Load more from a failed refresh through `splitInfiniteFailure`
  (remote-section-state) before `listNotice`. A failure that must hold through
  the read's own background refetches (a board notice, a hold reason) reads
  `failedSinceLastSuccess` from the same module, never `refreshFailed`, which
  goes quiet while a refetch is in flight. The Rust twin of "Advisory probes
  fail SAFE toward inaction": a probe returns Err for a failed git run, never a
  defaulted verdict, and reads its negative answer only from a run that gave it
  (exit 0 with nothing matched, or an unborn HEAD). The shared unborn probe is
  `unborn_head` (git/history.rs), which on git 2.43+ tells a missing branch ref
  from a broken one; a read that runs first and probes only after it fails goes
  through `read_unless_unborn` (same file). `commit_on_remote` and
  `git_unpushed_count` in git/branches/unpushed.rs are the models.
- **AppError message classifiers** — a check over an AppError's `message`
  matches through `appErrorDetail` (`@/lib/error-summary`), since the wire
  message keeps the Rust Display lead (`invalid argument: …`); it strips only
  `": "`-ended leads from the shared `DISPLAY_LEADS` mirror. A git failure
  reads its `stderr`, which carries no lead. Model:
  `src/features/history/blame-errors.ts`, pinned over serialized payloads by
  `scripts/blame-errors.test.mjs`.
- **Writes that may have landed** — a frontend arm asks `mayHaveLanded(error)`
  (`@/lib/error-summary`) before it says an item wasn't created, saved or
  posted, and never matches the sentence itself. Two families of Rust builders
  in forge/mod.rs feed it. A timed-out write returns `AppError::WriteTimedOut`
  (kind `timeout`): `write_timed_out` for a CLI run, `request_timed_out` for a
  Bitbucket or Jira request that was sent and not answered (never a connect
  timeout; `send_error` in forge/http.rs builds it). A CLI write hedges only
  when its Err passes through `timed_out_write`, which also re-leads a generic
  sentence with its caller's noun. A GitHub write never calls it by hand: it
  runs inside `gh_write(evict, landed, run)` (github/write.rs), which drops the
  cached reads the write made stale (*Cached GitHub reads stay true*), then
  hedges. A helper whose callers differ in reach or noun takes the two as its
  first arguments and hands them on
  (`run_gh_api_write_json`, `project_reply`). `gh_write_worded` is for a write
  that words its own timeout: the publish create, and `run_gh_maybe_attached`,
  which maps through `gh_write_error` (github/pr.rs). Debug and test builds
  refuse a GitHub write sent to a runner outside the entry; that check takes a
  gh command it doesn't know for a write, so a new kind of read joins the list
  in `writes_to_github`. It can't see a second write inside one `run`: each
  write gets its own entry. A new write adds its row to `ROSTER` in
  github/write.rs in the same change (that test reads `github/` and
  forge/github.rs, so keep GitHub writes there). A GitLab write maps at its
  helper (`glab_write`, `glab_write_fields`) or in a direct call at the write:
  the positioned commit comment, the JSON-body and raw writes (a new review
  thread, a pipeline run, the webhook saves, a CI variable, the merge, fork and
  star) and the reviewer save (`set_pr_reviewers`).
  `every_gitlab_write_route_hedges_or_is_listed` (forge/gitlab.rs) closes that
  set for writes whose method token is a literal in their own function, and a
  new GitLab write adds its map and its roster row in the same change. The
  Bitbucket repository create calls `timed_out_write` directly. A write
  with no noun of its own takes `LandedWrite::Changed`. A write reported
  inside another sentence hedges too, and that sentence never says a timed-out
  write failed: the head-branch delete after a merge gives a timeout its own
  may-or-may-not sentence (`head_delete_warning`), and the follow-ups of an
  issue or pull request create land under "may not have been applied"
  (`FOLLOWUP_WARNING` / `FOLLOWUP_HEADING`, the MCP `followup_warning`).
  Left bare on purpose: on GitHub, the publish create (its own sentence under
  kind `gh`); on GitLab, an image upload (its refusal says nothing was posted or
  saved, or carries the pushed lead on a new merge request), a review's draft
  notes, the merge's attribute PUT, the reviewer add and restores around a
  change request (`set_mr_reviewer_ids`, hedged only at `set_pr_reviewers`), and
  publish (its older sentence). A compound review wrap gives a timed-out step
  its own may-or-may-not sentence under its forge's own kind instead of printing
  the hedge under "failed": Bitbucket's summary and comment steps, and both
  forges' verdict step and change-request comment, have a timeout arm; GitLab's
  publish step has its own sentence on its plain timeout; GitLab's summary-draft
  and comment-draft steps keep the plain timeout under their "not submitted"
  leads. A read keeps the bare timeout, and so does a read that runs before a
  write in the same function. A Bitbucket or Jira write reads a received 2xx
  whose body couldn't be read through its classifier (`bb_write_answer` in
  forge/http.rs; `merge_answer`, `created_pr_response` and
  `created_repo_response` in forge/bitbucket.rs; `write_answer` in
  forge/jira.rs), never as the transport error. The outcome follows the helper,
  not whether the caller uses the reply: `bb_post_empty`, `bb_delete`, Jira's
  `send_no_content` and a 200 or 202 merge succeed with the body unread;
  `bb_put_json` and Jira's `put_json` give `saved_reply_unreadable`'s sentence
  under its forge's own kind, callers that discard the reply included, and so
  does a GitLab issue close or reopen whose answer can't be read and whose one
  re-read fails (`gl_issue_closed_after` in forge/gitlab.rs); a create
  gives the may-already-exist sentence, except Bitbucket's pull request create
  (`created_pr_response`: created, number unknown) and repository create
  (`created_repo_response`: reported as created at its URL). A non-2xx and every
  read keep their error. Jira's `raw_request` serves reads only (the POST search
  included); its writes send through `raw_request_split`. A create whose exit-0
  or 2xx reply is neither empty nor JSON returns `created_reply_unreadable`'s
  sentence under its forge's own kind (`jira_reply_unreadable` for Jira): the
  readers that parse a create's reply call `created_reply` before reading a
  field (GitLab's `created_ref`, `created_release_url`, `forked_project` and
  `added_time_stats`; GitHub's `created_issue_ref`, `created_discussion_ref` and
  `created_from_reply`; Bitbucket's `created_pr_ref` and `bb_created_reply`);
  GitHub's pull request create, attached issue create and release create
  (`gh_release_create`) scrape a URL instead. A create that must return its item
  gives the same sentence when the accepted reply carries none: `bb_post_json`
  (every other Bitbucket POST create; an empty 2xx is accepted), Jira's
  `post_created` (its comment and worklog through `created_with_id`), GitLab's
  fork and add-spent-time through `forked_project` and `added_time_stats` (the
  add route only; the estimate and reset routes keep their parse error), the
  Projects creates through `created_from_reply` (a reply with GraphQL `errors`
  returns its reader's own result, unhedged; gh exits non-zero on GraphQL
  errors, so no write reaches it with one) and `gh_hook_create`. A New pull
  request or merge request that fails after its push says the branch was pushed:
  a plain failure leads with `BRANCH_PUSHED_FAILED_LEAD` (`@/lib/error-summary`;
  built by `after_push_error`, `mr_post_error` and `pr_post_error`; a missing
  gh, or a missing glab at the merge request's POST, passes through unwrapped,
  while a new merge request's image upload error after the push is always a
  refusal under that lead, a timeout and a missing glab included), and a
  timed-out or unreadable reply to the create keeps its own after-push sentence.
  Every step after the push sits inside that wrap, so no create returns a
  `git`-kind error once the branch is pushed, and the summary composes the lead
  with the network sentence. A push that itself times out is recognised only by
  its exact message, `GIT_PUSH_TIMEOUT_MESSAGE` (defined in
  `@/lib/error-summary`, read by `createTimedOutAtPush` in
  `@/lib/notifications/pr-create-failed`, tied to `NETWORK_TIMEOUT` in
  git/runner.rs). The compound review wraps live in GitLab's `review_submit` and
  the pure fns `publish_step_error`, `verdict_step_error` and
  `change_request_comment_error` (forge/gitlab.rs), and in Bitbucket's pure fns
  `change_request_comment_error`, `review_summary_error`, `review_comment_error`
  and `verdict_step_error` (forge/bitbucket.rs); `review_submit`,
  `request_changes_mr` and `request_changes_pr` call them. The wraps that set
  the step's error in parentheses (two on Bitbucket: a review comment and the
  verdict; three on GitLab: the staged drafts, the failed publish and the
  verdict) split it through `paren_parts` (forge/mod.rs), so a multi-line
  error's first line closes the parenthesis and the rest follows it. Each pure
  fn's timeout arm holds only its error's cause in parentheses, from
  `crate::forge::timed_out_cause` (nothing when it carried none;
  `publish_step_error`, whose bare `run_glab` times out as a plain `Timeout`,
  first builds `write_timed_out`'s error from its seconds and reads the cause
  back); the other wraps put the error after a colon. Every wrap keeps its
  partial-state line ahead of the network rewrite through `PARTIAL_STATE_WRAPS`
  (`@/lib/error-summary`): a new wrap literal in any of those fns joins that
  table. `reviewMayHavePosted` (same module) answers true for a `mayHaveLanded`
  error or for a table row not marked `nothingPosted`; a marked row answers
  false unless its embedded error shows that step may have landed. The Submit
  review dialog records it at a failure, when the attempt carried a summary or a
  comment, and asks before the next post.
  `scripts/attached-failure-leads.test.mjs` counts each of those fns'
  `AppError::<Variant>(format!(` literals and fails unless they match its wrap
  rows plus its listed non-wraps (a message bound before it is wrapped goes
  uncounted), and pins the builders and both contracts from both sides.
- **Linked-issue reference lines** — every create and edit save composes the
  body with its chips through `composeBodyWithRefs` /
  `composeBodyWithJiraRefs` (`src/features/pulls/useLinkedIssueChips.ts`),
  never a hand-appended line. Whether a chip's line is already written is
  `writtenRefs`'s call (same module), which reads a plain GFM `marked`
  lexer's blocks and is built to err one way: it may miss a real line (the
  chip then writes a second one) but must never count one a forge renders as
  code or hides. Its doc comment lists what is out of its sight, where that
  direction isn't guaranteed; a new skip or stop rule keeps the direction.
- **Label picker** — the detail views' `LabelsPopover` and both create
  dialogs mount the one `LabelPicker`
  (`src/features/conversations/LabelPicker.tsx`; pure logic and copy in
  `label-picker-model.ts`). The host owns the selected set and applies it;
  `onToggle(name, on, label)` always hands over the listed row's `RepoLabel`
  (or the create's result), so a host can address a name the live list no
  longer holds by the id it showed. An add the loaded labels lack by name is
  reported, never sent by name: the create dialogs take chips and payload
  from `splitSelectedLabels(...).listed` and name the rest in a `role="status"`
  line, and `LabelsPopover` sends such an add only with the handed row's id,
  reporting the rest in a toast. A GitLab remove goes out by name, and a
  GitHub remove of a label that a loaded list below the walk's bound holds by
  neither name nor id is left out without a note. With no labels answer,
  Create issue sends its whole selection and Create pull request none.
  `openHeld` refuses every request to open, a key typed into the closing
  popup included. The Create row is held with `createDisabledReason` as its
  second line, never hidden. A dialog host passes `fromLabelPicker` as
  `composeKeyDown`'s `skip`, so the popup's keys reach neither the dialog's
  handler nor its chords.
- **Held combobox rows** — when rows move under one query, a Base UI
  Combobox keeps its highlight on the row index unless an arrow key or a
  pointer move set it, so a popup whose rows a refetch or a pick could move
  records its rows while open and re-takes them only when the trimmed query
  changes (`LabelPicker` also on the labels' first arrival and when its own
  create lands); the record lasts until the popup unmounts. It holds which rows
  there are and their order, plus a label's color in `LabelPicker`; checked
  state, count, held reason and the filter popover's free-entry slot stay live.
  Adopters: `ConversationFilterPopover`, which records only for a nonempty
  trimmed query (an empty one renders the live default groups), and
  `LabelPicker`, which records for an empty query too and drops its record
  while the list has no data. In `LabelPicker` a row the live list no longer
  holds keeps its place with `LABEL_NOT_LOADED_REASON` as its description:
  unchecked it is held (`aria-disabled`, still in arrow order, picks nothing),
  checked it can be unchecked and is held after.
- **Typing on a closed picker** — a single-choice Combobox whose search box sits
  in its popup spreads `root`, `trigger` and `input` from `useTypeToOpen`
  (`src/components/use-type-to-open.ts`) on its root, trigger and search box;
  `root` holds its `open` and `onOpenChange`. A character typed on the closed
  button then opens the list and searches, where Base UI's own typeahead would
  pick a row blind. Any other opening through `root` first ends a fade still
  running, since Base UI keeps the lit index until the list unmounts. A close
  hands focus straight to the button only while the search box holds it; Tab or
  a press elsewhere keeps its target. A picker that can be held passes
  `canOpen`. A caller that sets `open` itself (`ComparePanel`) hands the hook
  its `actionsRef`, calls Base UI's own `close` through it to close, which ends
  the old search as Escape does, and `unmount` before it opens; no guard checks
  either. `scripts/type-to-open-adopters.test.mjs` fails a single-choice trigger
  tag outside the vendored folder without all three spreads, or with a prop of
  its own that the hook sets.
- **Settings dirty compare** — a settings form holding a list the forge
  normalises (topics) compares its draft through `settingsDirty`
  (`src/features/repo-settings/settings-dirty.ts`), never through a raw
  `JSON.stringify`: the forge may answer a save in another order and keeps
  one spelling of topics that differ only in letter case, so a raw compare
  of the draft stays dirty after the save lands.
- **Settings list retention** — a repo-settings list read renders through
  `RemoteListSection` (repo-settings/parts), never `AsyncListBody` fed a raw
  query error: a failed or parked refresh keeps loaded rows under a notice.
  Settled by omission (no `fetching`), so Retry survives its own press.
- **Settings form retention** — a repo-settings FORM over one read renders
  through `RemoteFormSection` (repo-settings/parts): gated on absent data,
  never `isError`, so a failed or parked refresh keeps the form and its draft
  under a notice above it. A draft that reseeds after a save holds only touched
  fields and retires them through `reconcileTouched` + `stampSent`
  (repo-settings/touched-draft, pinned by its test; a save that canonicalizes
  client-side, like Funding's, remaps its draft to the canonical form and
  stamps that) — never a clear on
  save (a failed post-save refetch shows the pre-save values) or a
  `dataUpdatedAt` key (every focus refetch wipes the draft); a whole-object
  draft would send another client's newer values back stale.
- **Offline remote writes** — a repo-settings control that fires a remote
  write (add, save, delete, role, toggle) gates on `useOnline()`
  (`src/lib/use-online.ts`) with the shared `OFFLINE_WRITE_REASON`
  (`@/lib/offline-writes` — the hold reason; its parked-write sibling is
  `OFFLINE_QUEUED_REASON` via `pendingWriteReason`), disabled with reason,
  never hidden: a mutation pressed offline parks silently and fires on
  reconnect. Confirms take `InlineConfirm`'s / `DangerDialog`'s `heldReason`,
  pickers `HeldRoleSelect`'s, switches `HeldSwitch`'s
  (`@/components/held-switch`; readOnly, never `disabled`:
  one node that keeps its tab stop and gives keyboard and AT its reason;
  inside a wrapping `<label>` pass `inLabel` and title the label). Openers
  that only reveal a form or confirm stay enabled, as do local writes
  (FUNDING.yml, dependabot.yml, removing the upstream remote).
- **Held row pickers** — a row's select (role, ruleset enforcement) held while
  saving or offline rides `HeldRoleSelect` (repo-settings/parts): readOnly +
  gated open, never Base UI's `disabled`, which drops the trigger and its
  reason from the tab order.
- **Flip-capable menu rows** — a menu item whose `disabled` can change while
  the menu is open (an offline flip, a pending write starting or settling)
  carries `MENU_HELD_ROW_CLASS` (`@/components/menu-held-row`): the vendored
  `data-disabled:pointer-events-none` otherwise makes the hovered row stop
  being a hit target, and the resulting `pointerleave` drops focus to the
  menu popup (keyboard navigation is unaffected). The override keeps the row
  hit-testable; Base UI's `useButton` still gates clicks on disabled rows.
- **Confirm-swap focus** — a control that swaps with an inline confirm hands
  focus across the swap via `useConfirmSwapFocus` from
  `@/components/confirm-swap-focus` (re-exported by repo-settings/parts): the
  same ref on the trigger and on `InlineConfirm`'s `swapFocusRef`, keyed per
  row in lists; without it the dialog's focus fallback sends focus to the
  popup when the focused node unmounts. A confirm that removes its own row or
  container lands on a successor: mark the row `data-confirm-row`, the section
  root `data-confirm-section`, and its first input or add control
  `data-confirm-fallback`. A roving-stop row is its own successor when the row
  element carries a literal `data-confirm-swap`, and a leave that takes the
  section itself tries the `data-confirm-host` ancestor's fallbacks before the
  host. A successor never runs, sends or deletes on Enter, since a held Enter
  repeats. The swap lands it through `landFocus` (same module), which ignores
  a repeated Enter on it until it sees a fresh key, so one whose fresh Enter
  still acts needs no guard of its own. A dialog opener that Base UI returns
  focus to on close is no landing of ours: it takes
  `onKeyDown={ignoreHeldEnter}` from the same module (preventing the keydown
  cancels its click), while an editor-opening row or an add input checks
  `!e.repeat` in its own Enter handler. A row that a refetch can drop while
  a prompt holds focus captures `captureSuccessorLanding(node)` before it
  asks and calls the result once the prompt closed on a row that is gone,
  wherever the close put focus (Base UI can return it to an earlier opener),
  so it lands where a confirmed delete would, unless a newer prompt is open:
  that prompt owns focus, so nothing lands (`deleteRecord` in
  `src/features/pulls/ReviewHistory.tsx`). A row whose safe control is a
  component that takes no DOM props marks it with `markSwapStop(selector)` on
  the row ref. The act button holds by reason while pending, so it keeps
  focus through the write. A swap between two host elements of the same type
  keys the swapped container; unkeyed, React reuses the node and removes its
  children before it detaches the ref, so focus drops to the page with nothing
  armed (`key="trim"` in `src/features/pulls/ReviewHistory.tsx` is the
  reference).
- **Invalidation keys** — cache invalidation goes through the shared key
  builders in `src/lib/git/queries/`; a hand-built key or raw-path key
  silently fails to co-invalidate siblings.
- **Read-looking commands can write** — before a paint-time or polled read
  calls a Tauri command, read its Rust body: a `list` command can prune, sweep
  or write first. Call its side-effect-free form, or add one
  (`listUserWorktrees(repo, { prune: false })` is the model).
- **Missing worktrees** — git counts the branch of a worktree whose folder is
  missing as in use, until its record is pruned. A passive list read never
  prunes, since that forgets a worktree on an unplugged drive for good;
  `listUserWorktrees` makes every caller choose (`prune`). A write that needs
  such a branch or folder free cleans up right before it, through
  `clearMissingWorktrees(queryClient, repo)`, however fresh an earlier
  cleanup is; only a branch row's checkout trusts one for 30 s. A write with
  refusals to ask again asks them after that wait; the branch delete also
  asks between its two halves. The branch menu, Clean up branches and
  Worktrees… run `useWorktreeCleanup`, one cleanup per opening (none over one
  under 30 s old, or for a repository that a switch landed under them).
  Every cleaning read goes through `cleanedUserWorktreesOptions`, whose answer
  becomes the visible list, unless a look landed there or a write invalidated it
  meanwhile: then the list reads again, as it does when a look was still running.
  Nothing observes the cleaning read: a refocus, a poll or an invalidation would
  then prune. A row can still outlive its record (another program's prune), so
  `certainRemoveRefusal` answers a folder with files that git doesn't list as a
  dirty one, and an unforced removal asks first; where that look fails, the
  backend refuses by itself. The backend's removal, forced or not, refuses a
  folder that holds a live checkout git doesn't list, except for a session's own
  Keep and Discard (`Answered`).
- **View-diff whitespace mode** — a view-diff fetch (working tree, commit,
  compare, stash, session) reads `useHideWhitespace()`, keys on it last, and
  fetches through `readViewDiff` (`src/lib/git/whitespace-diff.ts`), which
  stamps `whitespaceHidden` / `whitespaceOnly` on the result. Gates and arms
  read those marks, never the setting alone, and no patch is applied from a
  `whitespaceHidden` diff. `scripts/hide-whitespace.test.mjs` is the ratchet.
  Both settings are app-wide and a flip rebuilds a hidden tab's open line
  composer, so any writer of `diffHideWhitespace` or `diffViewMode` checks the
  shared probe first (`whitespaceComposerOpen` / `lineComposerOpen`,
  `src/features/diff/whitespace-mode.ts`); that test's writer roster fails a
  new unguarded writer. A listed comment's open edit is no probe arm: its row
  is pinned to the list (see *Commit comment placement*). The two forge-patch
  hosts (a pull request's Files pane and commit drill-in) take the mode through
  `useForgeWhitespaceDiff` (`src/features/diff/use-forge-whitespace-diff.ts`):
  a proven `-w` diff of the two file versions, stamped with the same marks,
  never `readViewDiff`. The composer's anchor and position math reads the forge
  section, and the probe counts an in-anchor editor only under
  `[data-diff-anchor="whitespace"]`. The setting is a request: only the view
  producers and the toggle controls read `useHideWhitespace` (the test's
  reader roster), and whatever describes the screen reads the painted report.
- **Queries package boundary** — import the git query layer through the
  `@/lib/git/queries` barrel; `queries/internal.ts` is package-private. Modules
  inside the package may import it but never re-export it, since `export *`
  chains would republish it through the barrel. Guards: `queries-internal-import`
  (callers outside), `queries-internal-reexport` (re-exports anywhere inside),
  `queries-barrel-internal-reference` (the barrel may not name it at all).
- **Git-only invalidation** — a git mutation that can't change forge state
  (fetch, pull, checkout, switch, stash, whole-file discard) passes
  `localOnly: true` to `useRepoMutation`, which invalidates the repo subtree
  filtered by `isLocalRepoQuery` (`queries/local-query-filter.ts`): a query
  is local when it sets `networkMode: "always"` (the split the ratchet test
  `networkmode-local-queries` enforces), minus the overrides it names in
  `NETWORKED_ALWAYS_OVERRIDES`. The ratchet fails only on networked "always"
  reads it can recognize (named callees, the `forge`/`gh`/`jira` families,
  classified commands); any other networked read under "always" (a `fetch…`
  helper, a raw `fetch()`) can't be listed as-is, since an entry matching no
  recognized read fails as stale. Route its callee through a recognized name
  first (a `NETWORK_CALLEES` entry or a `forge`/`gh`/`jira` name; a misfiled
  command moves to `NETWORK_COMMANDS` or `MIXED_COMMANDS`), then list it in
  `NETWORKED_ALWAYS`, state `refetchOnReconnect` on the query itself, and add
  a repo-rooted key to `NETWORKED_ALWAYS_OVERRIDES`. Push, tag push and forge
  writes keep the whole-repo default, since a push moves PR heads and starts
  runs; reset, merge, rebase, revert and cherry-pick still take it for now,
  and hot working-tree ops keep their narrow `invalidate`. The window-focus
  pass refetches only active queries that are stale by their own staleTime
  or errored, never a blanket invalidation.
- **Fetch and pull wrappers move the other branches** — a new wrapper of a
  `git_fetch…` or `git_pull…` command in `src/lib/git/api/` awaits
  `gitFastForwardBehind(repoPath)` after it, or its command is listed with a
  reason in `RAW` in `scripts/fast-forward-routes.test.mjs`, which fails
  otherwise.
- **Whole-repo settles skip star history** — every whole-repo write settle
  (the `useRepoMutation` default via `filtersOf`, `invalidateRepoAfterWrite`,
  the update-from holder release in `queries/branches.ts`) carries
  `settlesOnRepoWrite` (`queries/repo-mutation-options.ts`), which leaves
  `repoKeys.starHistory` alone, since an infinite-query refetch re-walks every
  loaded page, and also leaves alone a board lens a date-shift chase holds
  (`shiftChasedLenses`, `queries/board-writes.ts`, matched by query hash), since
  a read landing mid-chase would have it write the server's older dates back. Star
  history's key ends in the series it reads, host and slug
  (`starHistorySeries`, from the forge status), and the backend reads only
  that series (`--hostname` pinned to origin's gh login spelling, refused
  while that login's host isn't the series host), so a write that re-points
  origin (fork, an `origin` set-url) moves the writing checkout to a fresh
  series through the forge status its settle refreshes; a sibling checkout
  moves when its own forge status refreshes. The writes that move its stars
  settle every cached series of it themselves: Star/Unstar through
  `invalidateStarHistory`, Explore's Star/Unstar through
  `invalidateStarHistoryForSlug`, delete and visibility through
  `resetStarHistory` (`queries/insights.ts`); a new write of that kind joins
  them. An
  out-of-band origin edit (terminal, MCP) moves the read once the forge status
  next refreshes; until then it reads the old series, never a mix. A failed
  older page is a marker page in the series, so the read stays a success that
  ages normally.
  A new bare `["repo", repo]` invalidation outside `filtersOf` takes the same
  predicate. A read that must not be re-walked by
  the offline park sets `meta: { [OFFLINE_PARK_META]: false }`
  (`src/lib/offline-park.ts`).
- **Push-like run recheck** — writes whose own default trigger starts CI for
  the code they touch arm `recheckRunsAfterPush` (`queries/push-writes.ts`) on
  success, because the run can appear, or flip status, after the settle-time
  read. They are: pushing commits or tags; renaming a branch on its remote
  (`useRenameBranchOnRemote`, `queries/branches.ts`, whenever its push landed:
  renamed or old name kept); opening, reopening or landing a pull
  request (origin-lens merge, GitLab arm-auto-merge) or updating its branch; a
  resolve push; publishing or deleting a release; publishing a repository;
  creating a linked branch on the origin lens; dispatching a workflow; and
  re-running, playing or approving a run. Out of scope: non-default activity
  types (ready-for-review) and other events (labels, comments, reviews, Pages
  builds). Deletion pushes and cancel are reasoned exclusions. Some arms also
  hand it `prChecksRecheck` (`queries/pr-actions.ts`), so the PR's checks
  rollup and the list's CI badges are re-read with the run lists. Create, the
  two resolve pushes (`useMergeRemotePr`, `useFinishRemotePrResolve`),
  update-branch (on accept and on the head move), reopen and merge name their
  PR. A plain push, re-run, re-run job, play job and approve name no PR and
  cover both lenses.
  A remote rename hands none: the name it pushes has no PR yet.
  Merge hands them because a Bitbucket fast-forward puts the PR's head sha on
  the base, and Bitbucket's checks read that sha's statuses; for any other
  merge it is a precaution. A later arm re-arms the per-repo timer, and its
  one fire covers every coalesced arm's reads. A remote-branch delete instead
  schedules `recheckListsLater` with `headDeletePrListKeys`, and a remote
  rename that deleted the old name (`renamed`) schedules the same re-read
  besides its run recheck (both in `queries/branches.ts`; GitHub closes a
  head-deleted PR asynchronously); a PR merge (unless queued), close or
  reopen and an issue close or reopen arm the same re-read with lens-scoped
  list keys, since the forge's list membership lags the row's own state. A
  merge also owes that re-read the lens's issue lists and issue detail
  reads, since the forge closes the issues a merge resolves after it
  answers. Its per-repo entry holds the union of the keys owed and fires ONE
  invalidation. Guards: `scripts/push-recheck-family.test.mjs` pins the arm
  sites (the run rechecks, keyed on the api callees; the branch-delete,
  remote-rename, merge, close and reopen list re-reads, which no other write
  schedules), and
  `scripts/push-writes.test.mjs` pins the union fire.
- **Remote state re-file** — a write that changes a remote PR's or issue's
  open/closed state (a merge unless queued, a close, a reopen) re-files that
  row in every cached list page of its lens on success, right after arming
  its delayed list re-read (it doesn't wait for that re-read to fire),
  through `patchRowState` (`src/lib/remote-state-filter.ts`) via the
  module-private twins `patchPrListState` / `patchIssueListState`: it
  rewrites the row's state only, never inserting or removing a row, and an
  untouched page bails so it keeps its identity. A merge of a native GitHub
  stack also re-files as merged the open layers below it, the set the cached
  PR details listed when the merge started (`cascadedStackNumbers`,
  `src/lib/remote-state-filter.ts`). One deliberate non-member:
  GitLab's arm-auto-merge (`useGlArmAutoMerge`) patches nothing even though
  arming can merge at once, because its void outcome can't tell armed from
  merged; the whole-repo invalidation covers an immediate merge. The
  src/-wide scan in `scripts/remote-row-state-wiring.test.mjs` pins every
  caller of the five forge state writes it can see; that test's header lists
  the shapes the scan can't see.
- **Landed-merge details** — a merge that landed (not queued) also marks the
  request's details through `markMergeLanded` (`src/lib/git/queries/prs.ts`),
  per QueryClient and keyed on the details query key, for `LANDED_MERGE_TTL_MS`.
  Each mark holds one QueryCache listener that keeps the STORED entry out of
  OPEN and MERGING for every writer (a read in flight at the mint, a mutation
  rollback, a manual `setQueryData`), patching in the same notify batch, so a
  synchronous observer can still see the OPEN first. Only an accepted fetch
  answer of CLOSED retires it (query-core marks `setQueryData` writes `manual`,
  a cancelled read stores nothing); the listener stops at the deadline, and the
  expiry invalidates the details once by exact key (an active view re-reads, an
  inactive entry is only marked stale). The details queryFn's overlay is a pure
  transform (OPEN or MERGING answers return as MERGED) that never touches the
  record or reads `signal`. While a GitLab MR's details read MERGING,
  `useGlMergingWatch` (`queries/pr-actions.ts`) polls the slim merge-state read
  under the view's own key every 2 s for up to 10 answers; an unlocked answer
  invalidates the details by exact key (joining a read in flight), and an
  unlocked MERGED marks the merge landed. The neutral PR states are OPEN,
  MERGED, CLOSED and MERGING (GitLab's `locked`); MERGING behaves as CLOSED in
  every list and align predicate, and its words come from `prStateWord` /
  `prPill` (`src/lib/pulls/pr-state.ts`).
- **Remote epoch** — the mutationFn of `useSetRemoteUrl`, `useAddRemote`,
  `useRemoveRemote` (`queries/remotes.ts`) and `useForkRepo`
  (`queries/repo-access.ts`) runs its command through `runRemoteWrite`
  (remotes.ts) over `trackRemoteWrite` (`src/lib/git/queries/remote-epoch.ts`):
  a per-QueryClient epoch for the raw checkout path bumps when the write starts
  (the command changes the remote before its call returns) and again when it
  settles, a failed one included, and the write counts as running in between
  (`beginRemoteWrite` returns the only settle, which counts once). At the
  settle `runRemoteWrite` drops every lens's labels list of the checkout
  (`repoLabelsKeyPrefix` in prs.ts, the prefix `repoLabelsOptions` keys under)
  and every checkout's by-branch pull request lookups (`["repo", *, "prs"]`,
  since linked worktrees share the remotes) ahead of the settle invalidation,
  since a cached answer may be the old remote's: it removes an entry nothing
  observes (a reset would leave an idle one empty with no gc timer) and resets
  an observed one. The labels queryFn itself fails an answer whose read a write
  crossed (`remoteUnchangedSince` over the epoch read before its call), so no
  old-remote answer lands during or after a write.
  Created-label records and landed-merge marks (`queries/prs.ts`) keep the epoch
  of their mint and read as absent under any other; those stay value compares,
  since nothing mints them while a write runs. Every continuation that captured
  the epoch asks `remoteUnchangedSince` (an equal epoch AND no write running),
  never its own compare: `useCreateLabel` at success and after its cancel
  (moved: one exact re-read and no list write), `useMergePr` before its landed
  side effects, `useGlMergingWatch` before it marks, `RemotePrView`'s queued
  record, the picker's create before it lists or picks the label, and
  `LabelsPopover`'s close, which sends nothing once the remote may have moved
  since the open. The label writes carry the epoch they were drafted under in
  their variables (`CreateLabelVars` from the create form's open,
  `EditLabelsVars` from the detail picker's open), and each mutationFn throws
  unsent when `remoteUnchangedSince` is false immediately before the forge call,
  which also covers a write parked offline and resumed after a change; the
  backend resolves the remote when the command runs, so a remote write that
  starts after that check is not covered. Uncovered: the unwired remote
  writers (publish, repository delete, rename, transfer), a sibling worktree
  of the same repository, and a remote changed outside the app.
- **Run-scoped forge reads** — an automation pass shares its diff and each
  action's review-activity read, and an interactive review run shares its one
  review-activity read, through `createRunReads`
  (`src/lib/automations/run-reads.ts`): single-flight, rejection-evicting, and
  entries the run's own delivery can change are evicted after each action that
  ran. Consumers never mutate a shared result.
- **Forge diff read limit** — whether a forge pull request diff was cut
  at the backends' read limit is decided in one TypeScript place,
  `reachedForgeReadLimit` beside `FORGE_DIFF_READ_LIMIT_BYTES`
  (`src/lib/ai/forge-diff-limit.ts`, KEEP IN SYNC with read_forge.rs's const
  and the `reached_limit` check in `pr_diff_for_path`): a forge diff's
  `truncated` flag and the review tools' read-limit notes read it, never an
  inline byte count.
- **PR diff by file** — both `pull_request_diff` tools (the HTTP one in
  `src/lib/ai/review-tools.ts`, the MCP one in
  `src-tauri/src/mcp_server/read_forge.rs`) take an optional `path` and return
  the sections it matches, deciding in one split of the diff (`matchingParts`
  / `matching_parts`). One naming rule serves labels and lookups, so the file
  a marker names is the file a lookup returns. A section's names are
  `sectionNames` / `section_names` (`src/lib/git/diff-split.ts`,
  `src-tauri/src/mcp_server/read_forge.rs`): its decoded new name
  (`sectionFilePath`: its `+++ b/` line, else its `rename to` / `copy to`
  line, else its header) and its decoded old name (`sectionOldPath`). Both
  read complete lines only (`completeLines` / `complete_lines`): git ends
  every line with `\n`, so a final line without one is a fragment the forge
  read limit cut, and no name is read from it. A cut `+++`, `rename to`,
  `copy to` or old-name line leaves the section named by its complete lines;
  a cut header leaves the fragment no name, so it gets no file row and no
  lookup match, and the budgeters label it by its header line. With no
  complete destination line, a complete `rename from` / `copy from` line
  fixes where the header's a-side field ends, else a complete `---` line's
  name does (cut at its first TAB; `/dev/null` fixes nothing); without
  either, a bare header with several space-led `b/` candidates names no file
  when a complete line shows a rename or copy (which never keeps its name,
  so the equal-name split is no answer either) or when the header is the
  section's only complete line (the cut may have taken the `similarity index`
  line that would show one) or, lacking an equal-name split, only `old mode`
  / `new mode` lines follow it (git writes a rename's mode lines before its
  similarity line, and only a rename or copy has differing names; with the
  split, those lines are also a whole pure mode change, which keeps the
  split), since any choice of separator there would be a guess. Both splitters
  (`splitIntoFileSections` / `split_into_file_sections`) read those
  names once and carry the label built from them (`nameLabel` / `name_label`;
  `markerLabel` / `marker_label` is the same label for a whole section) into
  the budgeters' truncation markers (and truncate.ts's omitted-file list; the
  Rust recipes list no omitted files). The label is the new name, else the old
  one, else the header line: printed raw, or in git's C-quoted form
  (`quoteCStyle` / `c_quote`, the `core.quotePath=false` shape) when the name
  begins with `"`, holds a C0 control or DEL, or is blank (only space, TAB,
  LF, CR, VT or FF), so a raw label is never read as a quoted request or a
  refused one. For a file whose own name is a fully quoted string, or blank,
  that quoted form is the form to use (not the only one: a quoted name that
  doesn't decode strictly is also reached plain, and `diff_refs` reaches
  `"all"` as `./"all"` too), and the tools' path parameter, tool description
  and missing text say so in both twins and the case file. Both `diff_refs`
  twins state the quoted rule too, without the blank clause, since
  `diff_refs` refuses a blank resolved name. The low-value filter reads the
  decoded name. A request resolves through `resolveRequestedPath` /
  `resolve_requested_path`: a fully quoted request that `decodeQuotedPath` /
  `strict_unquote` decodes under git's strict `unquote_c_style` escape set to
  UTF-8 without a NUL becomes that name, and anything else is matched
  literally; a part matches when its new or old name equals the resolved
  request, an empty one matches nothing, and a miss names the request as sent.
  A C-quoted name whose bytes are not UTF-8 matches nothing, though the part's
  other name still can (`strictSectionNames` / `strict_section_names`).
  There is no header alias and no retry. The permissive `unescapeCQuoted` /
  `unescape_c_quoted` stays for diff text only (private to its module). Both
  `diff_refs` tools take an optional `path` too: `refusedDiffRefsPath` /
  `refused_refs_diff_path` (git/compare.rs) refuse it before any IPC or git
  call, the tool layer refuses its resolved name again when resolving changed
  it, then always asks the Windows backslash rule of the resolved name
  (below), and reads once.
  Both routes read through `pinned_path_diff` (same file) with the resolved
  path and revisions already pinned, so its reads see one snapshot of each
  side however a ref moves meanwhile. `refs_path_diff`, the MCP tool's entry,
  pins each side to the object id it names (one `rev-parse` each; a side that
  names none passes as given); the `git_diff_between_refs` command hands over
  the commit ids it peeled, and answers `missing` when a side names no
  commit. It runs up to three reads, each ending its revisions with `--`: a
  selection listing that asks git which changed paths the literal pathspec
  selects (an empty one ends the call there, after the pinning reads and this
  one), a full `--name-status -z -M` listing for the rename pairs (a pathspec
  limits the diff before rename detection, so one read can't do both), and
  the content read over
  `path_diff_specs`: the request's own pathspec, the out-of-selection side of
  each rename it touches (its partner), and an `:(exclude,literal)` spec for
  every other changed path under a partner, one neither selected nor a
  partner, so a file-and-folder swap adds no unrequested file. A partner is
  left out when a name it needs is not UTF-8 or, on Windows, holds a
  backslash; when an exclusion would hide a selected path or a partner; or
  when its specs would take the content read's whole argument list past
  `CONTENT_ARGV_BUDGET_BYTES` (each argument, the fixed options and revision
  ids included, counted by `quoted_arg_bytes` at its worst-case Windows
  quoting, under the command-line limit with a margin). When any partner is
  left out, the content read takes `--no-renames`, so every rename in that
  answer comes back unpaired rather than paired by git over the narrowed set.
  On Windows git reads a backslash in a pathspec as a separator (so `old\name`
  would select `old/name`), so both `diff_refs` tools refuse a resolved name
  holding a backslash there, telling the agent to use `/`
  (`refused_backslash_name` / `refusedBackslashName`, a predicate apart from
  the platform-neutral one, run by `git_diff_between_refs` before its reads
  and in `refs_path_diff` too). The MCP server is bound to its `--repo`, or
  the folder it started in when none is given, and keeps a subfolder:
  `diff_refs`, `commit_diff` and `working_diff` take `path` relative to that
  folder and answer with repository-root names, so a rename from outside the
  folder reads as an add. Each of their content reads passes `--no-relative`,
  so a user's `diff.relative=true` neither names the answer's files from
  the folder nor drops the files outside it; their explicit `--relative`
  probes already outrank that setting. `read_file`'s working-tree arm joins
  onto the bound folder while its `ref` arm reads `rev:path` from the root,
  except that git resolves a path starting `./` there from the bound folder
  (`read_file` refuses a path with a `..` segment before git sees it);
  `file_history`
  names entries from the bound folder; `toplevel()` (mcp_server/mod.rs)
  anchors the root where a tool needs it. One convention for every path tool
  is a recorded limit with a backlog entry. Both suites read one case file
  (`src-tauri/src/mcp_server/pr_diff_path_cases.json`, keys including `diff`,
  `sections`, `lookups`, `requests`, `generated`, `oversized`, `diffRefs` and
  `cuts`; `generated` is real git output that a Rust test checks against a
  repository built by fast-import), so a change to a decoder, a label or the
  refusal set moves its twin and that file in the same change.
- **Mutation identity pinning** — every mutation is constructed through
  `useMutation` from `@/lib/started-mutation`, never react-query's own (guard:
  `raw-react-query-mutation`, with `started-mutation-present` pinning the
  helper's path). It snapshots each mutation's options into the context
  react-query builds once per execution, so a mutation's mutationFn and option
  callbacks are the ones in effect when it started (the observer's options at
  the `mutate` call; a per-call `mutate(v, { … })` callback is fixed at the call
  anyway), however its host re-renders before it settles: a write parked
  offline lands on, refreshes and patches the repo/PR/lens/link it started on.
  `scope` and `gcTime` are not snapshotted (query-core reads them off the live
  options), so a `scope.id` derived from render state would follow a switch.
  The helper's `meta` key (`STARTED_KEY`) is reserved (wrapping throws on
  any other options carrying it), and client mutation defaults are banned,
  since its trampolines shadow them: the `mutation-defaults` guard fails
  any use of the client's defaults API and any `defaultOptions` beyond a
  `queries`-only literal. Every `getMutationCache()` call leads straight into a
  member that makes no mutation (`getAll`, `find`, `findAll`, `subscribe`,
  `hasListeners` or `clear`), never `build(…)`, which makes one the helper never
  saw (guard: `mutation-cache-access`; its one exemption is the reference
  `useMutationCacheSnapshot` holds in `queries/internal.ts`, pinned to its exact
  statement). The snapshot can't reach a mutation not yet started: a
  handler that calls `mutate` after an await, or from a confirm whose state
  outlives a switch, builds from the observer's CURRENT options, so it must
  record the repo when it starts (a dialog: when it opens) and refuse through
  `refuseIfSwitched` (`@/lib/stores/notifications`, beside `landedIn`) at the
  point the write would start, passing its outcome and, once the prompt is gone,
  a `when` lead (the reference is `doResetToUpstream` in SyncControls.tsx). The
  exception: a host keyed on `useRepoVisitKey` has one repository for its whole
  life, so its late write may go out for that repository, naming it through
  `landedIn` (`pushLanded` in useCommitSubmit.ts). Copy that can't take that
  shape (a partial-state error, or a "Didn't <verb> …" line kept in step with a
  twin) reads `landedIn` once and builds its message from that one result's
  `live` and `away` (`closed` picks "you closed the repository" over "you
  switched repositories"; the publish twins don't yet).
  The shared confirm store covers the prompt window once the switch applies (a
  repo-scoped `ask` resolves `false` on a switch), so a per-site stamp is for
  writes started after a NON-confirm await, or after further awaits that follow
  the answer. The store stamps the repo at ASK time, so a caller whose repo
  predates an earlier await (a render-time closure, as in CommitDetailView's
  `doCherryPick`) keeps its own `refuseIfSwitched` after the ask. A view whose
  repo can be a worktree rather than the open one compares its own prop instead
  (`useRefuseIfMoved` in `src/features/repository/use-refuse-if-moved.ts`, shared
  by the two conflict views). `refuseIfSwitched` passes again after a switch
  away and back, so a confirm that closes on a switch drops its own session
  (an effect on the repo, marked as switched; an unmount cleanup) and the
  step that resumes raises the same notice through `notifyRepoChanged` for
  the switch, or its dismissal line after an unmount (the reference is
  `doDelete` in BranchSwitcher.tsx). A `useRepoMutation` whose mutationFn or
  callbacks close over repo/lens AND whose host survives a repo switch passes
  `identity: ["<op>", repo, lens]`, which scopes the HOLD: a changed key hash
  detaches the pending mutation at the switch, so the new repo's controls don't
  read the old repo's write as busy. Callers must consume the promise
  (`mutateAsync`), since the observer's `isPending`/`data` go idle at the
  switch. Exemplar: `useCreateIssue`; a plain `useMutation` spells the same
  pin `mutationKey:`.
  Guard: `mutation-identity-pinning` ratchets the cache-seeding sites and the
  create-family ones it can see by NAME, following delegation one level inside a
  module. It scans the git-queries package, `lib/jira/queries.ts` and the local
  PR/issue query modules (both local wrappers key unconditionally,
  `["local-pr" | "local-issue", op, repo]`; a wrapper keyed through an optional
  parameter would oblige its delegating call to pass one) — a repo-scoped create
  written anywhere else is unratcheted, and the wider class stays a review
  concern. The creates `useAddRemote`, `useAddCollaborator`, `useAddSubmodule`,
  `useAddUserWorktree`, `useAddMrSpentTime` and `useForkRepo` (repo-access.ts —
  RepositoryMenu reads its observer as the re-entry guard) stay unpinned BY
  DECISION: their callers read `isPending` as a re-entry guard, which a pin
  idles, so the isPending → cache-reader migration comes first.
  (`useSubmitReview`, `useAddIssueSpentTime`, `useAddDiscussionComment` and
  `useForkRepoByName` — a different hook from `useForkRepo` — are pinned, their
  re-entry guards on mutation-cache readers.) A cache WRITE
  (`setQueryData`/`setQueriesData`) in `onSuccess`/`onError`/`onSettled` keys
  from the callback's own parameters, never hook scope. The snapshot already
  runs the settle callbacks in effect at the start, so this is defense in depth:
  `onMutate` runs once at mutate time and its result rides the mutation's own
  state, which would still name the right entity if a settle ever ran through
  other callbacks than the ones `onMutate` ran with (no path does: react-query
  re-executes a mutation outside its original execution only after hydration,
  building it from mutation defaults rather than a render's options, and nothing
  here hydrates). Build the key in `onMutate`, return it in the context, read it
  back (`useSetRepoStar` is the reference). The carve-out is a pinned
  `useRepoMutation` seed: it has no `onMutate` to key from, so it relies on the
  snapshot (`useCreateIssue`, writing through `insertCreatedIssue`, is the live
  instance). Context-keying needs no pin of its own, so `isPending`
  stays live — but the pin rule above is separate and still applies: an EXPORTED
  repo-scoped hook whose `onSuccess` seeds the cache keeps its mutation key
  however the seed is keyed. Guard: `settle-cache-write-identity`, over the
  same modules; a write through a helper, a callback passed by name, and
  `useOptimisticCacheMutation`'s `reconcile` stay review concerns (the check's
  message lists the rest).
- **Pending-write holds** read the mutation cache through
  `useMutationCacheSnapshot` (`queries/internal.ts`) with a caller-memoized
  `select` (`useCallback` over stable deps: primitives or module-level
  constants), never `useMutationState` (its ref goes stale across an
  `<Activity>` hide) and never the observer (it tracks only its latest
  call). The pure projection goes in an import-free module (`pr-writes.ts`,
  `board-writes.ts`). A projection that CASTS the variables
  casts through the same exported type the mutation's generic uses
  (`ThreadWriteVars`, `DiscussionUpvoteVars`), so a renamed field fails to
  compile; the runtime-guarded readers (`boardWriteVars`, `pendingPrWriteTarget`,
  `releaseWriteTag`, `usePendingStatusUpdateWrites`) `typeof`-check each field
  instead. A per-record write in a `[family, kind, repo]` family is read with
  `usePendingRepoWrites` + `pendingWriteMatching` (typed twins:
  `pendingIssueWrite`, `pendingDiscussionWrite`), matched on the record its
  variables name.
- **Branch-push family** — a branch push and a remote rename share one mutation
  key (`branchPushKey`, `queries/push-writes.ts`), so every hold that
  reads the family (`usePendingBranchPushes`, `refuseWhilePushRuns`,
  `refuseWhileBranchPushes`) covers both. `pendingBranchPushesFor` reads a
  rename (`RemoteRenameVars`) as TWO states, the old name and the new, marked
  `renaming`: the row carries either one while it runs. A new write that sends
  a branch, or holds the repository's network lock for as long, joins the
  family instead of growing a hold of its own. A push the user asked for ahead of
  time, with no press to answer (`pushLanded`, the push after a commit), waits
  its turn through `branchPushesSettled` (`queries/sync.ts`) and still asks the
  refusals right before it sends; every other route refuses while a push runs.
  The one route the family leaves open is the rename dialog on a branch whose
  own remote rename runs in this checkout, which shows the running state. Both
  halves carry the exception: the render-time hold (`renameHoldKindOf`,
  `src/features/repository/RenameBranchHost.tsx`) and the fire-time refusal
  (`refuseWhileBranchPushes`' `exceptOwnRename`).
- **Pushing or renaming a branch from another surface** — a plain push of a
  branch row goes through `usePushBranch`
  (`src/features/repository/use-push-branch.ts`), which needs no checkout of the
  branch: `holdOf(row)` is the reason to show, `push(row)` refuses with the same
  sentence and never publishes, and `runPushBranch` is the branch menu's own
  entry. Pass the main repository's path, never a session's folder, whose hooks
  an agent can write. A sentence that says where a push goes takes the place's
  name from `remotePlaceName` (same file), never `providerLabel` of a status
  that named no provider, which reads "GitHub". The rename dialog opens through
  `RenameBranchHost`, mounted with `branch={null}` while closed, and its opener
  carries both halves of `useRenameBranchHold`: `holdOf` for the control and
  `refuse` at the press. It doesn't close on a repository switch: the opener
  drops `branch`.
- **Why a forge pull request can't be created here** is `forgeCreateHold`
  (`src/features/pulls/create-pr-hold.ts`): a `kind` to key on and the sentence
  to show. A surface that offers Create shows the forge's item held with that
  reason, never silently the local one in its place; only `noRemote` leaves the
  local one alone, and for a session also a provider the app names whose
  `mrCreate` isn't implemented (`isForgeUnable`,
  `src/features/agent/conversation/use-end-actions.ts`).
- **Record-scoped pending** — a detail view or strip that one mounted instance
  reuses across records (the roster is the guard's `MEMBERS` list, below; a new
  reused view joins it in the same change) never reads a mutation observer's
  `isPending`/`isPaused`: that is instance state, so the next record shows the
  previous one's spinner or held control. It reads the cache per record (the
  bullet above). A run spanning several mutations takes a submit-time record
  slot `{repo, …id}` behind a one-run gate (the promote dialogs' `pendingPub`);
  a non-idempotent local write that must hold from the click, before the
  batched cache notification lands, adds a slot set as an object token and
  cleared compare-and-clear, so one press's settle never frees another's
  (LocalIssueView's `statusSavingFor` is the reference). Guard:
  `scripts/check-reused-view-pending.mjs` scans the member files, with reviewed
  allowlist entries pinned to their enclosing function and binding (query
  reads, repo-wide working-tree writes, mounts keyed per record); a plain
  `useState` busy flag and a view outside its member list stay review concerns.
- **Plugin-store open/reload** — an app-data store opens via
  `memoizedStoreLoader` and re-reads via `reloadToleratingEmptyStore`
  (`src/lib/plugin-store.ts`), never a hand-rolled `??= load(storeName(…))` or a
  bare `store.reload()`: the former memoizes a REJECTED load (store dead until
  restart), the latter swallows an unreadable file and saves the cache over it.
  The `hand-rolled-store-open` guard allowlists the relocate migration alone.
  The plugin drops the error of its own first load, so the opener re-reads a
  store whose memory is empty after it, once more after a pause, and tells its
  `onOpen` hook how the file was; a store that still can't be read is closed and
  its open rejects, so the next call reads the file again. For a store the opener
  opened, the tolerant reload hands a damaged or missing file (for
  `settings.json` a zero-byte one too) to the `app_store_set_aside` command,
  which moves a damaged one to `<name>.damaged`, writes in its place what memory
  holds (for `settings.json` the mark of a loss, when that is nothing), and
  rejects for a missing one that is only out of reach (a dead link, a drive
  that is away: the plugin reports both as missing). When the step saved
  the values in memory again, nothing is re-read, since that could drop what a
  writer has staged; otherwise the reload reads once more and goes by what the
  file holds. It saves nothing itself, takes no lock (but for the two stores
  below), and so changes the file from readers too. It rejects, without a
  second read, when the step fails.
  For a store it did not open, it tolerates a missing or zero-byte file and
  rejects for a damaged one.
  The `raw-store-reload` guard allowlists two files. `writeWithRollback`'s own
  `reload({ ignoreDefaults: true })` (below): the tolerant reload treats a
  missing or empty file as success without touching memory, so the failed
  values would stay; the raw one rejects there and the helper falls back to
  its pre-write snapshot instead. And the relocate migration's reloads
  (`src/lib/repo-data-migration.ts`): re-homing writes back unconditionally,
  so the tolerant reload's tolerate-or-rethrow decision isn't the guard it
  needs. Of the stores walked there, only the two in `SAVED_WHOLE` also move in
  their own module's queue, on the store that module has open;
  `scripts.json` and `repo-tabs.json` move elsewhere, in theirs. Every opener
  passes `storeLoadOptions(file)`: autosave is off unless the file is in
  `AUTOSAVE_STORES`, so each write force-saves or its file joins that list
  (pinned by `scripts/plugin-store-rollback.test.mjs`).
  `local-prs.json` and `local-issues.json` (`SAVED_WHOLE`) are saved whole:
  `save()` runs the `app_store_save` command, which replaces the file only once
  the new version is complete. Every opener passes its store through
  `savedWhole`, the relocate migration included: the plugin's own save beside a
  replacing one would fill a file nobody sees. Rust has the same list and refuses
  any other store, and one that was closed since: change both lists and the
  command's arguments together (`scripts/stores-saved-whole.test.mjs`).
  A damaged or missing file of theirs goes to `app_store_set_aside` only after
  the page has asked for the store's lock, and nobody asks for it from inside it:
  a re-read outside it passes `isUnlocked`, and both modules open their store in
  their queue ahead of every operation, never under the lock.
  `savedWhole` also marks the store (`isSavedWhole`), and `writeWithRollback`
  never saves a marked one after a failed write: the file is as the last whole
  save left it (a write that first moves an old key saves twice), and memory
  goes back to the file or, if that can't be read, to what it held before,
  approvals included.
  Memory may stand in for a lost `local-prs.json`, an approval in it never does.
  The page's write over an empty or missing file drops them first
  (`dropApprovals` in `src/lib/pulls/local.ts`) and always saves, also when it
  changes nothing; the Rust repair drops them itself. An operation that rejects,
  sets a damaged file aside or drops approvals over a lost one re-reads every
  `["local-prs"]` list by itself; a plain re-read of a whole file re-reads none.
  A relocate's move of either store that failed re-reads every list of its kind;
  one that worked re-reads only the lists under the new key (`readsUnder` in
  `src/lib/git/repo-identity.ts`). The app can still be on the old location then,
  and whatever acts on its list would take the moved records as deleted.
  The sweep of resolve worktrees (`useCleanupResolveWorktrees`) keeps the paused
  merge of any record and the unfinished update of an open one, under whatever
  key (`listEveryLocalPr`), since a refused move leaves the open repository's
  records under its old key. A missing name is no permission, since the file can
  be damaged, lost or an older copy, and each half of the hook asks something
  else. For the sweep, the command takes an unnamed checkout only once
  `is_done_with` (git/ops.rs) finds nothing in progress in it, no changed or new
  file that git shows, and no commit its HEAD is at, or was at by its log, that
  no branch, tag or remote has, and a read that fails keeps it. A new way for
  such a checkout to hold unfinished work joins that function. On every list,
  the hook discards the open update of a record that left it only when this
  window deleted the record that named the update (`takeUpdateDeletedHere` in
  `src/lib/pulls/local.ts`, marked in the queue once the delete was saved; one
  delete allows one discard, and none once a list read after it shows the update
  again) and no record under any key names it now. It goes by a status only when
  that says `closed` or `merged`, so a record with a missing or unknown one is
  left alone. The automatic fast-forward and the rename dialog ask first whether
  a move to the repository is still open (`isMoveOpenTo` in
  `src/lib/open-moves.ts`); a new act that goes by a missing local pull request
  does the same.
  `listLocalPrs` and `listLocalIssues` read in the same queue as the writes, so
  a list never shows a change whose save can still be refused, and nothing that
  runs in that queue may wait for a list.
- **Plugin-store writes take the cross-process lock** — a store a second app
  instance (or the MCP server) can write wraps its read-modify-write in
  `withAppStoreLock` (`src/lib/app-store-lock.ts`): identity/git resolution
  BEFORE the lock, reload → mutate → forced `save()` inside it, all within the
  module's serialize queue. Advisory and fail-open; cold-start instances skip it.
  Everything after the entry reload, the forced `save()` included, runs inside
  `writeWithRollback(store, …)` (`src/lib/plugin-store-rollback.ts`), returned
  from the lock callback: a failed write restores the store when it can (from
  disk, else from its snapshot; when both fail, nothing is restored or saved)
  and rethrows the original error, which callers' error handlers match on.
- **Per-repository records** follow `src/lib/deleted-branches/store.ts`: keyed
  by `repoIdentityStrict`, written under `withAppStoreLock` with the tolerant
  reload and `writeWithRollback`, registered in `repo-data-migration.ts` and in
  `scripts/app-store-lock.test.mjs`'s ADOPTED roster — a record that skips one
  strands across worktrees, races another writer (a second app instance, or
  the MCP server for a store it writes) or orphans on relocate.
- **Settings files that people edit by hand** (`.gitdesktop/branch-rules.json`,
  `.gitdesktop/syntax.json`) — when GitDesktop reads one, a broken value costs
  only itself; everything else in the file stays in force. A strict check in
  front of the read would switch off the whole file, a protection against
  deletion included. When it saves, it refuses to write over a broken value
  that it would lose, and says what to fix. Every field it doesn't know stays in
  the file, at each level, since a colleague's newer version may have written
  it. A save of a whole draft also compares the file with what the draft was
  started from, since a pull or a repair may have changed it; a save of one
  entry writes only the fields that were edited. An entry is found by what it
  holds before its id, since a pull or a merge can give the id to another one;
  the id decides among several that hold the same, and for a language that a
  colleague changed, but not once a pull left it to one that the page showed as
  another. Reading gives an entry without an id, or with one that another entry
  has too, its own, the same at every read. A form that names a broken value,
  as Branch rules does, reads the file again every few seconds, so that a
  repair counts by itself. Where a save counts before it is written, as there,
  every read answers with what is being saved until then, since the old file
  would replace it (`rulesBeingSaved` in
  `src/lib/branch-rules/queries.ts`). Models: `parseSharedBranchRules`
  (`invalid`) and `saveSharedBranchRules` in `src/lib/branch-rules/store.ts`,
  `parseSyntax` (`whole`) and `withOwnIds` in `src/lib/syntax/store.ts`,
  `findShown` in `src/features/settings/SyntaxSection.tsx`. To prove a change
  to the reading, compare each reader's answer with the last release's, one
  reader at a time; to prove a save, check that what nobody edited is still
  there.
- **A local pull request's approval is for one commit** — it counts only while
  `approved` is exactly `true`, `approvedCommit` is a full object id, and the
  head branch is on that commit. `src/lib/pulls/approval.ts` and
  `approved_commit` in `src-tauri/src/local_prs.rs` hold the same rule: change
  both. The page (by `git_local_pr_head_tip`), the merge and the MCP approve
  read the head's commit through `branch_tip_sha`; the hold after a fetch
  compares the commit its own listing gave. The page reads the approval
  through `approvalState` and clears it with `clearApproval`, which takes the
  commit away with the mark. `merge_local_pr` lands the approved commit itself
  and looks at the branch again right before the base moves. Guard:
  `raw-local-approval-read`.
- **Settings writes seed the cache** — component-started settings writes go
  through the `src/lib/settings/queries.ts` hooks, and any new settings
  `useMutation` spreads `...settingsSeedCallbacks(queryClient,
  settingsKeys.settings)` (`src/lib/settings/heal.ts`): a resolved write leaves
  its committed snapshot cached even when the re-read fails, unless a newer
  settings mutation started. Raw api writers that bypass the hooks invalidate
  the cache themselves. The queries.ts pin in
  `scripts/settings-cache-seed.test.mjs` enforces the spread. Every optimistic
  single-field settings writer goes through `useSettingsFieldWriter` (same
  file); `zoom` and `editHistoryOrder` keep field-only patch writers of their
  own. Each such field is in `PATCH_OWNED_SETTINGS` (`src/lib/settings/api.ts`),
  which `saveSettingsMerged` re-pins from disk and the Settings draft omits, so
  no whole-snapshot save writes it; a new field joins that list. The writer
  keeps the field's owed value in the cache until its last write settles and
  the settings read running at that settle lands. It cancels no running read
  itself; the newest write's success re-read (the seed's invalidate) replaces
  one still running. On failure it restores only its own field onto the
  cache's latest value: the field's owed value, which is the newest pending
  write when it is newer than the last write that succeeded, else the settled
  value, never a whole pre-write snapshot (guard
  `settings-whole-snapshot-rollback`). A theme write (`useApplyTheme`) applies
  the theme in the same task, and its restore too; boot reconciles the mirror
  once (`main.tsx`'s settings read), and the root follower
  `useThemeFollowsSettings` applies every later change the cache shows (a
  re-read, another window's included). `scripts/settings-cache-writers.test.mjs`
  pins where that cache entry is written.
- **Settings in doubt** — whether settings are the user's is asked through
  `settingsDoubt` / `refuseInDoubt` (`src/lib/settings/trust.ts`), of the object
  the values came from, never through `isUnchecked`, which drives the notice,
  tells a Settings save whether to answer it, and sends `loadSettings` through
  the writers' queue to read the file again. So code inside a settings write
  calls `readSettings` (private to `settings/api.ts`), never `loadSettings`,
  which would wait for the write it is in. An AI request asks the object its
  provider came from, before a key is read (the `ungated-ai-request` check is
  the ratchet), and `aiExcludePatterns` takes the whole settings object. A new
  surface whose default is less careful than what a user may have chosen gates
  on it too, and an automation poller gates before it marks a head as fired.
  `keepSettings` is called only by the notice (`SettingsResetNotice`) and by
  the Settings form when the notice was due at the press, each reading the
  settings again after it.
- **Per-record repo scope** — a record offered per-repo-or-globally carries a
  `scope` string: the `"global"` sentinel (also the absent-value default) or
  an identity key. Reads match BOTH key forms (raw + identity, most-preferred
  last); writes fold raw→identity; an UNKNOWN scope fails closed (never widens
  to global); the owning store re-homes old-path keys on relocate, inside its
  own serialized write. Two instances: `settings/mcp.ts` (`serverScope`;
  `rehomeServerRepoKeys`, run by `relocateRecentRepo` on the settings chain)
  and `scripts/scope.ts` (`taskScope`; its re-home is `rehomeTaskScopes` in
  `scripts/store.ts`, run from repo-data-migration.ts) — deliberate mirrors of
  each other, not a shared import.
- **Repo-identity observers** — every observer of `["repo-identity", repoPath]`
  spreads the ONE factory `repoIdentityQueryOptions`
  (`src/lib/git/repo-identity-query.ts`), never an inline query: its strict
  queryFn REJECTS on IPC failure, so a transient error retries instead of pinning
  the raw-path fallback for the session. Three steady states, not two — resolved,
  pending, and a MOUNTED observer sitting on `isError` with no data until a
  remount: a consumer gating on `data !== undefined` must treat the error as
  settled (fall back to the raw path, the key the swallowing `repoIdentity` and
  the disk loaders use) or its gate never opens. A store's WRITER takes
  `repoIdentityStrict` unless its reads heal through a `foldIdentityKey` fold
  (once per session; the two local-record stores move the raw key on every write,
  through `moveToIdentityKey`):
  swallowing in a fold-less writer mints a record no healed read consults (the
  exemplar is `conversation-filters/store.ts`); loaders may still swallow, since
  a defaults read costs one session, never a strand. `pnpm run checks` fails the
  `inline-repo-identity-query` guard on the key spelled anywhere but the factory.
- **Hydrate gating** — a `hydrate` that swallows its read must NEVER set the
  ready flag, and a snapshot write gates on a RESOLVED `hydrate()`, not on the
  flag: `memoizedStoreLoader` retries after a transient failure, so a store
  marked ready on an empty read will write that empty snapshot over data it
  never read (re-attempting on the write path is what makes it self-heal).
  Every store's open rejects while its file can't be read, which is what makes a
  `hydrate` over its `getStore()` reject. A query over a store spreads
  `rereadWhileUnread` (`src/lib/unread-store.ts`), since an always-mounted
  reader never remounts, and its consumers ask `isUnread` / `isFirstRead` (same
  file), never `isError` / `isPending`: those flip with every re-read. A form or
  list over it shows `LoadFailed` (`src/components/load-failed.tsx`) in place of
  its controls while unread. `repo-lens` alone answers a default (its reason is
  at `loadRepoLens`). `useDeletedBranches` alone doesn't spread it: it runs only
  while Recover lost work is open, which has a failed arm of its own.
  The flag alone suffices only where the state provably cannot change before
  the read lands — `agentNumber`, whose `ensure` won't mint while it's false.
- **Ref names vs short refs** — HEAD's branch comes from
  `git::branches::current_branch_name` (or `current_branch_ref` for a rev
  position), never `rev-parse --abbrev-ref HEAD`; ref lists read `%(refname)`
  and strip exactly `refs/heads/` / `refs/remotes/` / `refs/tags/`, never
  `%(refname:short)`. git's short forms disambiguate (`heads/<x>`,
  `remotes/<r>/<x>`, or the full ref) whenever a tag or other ref shares the
  name, so a NAME use (comparison, branch argument, config key, refspec, forge
  API) misroutes. A REV use keeps git's form or the full ref, never a stripped
  bare name, which resolves to a same-named tag first. `symbolic-ref` also
  answers on an unborn branch — a site that must refuse before the first commit
  checks `git::history::unborn_head`, which errs on a non-repository or an
  unresolvable detached HEAD, and on git 2.43+ on a corrupt branch ref too
  (`branches::head_is_unborn` still reads any failed probe as unborn).
- **Branch names as revs** — a branch name never reaches a REV position (a
  range, a `^{commit}` peel, a rev-taking argv, a `fetch` refspec source) bare:
  gitrevisions resolves a same-named tag first. Resolve it via
  `git::branches::branch_first_rev` (once per side for a pair; inside
  compare.rs, `local_branch_revs`) or read the tip sha via
  `git::branches::branch_tip_sha`. A caller holding a FULL commit id passes
  `<id>^{commit}` (on the frontend, `commitRev` in
  `src/lib/git/ref-name.ts`): no ref name can match it, so it passes through
  as that commit, while a short id can still read a same-named tag. Frontend
  composes pass `refs/heads/…` / `refs/remotes/…` as the rev and keep the
  short name for display.
  `<branch>@{upstream}` stays bare — git looks that name up as a branch and
  refuses the `refs/heads/` spelling (measured, git 2.51.1)
  (guard: check-rust-invariants check G).
- **Listed values latch per name** — a list that later acts on a value it
  measured (Clean up's delete at each listed tip) latches it the way
  `useListedBranchTips` (`queries/branches.ts`) does: the first successful read
  wins, names that appear later are read when they appear, and the action holds
  while a read is pending or failed, so it never acts on a value re-read since.
- **Agent stream notices** — a `notice` event of a review run goes through
  `noticeEffect` (`src/lib/ai/agent.ts`), whose `note` is the text to show, or
  null (an agent session gets its notes from the engine, as `note` items). A
  review run takes notices through `onNotice`, the panel's through
  `streamAi` and an automated review's through `runCliStream`
  (`src/lib/automations/runner.ts`); either forwards only a notice whose
  `noticeEffect` note is non-null. The `agent_review` command also returns the
  run's notices beside its terminal, and `runAgentReview` passes them to the
  channel gate's `finish`, which first delivers any the channel did not when
  it replays a returned terminal (`src/lib/ai/stream-settle.ts`). The
  review store keeps the distinct sentences as `ReviewEntry.notices`
  (`src/lib/stores/reviews.ts`), saves them with a completed review
  (`PersistedReview.notices`, read through `reviewNotices`), and the panel and
  Previous reviews render them through `ReviewNotices`
  (`src/features/pulls/ReviewHistory.tsx`) as warning paragraphs above the
  review text; a manual post (the panel or Previous reviews) leaves them out of
  the body, and an automated post carries them on one `Reviewer warnings:`
  line, written by `buildAiCommentBody` (`src/lib/ai/comment-branding.ts`).
- **AI prose and the user's folders** — every AI stream whose output is prose
  goes through `createRunCleaner(repoPath)` (`src/lib/ai/own-folders.ts`)
  before it is shown, saved or posted, API providers included. It takes every
  folder of the user's that the run reads, its repository and its review
  worktree: `repoPath` is the run's, never the open repository's, and a run in a
  worktree passes that folder too, `createRunCleaner(repoPath, cwd)`. The run
  awaits `foldersKnown(repoPath)` (same module) once before it starts, beside an
  await it has anyway when there is one, and checks its stop after it: no text is
  published before its folders are known. A `verbatim` run doesn't wait. Make
  one cleaner per run and give it the whole text each time, the finished text
  included: it asks `ownFolders` again on every call, since a main checkout
  whose lookup failed can become known later, so no run keeps a folder list of
  its own. Text that is unwrapped or parsed afterwards is cleaned again after
  the parse, since a parser can drop a fence the cleaner read as code. Output
  that is file content or data (a merged file, a script, JSON) passes
  `verbatim`. An agent session keeps its raw text: its plans and reports are
  cleaned where they are shown (`useCardText`,
  `src/features/agent/conversation/own-text.ts`) and where they leave the app
  (`conversation/artifact.ts`), and the rest of the conversation is raw on
  purpose.
- **Agent sessions** — Rust owns a session (`src-tauri/src/live/`): its process,
  queue, log, commits and list. The page (`src/features/agent/`) shows what the
  engine reports and sends commands, and keeps only drafts and what is selected.
  `live/contract.rs` and `src/features/agent/contract.ts` change together, and
  so do the log's fold in `live/log.rs` and `reducer.ts`;
  `live/fixtures/` holds the events both are tested with. What one CLI does
  differently belongs in its driver (`live/{claude,codex,acp,opencode}`), which
  answers through its `Capabilities`; the page reads those, never the agent's
  name. A CLI that can't be live goes through `live/one_shot.rs`. The words of a
  contract value live in `src/features/agent/words/`. The old stores and screens
  of Delegate, Plan and Research are gone: `live/import.rs` reads their files,
  and never writes them.
- **Notes on the Agent page** — before adding or rewording a note
  (`src/features/agent`, or a `CapabilityNote` in `src-tauri/src/live`), count
  what the default form already shows and check the sentence for every runner
  and permission level. Say what the agent does, not what fails. Tone and
  truth checks: the Claude project-memory topic `agent-page-copy-tone`.
- **Ways into the Agent tab** — everything outside `src/features/agent` enters
  through `src/features/agent/store/entry.ts`: `openNewSession(repoPath, seed)`
  shows the new-session box (a seed joins what the user typed there and starts
  nothing; `openOnIssue` is the issue buttons' seed), and `openSession(id, …)`
  shows one session in its own repository, waits for the list and the import,
  yields to a newer move of the user's, and says itself why it can't. Never
  `setRepoTab("agent")` plus a selection of your own. Files dropped on the window
  are claimed the same way: a new drop consumer asks `claimFileDrop(at)`
  (`store/drop.ts`) first, as `useRepoDrop` does, since a non-null answer means
  that the Agent screen takes them.
- **The Agent page's dialogs** — Keep, Name, Push and Rename share one slot,
  `useAgentDialogs` (`src/features/agent/store/dialogs.ts`), shown by
  `AgentDialogsHost` in `RepositoryView`. Open one with `openAgentDialog`
  (`store/prompt-closed.ts`), which waits for a prompt or dialog in front; the
  object it answers is the token every later call passes, so a call for an
  opening that is over does nothing. A new kind joins `DIALOGS`
  (`dialogs/AgentDialogs.tsx`) and mounts anew per opening, so it seeds nothing
  in an effect. It reads its session through `useDialogSession`
  (`dialogs/dialog-session.ts`), which holds what the press began with while
  the press runs and the dialog fades. The press holds the session through one
  `ownBusy` (`store/actions.ts`); what it calls takes no busy mark of its own,
  or it finds this one and does nothing.
- **The Agent header's controls** — a rename makes the branch's row and the
  count of its commits start over. Find the row with `branchRowOf`
  (`src/features/agent/store/branch-row.ts`: by name while the session is
  open, a kept one by its mark first; a press asks the engine,
  `sessionCommits`) and keep the last count until the new one is read, or the
  button that opened a dialog is gone when the dialog gives the focus back. A
  rename made elsewhere reaches the session through `useBranchFollow`
  (`store/use-branch-follow.ts`), once per name. A control in the chips row,
  which cuts off what doesn't fit, carries `data-whole`, and `useCutControls`
  (`conversation/whole.ts`) says when it has to be `inert`. When Git refuses
  the one commit, `failedText` (`store/actions.ts`) says what didn't happen
  ahead of Git's words.
- **A branch that belongs to an agent session** — outside the Agent page, ask
  `useBranchSessions()` with the branch row, or `branchSessionNow(row)` at the
  press (`src/features/repository/session-branch.ts`), never the name: a
  session's branch can have any. An open session's folder is in no worktree
  list, so a route that checks a branch out holds with `sessionSwitchHold`, and
  one that deletes a kept session's branch says `keptSessionDeleteNote`. A mark
  whose session the list doesn't hold, or a list not read yet, holds nothing.
  Who may delete a branch for the app, and whether it is shown at all, still goes
  by the name (`isSessionBranchName`).
- **Two conversations on one screen** — a session and its side chat can both
  show, each half with its own timeline, cards and message box. Code that looks
  one of them up goes through `src/features/agent/conversation/boxes.ts`
  (`sessionBox`, `boxBeside`, `timelineBeside`, `halfOf`), never a bare
  `querySelector`, and the second pane passes `besideAnother` to `useFindScope`,
  so find stays with the session unless focus is in that pane (`answeringScope`,
  `find-store.ts`).
- **Review reads the repository** — review preparation and the head
  requirement read the effective repository access, `cliReadsRepo`
  (`src/lib/ai/stream.ts`: the user's `cliRepoAware` or the agent's
  `ALWAYS_READS_REPO`), never `cliRepoAware` alone (the prompt and the
  AI-ignore filter still follow the setting alone); a review caller opts into
  the head requirement with `requireHead`, and a run that reads the repository
  with no head stops with `REVIEW_HEAD_UNKNOWN` before anything is spawned
  (`streamAi` stops an HTTP review's tool loop the same way, and `startReview`
  stops an agentic or repository-reading run before its diff read).
- **Where a one-shot Codex run starts** — a project's own Codex settings don't
  count in a review or a generated text with Codex. For a review the page asks
  `git_review_worktree` with `withoutCodex`: the checkout is read in place only
  when it is at the commit and `codex_settings_in_the_way`
  (`src-tauri/src/agent/outside.rs`) finds none there; otherwise the review
  gets a worktree without `.codex`. `agent_review` asks the same question of
  the folder it is given: a review that still has settings there ends with a
  message, and any other text then starts in an empty folder of ours.
  `CODEX_ROOT_AT_GIT` holds Codex to the rule that question follows. Agent
  sessions keep the project's settings.
- **One review, one commit** — a review reads its head before its diff
  and takes its diff, fork point, workspace and saved record from that
  commit: `startReview` reads it with `readReviewAt` and pins the view's
  `loadDiff(at)`; a remote PINNED read goes through `readPinnedForgeDiff`
  (`src/lib/stores/reviews.ts`), never the shared `prDiffOptions`
  query, whose settle gate answers moved for a second after a move;
  an unproven pinned answer re-runs the diff read (and its proof read)
  once after `waitPrDiffRecheck`, and a second unproven answer throws
  `REVIEW_DIFF_UNPROVEN`, panel and automations alike. An automated pass shares
  one `resolveSnapshot` read across its actions; `forgeSnapshot` compares every
  event-named head, full or abbreviated, with a forge read (remote pr-open
  included), rechecks once after `waitPrDiffRecheck` when that read disagrees,
  fails or names no head, then skips a readable mismatch as head-moved, fails
  the action with a failed recheck's error, or with `REVIEW_HEAD_UNKNOWN`
  when the recheck names no head; in its moved retry a failed re-read keeps
  the pin and the pinned read decides. A second move stops the run with
  `REVIEW_HEAD_MOVING`. Not pinned: the forge PR tools (`pull_request_diff`,
  `get_pull_request`, `list_pull_request_comments`) read the pull request by
  number while the review runs; a run that reads the repository uses the live
  checkout, uncommitted edits included, when `gitReviewWorktree` answers null
  because it is already at the commit (`runCliStream`, `src/lib/ai/stream.ts`);
  `startReview`'s diff-only run with no `readReviewAt` answer (its read
  failed or named no full head) calls `loadDiff()` with no `at`, and
  `remoteReviewDiff` then reads the shared `prDiffOptions` query unchecked
  (`prDiffText` refuses only a moved entry); and the runner's one by-number
  `forgePrDiff` arm (an event naming no head whose read fails or names no full
  head) reads the diff unchecked. An event-named head that no read gives in
  full (an abbreviated head the forge names only abbreviated) throws
  `REVIEW_DIFF_UNPROVEN`.
- **Review aborts** — a review read that must not outlive the run's abort goes
  through `unlessAborted(signal, read)` (`src/lib/stores/reviews.ts`): it
  rejects with the signal's reason the moment the signal aborts (at once,
  without calling `read`, when it already has), and the read's late answer is
  dropped and its late failure observed, since the read itself can't be
  stopped.
- **Per-agent capabilities** — a new difference between agents is gated on a
  capability `Record` in `src/lib/ai/agent-capabilities.ts`, total over
  `AgentKind`, in place of a list of agent names or a `!== "codex"` test (the
  name tests still in `src/` predate the Records and move over when their
  code is next changed); a module such as `prompt.ts` takes the answer as an
  input from its caller.
- **Per-model effort levels** — every effort picker renders from
  `useEffortControl` (`src/lib/ai/effort-levels.ts`) with the kind, binary
  path, model and isolation its run will pass. Unavailable levels stay listed
  and disabled with one reason line, a stored level is kept, and a
  Select-based picker marks a blocked level in its option text (the vendored
  Select does not skip a disabled item on arrow keys). A new picker joins the set
  that `git grep -E "EFFORT_LEVELS|EFFORT_LEVEL_LABELS|REVIEW_EFFORTS" -- src`
  closes.
- **Generation inputs wait inside the run** — a generator whose prompt needs a
  query's answer takes it through `awaitQueryInput`
  (`src/lib/ai/generate-inputs.ts`) inside its `useAiStream` run, never from a
  `.data` snapshot read at the press: cached data at any age answers at once, a
  read still loading is waited for under ONE deadline per run
  (`GENERATE_INPUT_WAIT_MS`) and the run's abort signal, and a failed, paused or
  unanswered read leaves the input out. Each run pins its inputs once, before
  the first chunk (at the press, or for CreatePrDialog inside the run after its
  lens gate). Delivery then checks the dialog's live identity (CreatePrDialog's
  lens, base, head and draft; the local dialog's branch pair and draft; the
  release dialog's tag and range; New Branch's base and committed-work source)
  and drops a result whose identity moved, cancelling the run where it can. A
  repo switch aborts the run instead. CreatePrDialog's identity is one
  function, `createPrIdentity` (`src/features/pulls/create-pr-parent.ts`): lens,
  full base ref, head and form draft, with the dialog's base reconcile applied.
  The reconcile writes its `reseed`. The run decides its lens once, over the
  gate's caches as they read after its forge and remotes reads settle; its
  identity takes that lens (`cachedCreatePrIdentity` given the decided lens),
  after the parent's read when the gate opened, and the run reads that range
  (either direction). Its labels start once the lens is decided, so a slow
  range never starves them. Each delivery (chunk, label pick, settle) compares
  the run's identity with the dialog's, read over the same caches
  (`cachedCreatePrIdentity` with no lens), so its lens never waits on a render
  and no timing allowance is needed; the dialog's own side (fork names, default
  base, preset) is the last committed render's. A run that couldn't read its
  new range in time describes the pressed one and lands nothing while the
  dialog shows the target it couldn't read, with one toast to press Generate
  again (a pressed range with nothing to describe ends sooner, with its own
  toast); a new range that would be the head branch itself (the dialog's
  same-branch hold) ends the run with no draft and no toast. The local dialog
  compares `localPrIdentity`. Reviewer notes pin the field's value only while
  the user owns it (any edit in the editor, emptying it included, or Clear:
  ReviewerNotesField's `ownedRef`), and a deposit never seeds an owned field;
  otherwise the run takes the pressed head's deposit. An emptied field's
  ownership lapses on a head change, so it takes the new head's deposit, while
  typed text stays owned; a remount over kept text that isn't the head's cached
  deposit counts as owned. A deposit delete (`consumeReviewNote`) empties its
  cached copy too, under each checkout path known to share the repo's identity
  (`emptyCachedReviewNote` alone clears one cache entry and deletes nothing),
  and the store answers a read only after the writes queued before it
  (`getReviewNote` runs in the store's queue; outside cold-start it is a Rust
  read under the writers' locks). Adopters take no such value as a plain
  argument: `useGeneratePrDescription` and `useGenerateReleaseNotes` through a
  required `inputs` resolver, `useGenerateBranchName` by reading the branch
  list and the committed-work lookup (`resolveCommittedNameSource`) itself, the
  linked-issue hooks through `pinCandidates()`, called in the press handler so
  a reseed that lands before the run's first read cannot mix two cycles. A
  branch-name generator that compares with a commit other than the default
  branch gives one `base` (`{ rev, label }`, `rev` a full commit id) to both
  `useCommittedNameSource` (`src/features/repository/committed-name-source.ts`),
  whose answer the button shows, and `useBranchNameGenerateAction`, which runs
  it; the button itself takes none.
- **Pending review comments** — an action on all of them goes by the store,
  never by the list on screen (`src/lib/pulls/review-drafts.ts`). That list is
  cached per checkout while the comments are stored per repository, so a save
  from another checkout leaves it old. The submit shortcut posts a line comment
  in public only after `surelyNoDrafts`, a submit posts only when `storedDrafts`
  holds just the comments shown, and a clear names the ones its prompt counted.
  Nothing new is stored under the checkout folder itself: when git finds no
  repository there, reads and writes reject.
- **In-diff editor keep** — an editor that can open in a diff row (the line
  composer, and in an anchor row a comment edit, a thread Reply or a pending
  draft's edit) keeps its text through `useKeptDraft`
  (`src/features/diff/editor-keep.tsx`). What it has to remember about that
  text (`ReviewComposer`: this comment was meant for the review) goes into the
  draft's `notes`, never into state of its own, which a rebuild of the rows
  drops while the text comes back. A rebuild of the rows restores it on
  the same line number (an insert above it holds) when that line and its two
  neighbours still read the same: a provable file edge (before line 1, or past
  the end of a whole-file build) reads as a sentinel no line's text equals, so
  it matches only another edge (a blank line added or removed there holds),
  and a gap
  placeholder or a line past a hunk-only build's hunks never matches.
  Otherwise that file's earlier rows stay drawn until it closes, and while
  those rows show an older text the line composers (`ReviewComposer`,
  `CommitLineComposer`) hold their submits with `DIFF_ROWS_HELD_REASON`
  (rows that catch up by themselves, a build waiting on its read, hold with
  the loading reason instead). A "+" on a line of another comment moves the
  library's one widget, so `RenderedDiff` asks there, through one
  `useDiscardGuard` over the kept record (`onAddWidgetClick`), while the open
  line composer holds typed text or a running add; a new line composer keeps its
  text under `LINE_COMPOSER_KEEP_ID` and marks an add with `setBusy`, and adds
  no prompt of its own for that move. A "+" that would open the comment
  already open leaves the composer as it is. A replacement of the rows, a layout
  switch included, withdraws the question (`abandon()` on the guard). Within one
  record the box and its text stay, and the next "+" asks afresh. An editor
  that marks itself for `DIFF_EDITOR_SELECTOR` without adopting the hook is
  held across rebuilds within one record, never dropped; a record move, or a
  new build on a host that names no record, drops it. A diff with no
  `forgePatch` whose rows belong to a host record (a typechange's text half)
  passes that record as `keepScope`. Each comment's editor and its controls
  sit inside an element carrying `data-keep-id` (`KEEP_ID_ATTR`) set to the
  editor's keep id, so a restore refocuses that comment's field or the control
  that had focus (its Comment actions menu, a pending draft's Edit), never a
  same-labelled one of another comment in the row. Among several of its own it is
  the one at the same place, and for Copy code first the one that copies the same
  text, since a diagram drawn again takes its button away. Only a control with an
  `aria-label` is recorded, so each of these carries one. Focus a guard's discard
  prompt holds counts as on the element the prompt hands it back to
  (`discardPromptReturnsTo`), so a rebuild under the prompt refocuses the same
  way. A tab hide follows the same rule whether or not an editor is open: on the
  show, if focus is lost (`focusIsLost`), the labelled field or control that had
  it gets it back. Anything else in a row, and another record's rows that
  arrived meanwhile, leave it to the diff's own group. A line box, a comment
  edit or a draft edit not redrawn since it opened takes focus itself as it
  opens, and at a later show only when nothing else has it (`focusIsFreeFor` in
  `src/lib/focus-lost.ts`: lost, or on a box around the editor, where the view's
  own landing puts lost focus first): the line box through `MarkdownEditor`'s
  autofocus effect, which a show runs again (in Write mode only), the edits
  through the one in `src/features/conversations/CommentEditor.tsx`, a frame
  later. The agent's Changes panel (`src/features/agent/panel/`) differs: its
  line widget only reports the picked lines and closes at once, so a "+" there
  opens one more editor and asks nothing. Its editors sit in anchor rows,
  several at a time, with text and caret in the panel's `store.ts`, and call
  `useKeptDraft` so the diff counts them. On a show the field that had focus
  takes it back only if it is lost; their Cancel and save buttons carry no
  `aria-label`, so focus that was on one goes to the diff's own group.
  While an editor holds rows or an arm, the pane draws one held paint, data
  only (the comment above DiffContent's `armHeld`): a `DiffLineAnchor` is a
  placement (side, line, `items`, editor `ids`, compared by value), and its body
  comes from the host's `renderAnchor`, passed straight through and read live by
  each row, never stored (an `Assert<IsData<…>>` beside each held type, from
  `src/features/diff/held-data.ts`, fails `tsc -b` when anything reachable
  from it is or may be callable, an optional member, a union constituent or a
  member declared beside an index signature included; out of its reach, and
  read as data: a member a brand adds under its primitive's own key, one a
  readonly array adds under a mutable array's method name, an Array
  subclass's non-public member, a template-pattern index signature's value
  beside a `string` one, and a member declared beside an
  index signature on a brand, array or tuple, a split made on plain objects
  only). So every card action runs on live
  state, resolved by item id, and a held row whose items the host no longer
  lists gets a null body: no row chrome and no `AnchorMount`, so its ids are
  absent from the report's `drawn`, which holds the item ids of mounted
  placements whose body is non-null (every id the placement carries). The host
  lists any comment it still has whose id `drawn` lacks, so a newer item on a
  held row's line stays listed until a placement carrying it mounts.
  Line posting and Add suggestion are refused while held. A thread resolved
  elsewhere stays open while it draws an open Reply or edit, an `<Activity>`
  hide included: `DiffThreadAnchor` owns the row's open editor set
  (`useOpenEditorsHost`, read by the fold and by each editor's
  `useKeptOpen`). A host pairs a placeholder's anchors itself, by text
  (the Files slot keeps its last own paint's placements, History gates on its
  settled read), and DiffContent draws exactly the anchors it is handed. Not covered: a push swapping an
  outgoing body that is no capture node (arm landing, image arm); an arm
  change over a same-arm hold can draw the panes above the rows from the
  refused candidate. Accepted: thread positions are the forge's newest, so
  threads read before the details name the new head place its lines on the
  older text; an editor whose item the host drops goes with its card; items
  created since the held or older-head paint stay off the rows until release
  (the Conversation tab and the pending-review bar list them); a held card
  shows the live thread at the held row; Apply reads the live branch, thread
  and section, its only content guard the backend's expected-lines check.
- **Forge-patch diff hosts** — a host whose diff text comes from a forge (a
  pull request's Files pane and commit drill-in) passes `forgePatch` beside
  its `contentRevs` / `imageRevs`: the hunk-match guard
  (`src/features/diff/hunk-match.ts`) decides whether content mode builds,
  and the build upgrades in place. The diff panes' whole-file reads (content
  mode, image diffs) go through `src/features/diff/content-source.ts`, never
  `useFileAtRev` directly; Markdown preview stays a local read. A size gate
  that judges such a read without decoding it takes its byte count from
  `base64Bytes` (`forge-whitespace.ts`), never a local length formula. An editor that
  can open inside a diff row is counted by `DIFF_EDITOR_SELECTOR`
  (`src/features/diff/whitespace-mode.ts`), the one predicate behind
  `lineComposerOpen()` and the upgrade hold; a new one marks its open state with
  `data-diff-editor`. It counts a `data-diff-editor` or `data-thread-editing`
  mark only inside a `[data-diff-anchor]` row; the line composer matches by its
  own `[data-diff-line-widget]` wrapper. The pull request diff keys on the
  target its details name (head, base ref and base sha, from `prDiffTarget`,
  which lowercases a full head and base sha once, so a case-only change never
  re-keys; branch names stay exact), and `usePrDiff` reports `placeholderOf`, so a host tells an older head of
  the same pull request from another record's diff. The content revs key on
  the same target and send it: GitHub compares from the target's base sha
  when it is known, and a re-read naming another base branch (on GitLab,
  another base sha too), or none when the branch is the only base identity,
  refuses; Bitbucket reads the live destination commit and checks only its
  branch. `refreshOpenPr` (`queries/prs.ts`) is the one
  re-read that orders the details before the head-keyed children, which it
  addresses by the exact key of the target the details then name, never by
  prefix. The diff's queryFn is a pure read: a shared-query event may
  trigger a run, never prove one, so it subscribes to no cache, writes no
  key and never reads `signal`. Each run returns one `PrDiffRead` carrying
  its proof: `proven` from the forge, or from the head proof the run starts
  after an `unproven` diff answer, `forge_pr_head_proof` (`forgePrHeadProof`):
  a fresh forge read judged in Rust, never the details query or its display
  view, its answer clamped like the diff's (any other value, or a failed
  read, files `unproven`). A record naming no full head reads by number,
  filed `proven` only on Bitbucket (`PrDiffTarget.byNumberProven`, from the
  record's own URL; an absent flag holds), whose record abbreviates its head;
  elsewhere the target itself holds the review actions on the unproven reason
  (`headUnnamed`), whatever its read's state (cold, in flight, failed, parked or
  answered), until the details name the full commit. The target's head is the
  backend's `headSha`: GitLab and Bitbucket fall back to their newest-first
  list's newest commit (a partial first page still names the head), GitHub's
  never does, and the commits tail counts only from a complete list. On the
  Rust side every head or base field a forge payload carries is an axis of
  its own, judged by the one verdict function `head_proof_verdict`
  (`forge/pr_content.rs`): a readable one naming another comparison answers
  `moved`, missing or malformed evidence proves nothing, and a field the
  proof does not rest on (GitLab's top-level `sha` beside `diff_refs`) can
  only contradict. Bitbucket's diff read gets the pull request first and,
  when it names the caller's head and base branch and a destination hash,
  asks for the diff by commit
  (`diff/{source full_name}:{head}%0D{dest}?topic=true`, the by-number text
  byte for byte), so the request ties the text to the head; a contradiction
  drops it unfetched, and an unreadable read or a failed by-commit request
  falls back to the by-number diff, unproven. GitHub's diff read compares by
  sha from the target's base sha, or, when the record names none (a gh older
  than 2.63.0), from a pull request read naming the target's head and base
  branch. A compare over the cap or refused for any reason except a rate
  limit or a transport failure falls back to the by-number diff. The same
  fallback applies when the pull request is unreadable or names anything
  else. A by-number text carries no identity, so a replica flipping back can
  still prove another head's text. GitHub's by-number fallback and
  Bitbucket's fallback keep that exposure. GitHub's head proof,
  and Bitbucket's after its fallback, is the
  diff read's own re-read; GitLab's is
  contradiction-only (`gl_head_read_proof`: `moved` or `unproven`, never
  `proven`), since its `/changes` text carries its own identity and a later
  payload can't vouch for it. GitLab judges `/changes` on the raw JSON before
  the typed decode (`changes_payload_at`), so a malformed field never hides a
  readable contradiction. Bitbucket's abbreviated hashes need 12 hex at
  least. A moved answer is data
  (`{ proof: "moved", text, checks, recheckAt }`, the prior own text or
  null), re-checked by the options' `refetchInterval` (soon, then at the
  settle deadline `recheckAt`, on the monotonic clock (`performance.now()`,
  so a wall-clock step never spends it), which the first moved answer sets
  `PR_DIFF_MOVED_RECHECK_MS` ahead, since a forge's reads can flip back to
  the older head for most of a second after a push; off while a re-check
  failed and while any read runs or parks, so a passed deadline never ticks
  every millisecond; running unfocused). Once an entry is moved, only a run
  started at or after its deadline may leave moved or end the check: an
  earlier run's answer of any proof (the 50 ms re-check, focus, Retry, a
  refresh) files the second check, deadline kept. The run that ends the
  check files `endedAt`, which later moved reads carry forward; the first
  mounted `usePrDiff` that sees an unclaimed `endedAt` asks the details to
  re-read (once per ended check, whichever view and whenever; a Retry over
  an ended check asks again), so a real push re-keys the view.
  `placeholderData` stamps each placeholder's owner (`olderHead` or
  `otherRecord`) from the previous query's repo, lens and number, never a
  text compare or a render-time copy: a re-key batched before React renders
  can hand over an entry no render drew. A textless entry is served only to
  its own record. The interval lives
  on the observer, so leaving the pull request stops it, and offline it
  parks. `usePrDiff` re-reads an unproven or ended entry when the details
  answer anew, and raw readers take the text through `prDiffText`, which
  throws on a moved entry. `ReviewComposer` (its hold-reason chain),
  `SubmitReviewDialog` and the view's direct Approve and Request changes
  (through `submitReviewHeadHold`; revoking either stays free) hold their
  submits while the painted diff is an older head's, unproven (`usePrDiff`'s
  `headUnproven`, which reads only the key's own text: an older head's
  retained text keeps its failed, offline or loading arm), or under a moved
  check (`headChecking`, read from the data, so a failed or parked re-check
  still holds, on the pane's own loading, failed or offline arm), the
  editor and the dialog staying mounted. Until a full head's target has an
  own answer (`headProving`: under way, failed or parked, whatever
  placeholder is painted, another pull request's included) they hold on
  the cold reasons (`HEAD_COLD_REVIEW_REASON` / `HEAD_COLD_DIALOG_REASON`
  in head-pending.ts), which claim no update; the older-head and
  moved-check arms keep their "was updated" reasons. The failed reason's
  Retry always renders: a diff read that failed while the open slot has
  nothing to draw (no text, an older text without that file, or no file to
  open) shows `PrDiffFailedNotice` (RemotePrViewParts.tsx), wired to
  `prDiff.refetch()`, in place of the Files pane's file slot, or under the
  files notice when no file rows loaded; a slot the older text can draw keeps
  it and its own Retry. One Retry per failure, owned at the Files level
  (`useDiffRetryOwner`, RemotePrView.tsx): focus on a Retry that moves
  between the two placements follows it. A record's own drawn text, its
  entry's or a placeholder stamped as one of its older heads, is what a
  failed or textless read keeps.
- **Commit comment placement** — a resolved comment is inline exactly while
  its anchor row is mounted in the visible slot, else listed: never both,
  and never neither while the host's list is mounted (the PR commit view
  unmounts its list while its patch is pending or failed;
  `src/features/diff/painted-view.ts`). Each diff pane in a file slot
  publishes one painted report of what is MOUNTED (`patch`, the text its rows
  build from, its `-w` and truncation marks, `cut`, and the anchor rows a
  layout effect registered, ref-counted); no report means nothing is inline.
  A host reads its visible slot's report through `usePaintedView(slots)`
  (`file-slot.tsx`), never `useHideWhitespace` or a patch's text, and
  `placeComments` lists everything unmounted plus the pinned. Every note is
  decided in painted-view.ts: the ordered controls that draw the line (Raw,
  Show diff anyway, Show full diff, derived from the cut, the patch's longest
  line and the cap, never an enumerated product), `unplaced`, or
  `whitespace`, a candidate `confirmWhitespace` checks against a
  whitespace-shown read. The pane's side is a second computation the host
  keeps in step: each slot anchors every resolved comment on its path but the
  pinned ones (`useCommitLineAnchors`), resolving lines through `commentLine`
  over the same sections the list passes, from the same comment read the list
  holds. Anchors mount only on a build of the path they were built for (their
  keys carry no path). An open list edit pins its row (`useCommentPins`,
  Thread's `onEditingChange`, reported from a layout effect's setup, never a
  cleanup an `<Activity>` hide runs), so no row change unmounts the edit and
  no control holds for it. A pending cut (no notes) has one producer,
  DiffContent: while its rows haven't reported, a read failed with nothing to
  show, or the host says the paint is another commit's (`paintsOtherCommit`;
  History derives it from the same expression that gates its anchors).
- **Find in page** — a reading pane adopts find through `useFindScope` and a
  list filter's second press through `useFindFromFilter`
  (`src/features/find/use-find-scope.tsx`); any file importing either, under
  any name, joins the rosters in `scripts/find-in-page.test.mjs`. Every route
  that opens find asks the store's one resolver (`answeringScope`,
  `find-store.ts`): with several usable scopes the pane holding focus answers,
  else the scope whose bar is open, else the scope marked `diffPane`, else the
  newest registered. F3 uses its own order (`steppingScope`): an open bar
  first, wherever focus is, then the resolver's; a text field that is not the
  bar's own keeps the key. A host's `available` follows what it draws, since
  the palette lists the action from it. A host whose drawn arms can hold no
  prose (a folded thread, an image-only preview) also passes `watchProse`: the
  hook then requires `hasSearchableProse` over the root, re-read only on a DOM
  change that can move prose (`proseMayMove` over `CONTENT_WATCH`), never on a
  render, and an open bar keeps it. A diff pane takes the filter chord only
  while it shows a Markdown preview (`filterChord`); the document listener
  and every pane's own key handler leave a press inside a pane with
  `filterChord` false, the innermost holding it, to its other owner
  (`chordLeftToPane`), so a diff nested in another reading pane keeps the
  chord from that pane too. A diff pane names a `landing`, since its root is
  never focusable. Under `revealInScrollHost` the reveal walks every vertical
  scroll host above the pane, up to the outermost (`outermostScrollHostOrPane`),
  so a pane nested in two columns moves both; while the bar opens or is in use
  it then keeps the bar's row beside the match wherever both can show whole
  (`revealRangeBeside`, `find-dom.ts`), else the match keeps its place. Escape
  and the close button give focus, unscrolled, to the first in view (`inView`,
  same file) that takes it, unless `landOnMatch` (below) took it first: the
  opener, the landing (the pane by default), then
  under `revealInScrollHost` each scrolling host above the pane, nearest first
  (`scrollHostsOf`; `tabIndex={-1}` on the one meant to take focus), else the
  landing; a forced close skips the opener, and moves focus at all only when
  the bar held it or it was lost. Whether a list filter is live for a press is
  `hasShortcutHandler` (`src/lib/hotkeys/dispatch-shortcut.ts`), the
  modal-aware read beside `dispatchShortcut`: a filter registered below an
  open dialog doesn't count, so a dialog with no filter of its own opens find
  on the filter chord from anywhere in it but a Raw diff, while
  `hasLiveHandler` keeps counting every level. A scope answers only at the
  modal level it registered in: page level while no modal is open, or inside
  the topmost modal (the rule `dispatchShortcut` applies: an open drawer, or a
  modal that mints no scope while none other does, leaves no scope
  answering), so a diff pane in the Stashes or File history dialog answers
  while the page under it stays silent, and a bar whose scope stopped
  answering leaves Escape to the newer modal. Escape in its bar or pane
  (outside the textarea of a new line comment's composer, whose own handler
  prevents it; a thread Reply's textarea has none, and from the composer's
  Preview or Cancel it still closes the bar) closes the
  bar, not the dialog: `floatingLayerOpen` never defers a press from inside
  a portal, since the dialog's own Escape handler sits between the pane and
  any layer's document listener, so a menu left open over the bar closes
  after it. At page level an open, rendered layer still takes the press
  first. The line widget that starts a new line comment is marked
  `FIND_SKIP_ATTR` (`find-dom.ts`), so its draft is never searched, as a
  conversation's own composer sits outside its root; a thread Reply's
  Preview and a pending review comment draw inside anchor rows and stay
  searched (find never reads a textarea).

  Text being written is searched only through `SearchableTextarea`
  (`src/features/find/SearchableTextarea.tsx`): a mirror marked
  `FIND_MIRROR_ATTR`, which `FIND_PROSE_SELECTOR` lists, draws the same text
  behind a transparent textarea. `className` goes on both layers, so nothing
  a caller passes can drift; the vendored Textarea's own padding, text size and
  border are repeated on the mirror, and
  `src/test/searchable-textarea.test.tsx` compares them. Of the other props, all
  but `value`, `wrapperClassName` and `concealed` reach the textarea alone. Both
  layers also reserve a scrollbar's width (`[scrollbar-gutter:stable]`): Chromium
  keeps a scrollbar whose own narrower wrap still overflows, so after a deletion
  one layer could keep one the other lost, and marks would sit on the wrong
  words. A new property that changes a textarea's wrap width joins
  `MIRRORED_PROPERTIES` (`src/lib/textarea-caret.ts`), or the mention list
  misplaces. The
  mirror is `aria-hidden`, takes no press or Tab stop and stays out of session
  capture; its text is one text node in a `<pre>` under the marked element, so
  its offsets are the textarea's, and follows typing through
  `useDeferredValue`. The `[data-find-mirror] pre::highlight(…)` rules in
  `src/App.css` must name the `pre`, since the base rules match every element.
  The host passes `landOnMatch: landOnTextareaMatch`, read at close time: Escape
  in the bar, and the close button, select the current match in its textarea
  ahead of the opener, then scroll it into view before the marks clear, since
  the next key replaces it. Escape anywhere else in the pane keeps focus
  and caret, a forced close never asks, and a false answer (Preview, or
  a mirror behind its textarea) lands as above. Every landing of a close
  goes through `focusGuarded` (`src/components/confirm-swap-focus.tsx`),
  which ignores an Enter still held from the press on the close button:
  unguarded, its repeat presses whatever took focus, a merge button included.
  A dialog host puts its own `open` in `available`, since a popup outlives its
  close by the exit animation, and passes `watchProse`, so an empty text opens
  no bar. For an Escape outside the pane (footer, header, the popup itself) its
  DialogContent's `onKeyDown` calls `closeDialogFindOnEscape`
  (`src/features/find/dialog-find-escape.ts`) first and stops on true: it closes
  the bar and leaves focus where it is. It finds the bar only where the scope
  passes `half` returning that DialogContent, and it must sit on the
  DialogContent itself, where Base UI merges its own Escape handler. It also
  swallows every auto-repeated Escape, bar or not: one is left over from the
  press that closed something above the dialog. A combobox field in such a
  dialog calls `refusesEscape` (`src/lib/combobox-escape.ts`) first in
  `onInputValueChange` and `onValueChange`: Base UI otherwise empties the field
  on Escape while its list is closed and keeps the key from the bar. A host
  whose own layout change moves the match calls the hook's `revealCurrent`
  once the change has laid out; it shows the match again without stepping.
  `MarkdownEditor`'s `searchable` swaps in `SearchableTextarea` and is passed by
  exactly the two release dialogs (`CreateReleaseDialog.tsx` and
  `TagDetailView.tsx` in `src/features/tags/`), whose fields sit in
  `ReleaseNotesPane`; `scripts/find-in-page.test.mjs` closes that list and the
  importers of `SearchableTextarea`.
- **Detail column reset** — a detail view resets its `DETAIL_SCROLL_CLASS`
  column per shown entity through `resetDetailColumn`
  (`src/lib/detail-column.ts`), never a bare `scrollTop = 0`: a child's
  landing runs before the parent's reset, and the helper keeps the focused
  descendant it placed in view by moving the column alone. A short pane drops
  an inner scroller's cap so the pane scrolls as one (the AI review panel's
  header, saved review and output; it never hides content), keyed on the
  pane's own height, whatever the window size or zoom: the pane's body carries
  `SHORT_PANE_HOST_CLASS` (same module; its height comes from flex, never its
  content) and its descendants take `short-pane:` utilities, a variant defined
  once in `src/App.css` that applies while that `pane` container is under
  40rem tall. The landings these columns add (a confirm-swap successor, the
  diff Retry, a commit row, a comment's file jump, the Trim box, a run's or a
  check's re-run handoff, a drill-in that opens with focus lost) go through
  `landFocus` in `src/components/confirm-swap-focus.tsx`. It focuses with
  `preventScroll`, reveals the target through every scroll host above it
  (`revealFocusLanding`) and ignores an Enter still held from the press that
  caused the landing until a fresh key. A rescue that lands a non-activating
  focus host after an arm swap or record switch keeps a plain `focus({
  preventScroll: true })`; `ignoreHeldEnter` guards a control that focus
  reaches without a landing of ours, such as a dialog opener Base UI returns
  focus to or a dialog's own buttons. Back from a PR commit drill-in lands on
  the commit's row through `useCommitRowLanding`
  (`src/features/conversations/CommitsList.tsx`). Each detail view keys the
  resets, handoffs and landings above on ONE painted identity (repository,
  lens and item as painted, not merely selected). A thread or commits list
  inside the column keeps its own offset, so it is keyed on that identity too,
  unless the remount would drop an open edit (the local views' threads, whose
  comment editor holds its text): there the column's reset effect puts it at
  its top through the scroll area's `showTop`. While the painted item is not
  the selected one, a control that shows the painted item's data but writes to
  the selected one is held with a reason, not left live. A dialog the view
  keeps mounted across a switch still takes a press while it fades out, so a
  handler that writes to the selected item returns first unless its dialog is
  open (`confirmMerge` in RemotePrView); `useEditTitleBody` refuses for its
  hosts by the item the dialog was opened on (`attach`, else `item`). The
  view's `tabIndex={-1}` focus host carries `data-focus-rescue`
  (`src/lib/focus-rescue.ts`, installed once at the app root): when the
  control holding focus inside it leaves the DOM and nothing has landed focus
  by the next frame, focus lands on the nearest owner still shown. That
  landing counts as lost in `focusIsLost`, so a landing that runs after an
  await tests `focusIsLost()` rather than comparing `document.activeElement`
  with `document.body`, or the rescue pre-empts it. A scroll of ours that is
  not a landing (a jump, a reset that zeroes inner scrollers, a short-pane
  mode switch on resize) ends with `keepFocusInView` from the same module:
  when it left the focused element inside the column or pane it is given not
  wholly in view, focus moves to the target the scroll showed, or, without
  one, the element is revealed through every scroll host above it, as a
  landing is.

## Rust / Tauri conventions

- **Large ints over IPC:** snowflake/`u64` ids lose precision as JS numbers —
  serialize as strings end-to-end.
- **Lean forge reads:** an MCP tool that needs one or two forge fields reads
  them with a narrow `--json` view on the GitHub arm (`gh_pr_title_body`,
  `gh_issue_node_id`, `gh_issue_summary`), never the full view, and non-GitHub
  arms keep their `forge_*_view` until they get a lean read of their own. Reads
  that should revalidate keep their argv unshaped (see *Cached GitHub reads stay
  true*).
- **Advisory probes fail SAFE toward inaction:** a probe whose verdict can
  unlock a destructive offer (`BranchRewriteStatus` is the model) keeps its
  VERDICT "unknown" on any failed sub-probe, and never ships a defaulted
  count PRESENTED AS MEASURED — the pre-verdict shape zeroes the counts, and
  the null verdict is what makes them unreadable (every consumer gates on
  the verdict first). Callers render exactly what they render without the
  data. The unlock condition must rest on measured evidence (e.g. rewrite =
  reflog miss AND patch-twins present — strong evidence, not proof; the
  failure direction stays inaction), and the destructive action targets the
  measured sha, never a re-resolved ref.
- **Local branch deletes compare-and-delete:** a user-requested local branch
  delete goes only through `git::branches::delete_branch_ref_at` (`update-ref
  -d` at a measured tip, its guards run under the config-write mutex), never a
  new `branch -D`: that deletes whatever the ref points at when git runs. Any
  other local branch ref delete (the root-commit undo, PR checkout's
  stray-branch cleanup) stays old-value guarded (`update-ref -d <ref> <oid>`)
  wherever a tip was read to compare (the undo's `-d HEAD` runs only when HEAD
  did not resolve). Guard: check-rust-invariants check M, which reads an
  `update-ref` delete's ref as its first operand wherever `-d` sits, and also
  fails one whose ref it cannot resolve to a non-branch ref.
- **Cached GitHub reads stay true:** gh REST GETs that adopt runner.rs's
  conditional layer (`run_gh_cached_get`/`run_gh_cached_get_raw`) key on
  (repo_path, host, argv) with the auth epoch in the value, detect a 304
  from the `-i` status line only, and never cache a failure; `bypasses()`
  sends paginated, jq/template, include/cache, non-GET and field-without-GET
  argv straight through. An in-app write that moves a cached repos/{slug} or
  stack field names it in the `Evict` it hands to `gh_write` (github/write.rs),
  which evicts after the attempt and before the error goes up, and form-feeding
  reads stay fresh. Account-derived memos read the epoch before the fetch,
  keep it in the value, and always carry a TTL (a terminal `gh auth` is
  invisible to the app).
- **GraphQL nullability:** fields without `!` deserialize into `Option<T>`;
  never `unwrap_or_default()` a `from_value`; confirm a field exists before
  querying it.
- **Sync Tauri commands run on the main thread** — take the value under the
  lock, drop the guard, then block; prefer `try_wait`-style non-blocking.
- **Cancel by id for a spawned child** — cancel creates the entry when absent
  and calls `notify_one` (a stored permit; never a lookup only, never
  `notify_waiters`), and schedules a sweep for an entry no run adopts.
  Register with `entry().or_insert_with` before the first await, with an RAII
  unregister (`forge/session.rs`). Where an id is reused across runs, register
  adopts such a tombstone only inside a short window
  (`TOMBSTONE_ADOPTION_WINDOW`, `state.rs`) and replaces an older one.
  StrictMode's double mount cancels before the spawn, so verify by counting OS
  child processes.
- **A file step in async code goes through `fsops::off_thread`** when it
  answers an `io::Result`: the app's data can be on a slow drive or share,
  which would hold up an async worker. Dropping the future doesn't end a step
  that has begun: a caller that no step may outlive awaits it to its end.
- **Command futures stay small:** the invoke handler CONSTRUCTS a
  `#[tauri::command]`'s future on the WebView2 UI-thread stack before the
  runtime polls it on a worker — a large command future overflows that stack
  in release builds (dev never reproduced it: the debug-profile future
  measured 123,000 B against a ~721 KB release handler frame, and debug
  `Box::pin`s command futures at the IPC boundary; on Windows dev IPC uses
  the same custom protocol). The trigger is per-future stack footprint, not join
  arity: sub-futures holding capture buffers or nested async chains get
  spawned (`tauri::async_runtime::spawn`) or `Box::pin`ned before a `join!`.
  A 7-way inline join of process-spawning probes shipped a stack-overflow
  crash (v0.12.1 About page). (guard: `system_health_future_stays_small`,
  src-tauri/src/health.rs — per-command by choice; a new command joining
  capture-buffer futures adds its own.)
- **The store plugin is registered only through `app_data_stores::register`**
  (`src-tauri/src/app_data_stores.rs`), which puts our quit guard ahead of it:
  the plugin saves every open store as the app exits, over whatever another
  process wrote, so the guard closes them first and saves only a store whose
  file is empty or damaged while its memory holds values. A change set in
  memory whose save hasn't run at the quit is lost. A damaged store file is
  moved to `<name>.damaged` and replaced in one step, by the guard or by the
  `app_store_set_aside` command; the page never saves after it. Both run under
  one mutex, so code under it never waits for the main thread. A repair of
  `local-prs.json` leaves the approvals out. The stores in `SAVED_WHOLE` are
  never saved by the plugin, but for a `load` that lands after the guard is done
  (that module's Known limits): the page's save and the repair write a new file
  and rename it over the old one, each store under a mutex of its own. While
  settings.json holds `"unchecked": true`, its defaults are nobody's choice: a
  Rust reader that decides what an MCP recipe may show AI, or what agents may
  start by themselves, refuses or reads the switch as off, whatever is stored.
  Agent sessions the user starts go on. A test in that module pins the
  registration.
- **Untrusted JSON** (CLI output, forge APIs): TS derivers `typeof`/shape-guard
  each field with `try/catch` per item; Rust uses tolerant serde (`Option<T>`,
  null-tolerant defaults) over strict shapes. Grammar-validate command/URL
  values either side. Third-party timestamps validate before formatting —
  `parseableDate` for ISO strings, `validEpochMs` for epoch numbers
  (`src/lib/time.ts`); never raw `new Date(x)` on forge/CLI data.
- **Neutral forge fields** — a field that one provider fills from server truth
  is never a confident constant for another: make it `Option`, or, where a
  placeholder stays (`ExternalReviewItem.is_bot`, always true on GitLab), have
  every consumer that trusts it branch per provider (`isReviewerFinding`).
  Before hardcoding one in a mapper, grep its consumers on both sides of the
  IPC.
- **MCP tools and third-party prose** — a tool that returns prose other forge
  or Jira users wrote (titles, bodies, comments) answers through
  `json_result_untrusted`, and a pull request's raw diff or CI logs through
  `text_result_untrusted`: both prepend a treat-as-DATA note. Local git reads
  and the local PR and issue tools need no note. The note is defense in depth
  only; the real guards are the `--allow-*` flag on every write tool and human
  review.
- **Windows spawning:** never pass multi-line argv to `.cmd` shims
  (BatBadBut rejection) — feed multi-line input via stdin. Generated launcher
  scripts build through `agent_sandbox`'s `cmd_script_quoted`/`cmd_script_arg`
  helpers under `CMD_SCRIPT_PRELUDE` (refusals before any write; `%` escaped;
  trailing backslashes per the receiving program) — never inline
  quote-wrapping into a script body.
- **Whole-tree kills:** a spawned child whose descendants must die with it (a
  timeout, a cancel, a dropped future) rides `proc_tree::TreeGuard`:
  `TreeGuard::prepare(&mut cmd)` before the spawn, `TreeGuard::arm(&child)`
  right after it, the guard declared after the `Child` so it drops first (an
  unreaped leader pins the unix group id), and `disarm()` only once
  `child.wait()` returned Ok, whatever the exit code (one exception, on
  Windows: a git that fails while `git/junctions.rs` has links out ends its
  job). Every abandoned path stays armed, and `kill_on_drop(true)` stays as
  the fallback for a failed arm: alone it reaches only the direct child, so
  Git for Windows' `git.exe` shim would leave the real git and its hooks
  running. A caller that must kill before it can reap (an agent run's Stop)
  calls `terminate()` on Windows, or signals the group on unix, and still
  disarms only after a reap. Adopters: the git runner (`run_git_spawn`), the gh
  and glab runners, host-mode agent runs, the opencode 2.x captured commands
  (agent.rs `capture_tree`: the lock read-back, the model listing and catalog,
  the sign-in export, and the container probe and import clients), the
  Antigravity model listing (also `capture_tree`), the login-shell probes,
  which arm their `setsid` child and never call `prepare`, and the live agent
  processes (live/process.rs `LineProcess`), which never disarm, so their tree
  ends on a clean exit too.
  Unarmed on purpose:
  the gh/glab sign-in child in forge/session.rs, the two console launchers, and
  the PTY children (pty.rs `start_kill`): a teardown kills only the live tree,
  reached before the root's kill (Windows: a waited `taskkill /T`; macOS and
  Linux: a parent-pid walk snapshotted before the first signal, hung up, then
  forced), so an app whose launcher already exited (a browser a dev server
  opened) outlives the terminal, while one started directly from the shell
  does not.
  Not armed yet: mcp.rs `run_client_cli`, agent_sandbox.rs `run_build`,
  hooks.rs `git_run_hook_manager` and agent.rs `run_capture_parts` (the CLI
  version and sign-in probes, the opencode 1.x, codex and copilot model
  listings, and the container runtime commands). Tree tests build
  on the fixtures in `proc_tree::test_support` (`Holder`, `wait_until`,
  `HANG_GUARD`, `started_within`, `remove_when_free`): they observe the
  holder start and die and never sleep for either, and a survivor is proven
  by `confirm_alive`, never by a bare `alive()`.
- **Whose a local branch is, by what it tracks and where it is pushed:** a PR
  checkout picks its local branch through `Wanted::choose`
  (git/pr_checkout.rs), never by the head's name. A branch of that name can be
  the user's own, and moving it puts somebody else's commits behind their next
  push. The page never decides this itself, since the status shows nothing for
  a URL upstream: it asks `pr_checkout_plan`, which runs the same rule, through
  `usePrCheckoutPlan` (queries/pr-actions.ts), and "Checked out" means that
  Checkout would leave you where you are. One check stays in TypeScript, for
  Apply on a fork with no known owner (`whoseForOwnerlessFork`,
  `src/lib/git/checkout-route.ts`).
  Both worktree engines, gh's included, ask the same rule before they write
  (`worktree_branch`, git/pr_checkout.rs); there a fork's branch is always
  `<owner>/<head>`, and one with no known owner isn't judged.
- **User input → git refspecs/argv** routes through the existing chokepoints:
  `validate_ref_name` (git/branches/names.rs), `validate_tag_name` (git/ops.rs),
  pushes via `build_push_args` (git/remote/push.rs) — never construct an inline
  refspec or re-derive the validation. Session-reserved branch names refuse
  through the shared `refuse_session_branch_name`/`is_session_branch_name`
  guard (git/branches/names.rs, case-insensitive) at every branch-minting entry
  point; the two local-switch routes refuse only guess-creation so existing
  session-named branches stay reachable — never re-derive the prefix check.
  MCP tools push only through `git_push_same_name_core` (it refuses a named
  push onto a differently named branch of a named remote) and the HEAD-only
  `git_force_push_head_core` (git/remote/push.rs); `git_push_core`, the GUI's
  follow-tracking entry, stays private to `git::remote` so no MCP tool can
  reach it. Refs reaching a compare-endpoint basehead route through
  `forge::validate_compare_branch` (guard: check-rust-invariants check E).
  Branch names in GitHub REST paths encode via the escaping idiom (the
  `refuse_braced` + `escape_branch_path` pair in rulesets.rs, and the twin
  `escape_head_branch_path` in github/pr.rs — `%`/`#` encoded, braces refused
  before the call); Bitbucket requests resolve through the one choke point
  `forge::http::resolve_url`, which accepts absolute URLs only on `BB_API_BASE`.
  A repo-relative path that a git/ write command receives over IPC and joins
  onto the working tree passes `discard_rel_path` (git/ops.rs) before the join
  (in conflict.rs through its wrapper `conflict_rel_path`), even when git
  listed it first, with the site's own operation sentence around its reason,
  and git receives the spelling it returns. The one exemption is an ignore
  rule's `source`, which may legitimately be absolute or inside `.git`.
  MCP git write tools that take paths pass `GitDesktopMcp::toplevel()` to
  their cores, or call a core that anchors itself as the discard cores do, so
  paths resolve from the root `repo_status` reports.
- **An agent session finds its branch by a mark:** git's config holds
  `branch.<name>.gitdesktopSession = <session id>`
  (`git/branches/session.rs`), which every rename takes along, a terminal's
  too, so the log's name can be old. Code that acts on a session's branch asks
  `find_session_branch` first: `Lookup::Settle` only for a caller that holds
  the session, or a turn's own job, since it also finishes the first naming
  when that died half way, `Lookup::Read` for everybody else. An
  `Unfound::Unsure` is doubt, and the recorded name then stands. Beside a
  logged rename that can't be finished, or a later one that was cut off
  (`Unfound::CutOff`: nothing finishes that, its sentence says the way out),
  no branch may have that name, so a turn, Keep, Resume and
  `agent_session_branch` return the error there, while Discard and Remove go
  on. A rename that runs can look like one that was cut off, so that answer
  comes after a second of further looks. Every rename of a marked branch notes
  its last commit in the session's `renaming` ref before git runs. That commit
  stays under `renamed-<commit>` where the branch doesn't have it, and both
  refs outlive a deleted session then. A branch with the recorded name but the
  mark of another session that is still there (`marked_for`, `is_anothers`)
  isn't this one's; what is said about that advises no Discard, since both
  sessions can have the same folder. Discard deletes the branch only under the
  exact name the app gave it (`own_branch`, `live/manager/life.rs`).
- **Patch-producing `git diff` argv carry `--no-ext-diff`; never add
  `--no-textconv`:** external drivers replace the app's patches;
  exemptions require `--numstat`/`--name-only`/`--name-status` and no literal
  option after the verb and before `--` outside check K's known-no-patch
  list, since other options may enable a patch or trust a driver's verdict.
  Anything else, including `--quiet`, `--exit-code`, `--binary` and patch
  flags, needs `--no-ext-diff`; `--ext-diff` is refused before `--` in any
  argv-shaped group (guard: check-rust-invariants check K).
- **A read that takes a typed revision ends its revisions with `--`:** a
  revision that is also a file or folder name is otherwise ambiguous, and git
  exits 128. Converted so far: the diff tools' reads and the two helpers below
  with their callers; a crate census is in the backlog. An argv array handed
  to `diff_with_rename_pairing` (git/diff.rs) or `filtered_diff`
  (git/ai_ignore.rs) carries options and revisions only, never `--`: the
  function ends the revisions once and a `debug_assert!` refuses an array that
  holds one, since a second `--` is a pathspec named `--`, which selects a
  real file named `--` when one exists and nothing otherwise. A new direct
  read that takes such a revision ends with `--` itself. Reads elsewhere that
  take a commit id, a full ref name or an `a...b` range of those are not yet
  converted (a backlog census, since only a file named like the whole argument
  trips them). Exceptions, not a complete list: `rev-parse`, `merge-base` and
  `cat-file -e` answer beside a same-named path, and an object-name read
  (`show <rev>:<path>`) stays bare, where `--` turns git's missing-path answer
  into a bad-revision one.
- **Merges into a checkout check for ignored files first:** git's merge
  default silently replaces an ignored file the incoming side tracks, and
  merge-ort ignores `--no-overwrite-ignore` on 3-way merges (measured, git
  2.51.1). Every merge or non-rebase pull into a user checkout calls
  `git::ignored_guard::ignored_files_in_the_way` under its working-tree hold,
  before any stash push, and refuses on a hit with fixed copy free of the
  frontend's dirty-tree and conflict markers. It may step aside where git
  refuses on its own (unmerged entries, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, an
  unresolvable target or missing upstream, a non-fast-forward `--ff-only` pull,
  unrelated histories) and where nothing is incoming: a site that reads the
  pair skips the check for a target HEAD already holds (the fast-forward sites
  by `fast_forward_relation`; the pull's own merge and the check before a bare
  pull by that relation in fast-forward-only mode and by containment in merge
  mode; Update of a branch held in another worktree by containment). The
  PR-checkout and finalize fast-forwards that find the pair up to date return
  without the merge only when `up_to_date_is_settled` finds none of the three
  states git's merge refuses on: unmerged entries, `MERGE_HEAD` (an lstat in
  git's admin dir) and `CHERRY_PICK_HEAD` (asked of git: a reftable repository
  keeps it out of the git dir). Git's "Already up to date" merge would still
  rewrite `ORIG_HEAD` and delete `MERGE_MSG`; in any of the three states, or
  when a read cannot answer, the site runs the merge and git answers. That check
  is not an idleness gate: a rebase, a revert or a pick only the sequencer
  records may be in progress.
  A `merge --ff-only` checks too: a never-fast-forward strategy turns it into a
  merge. Every guarded merge, like every rebase-mode pull, refuses under a
  subtree strategy or option configured in `pull.twohead` or the branch's merge
  options, since the check cannot follow where a subtree merge writes
  (`pull.octopus` is not read: git never runs a subtree merge of more than
  two heads; it fails, or a later strategy in the configured list merges
  them). The sites that read the pair first skip that refusal as well when
  nothing is incoming; the check before a bare pull refuses before that pull's
  own fetch, and every rebase-mode pull before any fetch, whatever the pair;
  the Merge dialog's merge, its stash route and Update in place refuse without
  reading it. Exempt: fresh throwaway checkouts. A caller of an argv builder
  runs the guard itself (guard: check-rust-invariants check H, per function).
- **Git never deletes a folder on Windows without `git::junctions::Removal`:**
  git for Windows up to 2.53 deletes through a junction, and from 2.54 on it
  leaves the folder behind with exit 0 (measured, 2.51.1, 2.53.0, 2.56.0). A
  call that makes git delete a folder (`worktree remove`, `submodule deinit`,
  `git rm` of a submodule) runs inside `Removal::run`, which for a worktree
  also covers the junctions in git's own data for it, the folder in
  `<common>/worktrees`. After an exit 0 the caller deletes what is left only
  when `is_left()` says so and git is done with the folder: a worktree it no
  longer lists, a submodule folder it cleared or removed. An unforced call that
  found a link asks git's own check first, and after a yes git still runs
  unforced, so it checks again right before it deletes. A worktree takes one
  force after any refusal of that run, whatever its words, that the check,
  asked again with the links in place, contradicts. A submodule takes one only
  when a cleared link alone makes the tree read dirty or stops git's check, or
  when its folder is a link to a clone. After a no, `worktree remove` isn't
  run: the refusal is made in git's words, since a cleared link can hide the
  only reason and git would delete through one in place if that reason goes. A
  temporary worktree goes through `git::worktree::force_remove_worktree`, and
  every prune through `prune_worktrees` beside it, which takes no lock itself
  (`prune_worktrees_locked` does) and first deletes, for good, the links in the
  entries that git is about to prune. The teardown of the app's own merge and
  review checkouts clears its record with `clear_own_records`, which deletes
  that record alone: a prune also takes a user's missing worktrees, and `git
  worktree remove` a folder that is back by then. A worktree's record is looked
  up with `entries_naming`, since git's list waits for every worktree's place.
  While a junction out of a submodule's folder is in place, at the folder or
  anywhere in it, Remove runs no git call that absorbs (`absorbgitdirs`,
  `deinit`, `git rm` without `--cached`, a dry run too): git would follow it
  and move a repository of the user's. Such a call that deletes nothing runs
  inside `Removal::ask`, and `is_unchanged` reads, links in place, what a
  cleared one hides or makes. Links below a `.git` stay links while git is
  asked, since they move with it. On Windows `git submodule--helper` takes the
  unforced `deinit` of a path with a glob character, with literal pathspecs:
  `git submodule` would match a neighbour too, and move the `.git` of a clone
  behind it. Pass absolute paths: a relative one is an error, and a worktree's
  without a drive (`/mnt/c/x`) is taken on the repository's drive. Guard: the
  scan test in `git/junctions.rs`. Our own `std::fs::remove_dir_all` removes a
  link as one.
- **The kept review folder is written to or deleted only once it is proven
  ours:** a user can put a checkout, or a link to one, where the app keeps that
  folder. The proof (git/compare.rs) is `REVIEW_MARK`, the file that the app puts
  in git's record of it before it fills the folder; no mark, or an error, is no
  yes. `is_own_review_checkout` asks before git writes in it,
  `may_rebuild_review_at` before a rebuild deletes anything, and a no there gives
  the review a temporary checkout. A folder with files and no `.git` is never
  proven ours, so `delete_review_checkout` deletes the `.git` last. The sweep at
  the app's start asks for no proof. Name and age decide alone at the
  released name, `gd-review-persistent`, which never had a mark. At today's name
  they decide over what is no working checkout, and one without the mark stays
  (`may_sweep_kept_review`), unless it is an add that was stopped before it was
  used: a `.git` file alone, and no index in its record.
- **A container session's folder is untrusted input to git:** a container start
  gets its workspace mounts only from `agent_sandbox::prepare_workspace`, and
  production git runs only through `git_call`'s wrappers in `git/runner.rs`,
  which harden a session folder a container has used
  (`git/container_worktree.rs`). The folder's git folder is found from the
  repository's side and kept on record (`session_made` where the app makes or
  resumes a session), never read from the folder's own `.git`. A git
  subcommand newly used on session folders is measured against a nested
  repository, with submodule recursion on in the settings, before it joins
  that module's table (`rule_of`). The same module puts a session's `.git` back
  before every `worktree prune`, which would otherwise drop the session's entry.
  On Windows `git/nested_git.rs` looks through the folder first and refuses the
  call while a repository nested there names a network path. The app's own
  checkouts out of sight are `git/hidden_checkout.rs`'s: a review's
  (`gd-review-*`) runs no hook at all, and a merge's or an update's
  (`gd-resolve-*`, `gd-pr-resolve-*`, `gd-update-*`) none once a container has
  worked for that repository. A new hidden checkout takes its name from that
  module's list.
- **The app's own writes don't follow a link out:** an ordinary write follows
  one, and a folder that a container can write to may hold one. A file the app
  writes into such a folder (a session's home) goes through
  `fsops::write_owner_only`, which replaces the link. A repository file the app
  writes itself (`.gitignore`, `.gitdesktop`, `.github`, a report) is checked
  first with `fsops::refuse_linked_file`, or `refuse_linked_folder` where the
  entry itself is removed or replaced, before anything is written, a folder
  included, and off the async thread (`refuse_off_thread`). `git/conflict.rs`,
  the discard of lines and the move to the recycle bin have stricter checks of
  their own (`refuse_linked_path`, `linked_component`, `refuse_linked`), and
  `replace_file_lines` has a check of its own and this one. A hooks folder
  or an ignore file that a Git setting names goes through the same check with
  its path as it stands, absolute or with a `..`: the check walks the path as the
  system opens it, so never sort such a path into "ours" or "the user's" first.
  A link that stays in the repository and out of its Git folder is fine, a link
  that lies outside the working tree or in `.git` is the user's own, and what
  can't be told in the working tree is refused or an error.
- **On Windows the app's own reads stop at a link above a repository path:** the
  author of a commit picks where a committed link leads, and looking behind it
  (`std::fs::metadata` on the link, or `symlink_metadata` on a path below it)
  makes Windows sign in to a network place as the user. Look at what stands
  above the path first, and answer "unknown" at a symbolic link. A junction is a
  folder to Git (`is_folder_to_git` in `git/abort_losses.rs`). A guard ahead of
  one git call protects nothing: Git looks at such a link itself when it creates
  it, and every `status` looks behind one whose name differs from a tracked
  folder's in letter case only.
- **A file in `.git` that we replace by rename keeps the permissions Git gave
  it:** Git gives its files the rights that `core.sharedRepository` asks for, and
  a new file has only what the umask leaves, so the others in the group can lose
  access until Git writes that file again. On Unix copy the mode, before the
  rename, from the file Git wrote: `IndexLock::put` (`git/repo.rs`) does it for
  an index, and `fsops::open_up_like` takes the group along too. A file system
  that refuses the change is no reason to fail the write.
- Test-side update-marker holders under the process-wide root override use
  branch names no other test uses (guard: check-rust-invariants check I for
  `UpdateMarker::create_for` calls in test modules, following one level of
  same-file helper delegation for the override). Production-path mints and
  the other gaps listed in check I's header comment are review-enforced.
- **Every test-build git goes through `TestGitEnv`** (`git/runner.rs`): the
  runner applies it, and a test that spawns git itself calls `.test_git_env()` —
  no system, global or XDG config, and no inherited repository or config
  redirects. A test that needs global config passes a `GIT_CONFIG_GLOBAL`
  file of its own, or runs code that makes its git calls itself inside a
  `TEST_GLOBAL_CONFIG` scope naming that file: the runner panics on a
  `config --global` write without a pair of the call's own. The removal list
  covers git's `local_repo_env` (v2.51.1) except `GIT_CONFIG_COUNT`, plus
  `GIT_TEMPLATE_DIR`, a few other repository-shape names, and the author and
  committer names and emails, which outrank every config a test sets; a test
  pins the `local_repo_env` part. Two names stay on purpose:
  `GIT_CEILING_DIRECTORIES` (a caller sets that pair before the trait) and
  `GIT_CONFIG_COUNT` (the trait sets it, to allow the file transport submodule
  fixtures clone over; a test that needs git's refusal passes a count of `0`).
  No test sets a `GIT_CONFIG_*` variable on the process, and a test pins that.
  The consts behind it are private, so a hand-copied `.envs(…)` fails to compile.
- **Rust tests never read the real settings store** — use the
  `TEST_STORE_DIR` seam in `app_store.rs` (arm 0 of `store_path`).
  `jira_links.rs` and `jira_field_maps.rs` have no seam yet: add one before a
  test reaches either. The other
  app-data modules carry their own seams in the same arm order (`oplog.rs`
  `GD_OPLOG_DIR`, `review_notes.rs` `GD_REVIEW_NOTES_DIR`: the `cfg!(test)` temp
  arm outranks the env override, which only non-test builds read) — a new store
  module mirrors one of these, never resolves app-data bare.
  Its `cfg!(test)` temp arm calls `crate::oplog::test_fallback_dir`, never a
  hand-rolled `temp_dir()` join: the helper gives each test process its own
  `<name>-<pid>` dir (concurrent runs and nextest's per-test processes never
  share a store file) and, on its first use per store name in a process,
  removes a dead predecessor's same-pid dir and, outside nextest, sweeps that
  store's day-old leftovers. The app also removes EMPTY `<temp>/gd-review-*`
  dirs at startup, so never name a test folder `gd-review-…`; before picking a
  temp name, ask what else sweeps that dir by prefix.
  Concurrency: the MCP server is a second writing process, so both stores'
  read→modify→writes take the cross-process file lock in `store_lock.rs` (a
  `create_new` lock file beside the store, stale-evicted, fail-open) on top of
  their own in-process guards — `oplog.rs` its `OPLOG_LOCK` mutex,
  `review_notes.rs` its `notes_lock()` mutex — with the atomic whole-file
  replace underneath both (torn-file safety, not lost-update safety). The GUI's
  review-notes reads, writes and relocation all route through the locked
  `review_notes_*` Tauri commands, so the plugin store holds no copy that a later
  save could write back (cold-start test mode is the one exception: it aliases
  the store file and has no second writer). A NEW store module with more than
  one process writing adopts `store_lock` — don't assume last-writer-wins is
  acceptable.
- **A journal entry a record names is finished through a claim:** a finish
  or merge abort of an entry whose handles left its start (a local PR's
  paused merge or branch update) takes `oplog::claim_finish` before it
  touches the worktree and closes through `oplog::settle_finish_claim`. Each
  path re-asserts the claim (`oplog::renew_finish_claim`) at different
  points, and only some renewals gate anything. Both finishes renew after
  their gates and commit and again immediately before the branch moves, and
  both of those gate the move: `LostOrUnknown` stops with the branch unmoved,
  and so does `Closed` unless the branch already holds the commit, when the
  finish carries on as landed. Both finishes also renew the claim (at once,
  then every 40 s, `holding_claim`) while their commit runs and while they look
  for unsaved work, so neither a slow hook nor a slow filter lapses it; those
  answers gate nothing. The merge finish renews once more before it removes its
  worktree and does not act on the answer (the base already moved). The update
  finish settles done first and removes its worktree with no renewal. The merge
  abort renews before its removal and that renewal gates it: `LostOrUnknown`
  releases the claim and refuses with nothing removed, and `Closed` goes on
  unclaimed. The update discard, the abandoned-entry sweep and a merge finish
  or abort that holds no claim close through the conditional close
  (`oplog::close_unfinished` / `finish_if_unfinished`), which refuses over a
  live claim. The sweep's (`close_unfinished_as`) also refuses once the entry's
  status isn't the listed one, since another window can have paused it. The
  claim is a lease (`FINISH_CLAIM_TTL`, 120 s): a liveness bound, not mutual
  exclusion. While holders keep running, two windows or processes never both
  move a branch for one entry, and a crashed holder blocks for at most the
  limit.
  It does not cover a holder stopped for longer than the limit that then
  resumes (process suspension), a wall-clock jump, or a journal lock that
  could not be acquired (`store_lock` fails open). A merge finish that holds
  a claim records the commit it is about to land (`oplog::record_landing`,
  the entry's `landing`, never on the listing) before the base moves, and
  only when the entry's starting tip is known and that commit builds on the
  tip without being it. A record that cannot be written, or a containment
  read that fails, refuses the finish before the base moves. A later
  finish or abort reads it (`oplog::landing`) and treats the merge as
  landed only when the base contains that commit: a finish then reports
  merged before its gates, whatever the worktree holds, and cleans up; an
  abort refuses and removes nothing, so Finish is always the next step. A
  bare `oplog::finish` on such an entry is written only after the branch
  provably holds the commit: the update discard's landed-under-claim done
  write, and a finish's (merge or update) done write when its settle fails.
  `reconcile` closes only `pending` entries and reads no claim.
- **A hosted pull request's resolve worktree is held in process:** its finish
  and its discard have no journal entry to claim, and every checkout of the
  repository finds the same worktree. Both take `AppState::hold_resolve` (keyed
  by the worktree in any spelling, released on drop) before they touch it; a new
  command that commits a resolution in one or discards one takes it too. The
  merge that makes the worktree and the sweep of leftover ones take none: neither
  can lose resolved work, only an automatic merge the user retries. The view's
  own hold (`finish-resolve`) is keyed by checkout path, so it can't see another
  checkout's finish.
- **A run that can make a commit waits for the user's hooks:** every such
  `git commit`, `cherry-pick` and `revert` run takes `WORKTREE_OP_TIMEOUT`.
  `cherry-pick --skip` is one, since it replays the rest of its sequence, and
  so is an amend under `--no-verify` or `core.hooksPath`, which can still run a
  hook. The commit after an agent session's turn (`live/checkpoint.rs`) isn't:
  it runs with every hook off, on `DEFAULT_TIMEOUT`.
  `every_commit_run_takes_the_worktree_budget` (git/ops.rs) pins each run. A
  timed-out one is reported as landed only through `or_landed`
  (git/commit.rs), which needs proof that HEAD is that run's commit, or, for a
  local pull request's Rebase and merge, through `settle_timed_out_replay`
  (git/ops.rs), which matches each new commit to its pick, in order, by author
  and author date, and past the first pick needs `CHERRY_PICK_HEAD` to name the
  last one, since a hook's own commit can pass for a pick; any doubt stays the
  timeout.
- **Test code runs git on `TEST_GIT_HANG_GUARD`** (`git/runner.rs`, test
  builds only): fixture helpers and direct calls to the plain spawn runners
  (`PLAIN_GIT_RUNNERS` in check L's script) in tests pass it, never
  `DEFAULT_TIMEOUT`. A budget a test passes to product code under test, the
  lock-taking and retrying wrappers included, stays the product's (a helper
  that does so takes an allowlist row; guard: check-rust-invariants check L).
- **Rust source-shape tests read syntax nodes:** a converted pin of how
  production code is written reads it through `crate::source_scan` (syn nodes
  from the test-only `syn` and `proc-macro2` dev-dependencies) rather than a
  text search over fn bodies, and builds its controls with the shared builders
  and control checks in `source_scan` (`appended`, `prepended`, `spliced`,
  `respell_first_callee`, `open_text`, `flips`, `holds`, `first_failing`)
  rather than a module-local copy. A new or edited pin names what failed (a
  `Result<(), String>` naming its first failing clause, or a violation list
  compared whole) and has an in-memory mutation control that asserts that
  clause or list exactly, through `flips` or an exact `assert_eq!`. Some
  checks still match spellings (a whole-file substring count of a helper or
  endpoint name over the production text, some with full-line `//` comments
  dropped and some with comments kept); a new pin reads nodes. A control
  may fail loudly (a red test) on a production spelling the code does not
  use, and is fixed when that spelling lands.
- **A test that writes a script and then runs it as a program** (a git hook, a
  fake tool on PATH) writes it with `crate::test_exec::write_executable`: on
  unix a `sh` child writes it, so no forked child of the test binary holds its
  write descriptor and the exec never fails with ETXTBSY. A file production
  code wrote in-process is removed and re-written with it before a test runs
  it (the helper alone keeps the file's inode, which a leaked descriptor still
  names; hooks.rs `rematerialize_pre_push`). A ratchet in test_exec.rs,
  `execute_bit_literals_match_the_allowlist`, pins the count of literal
  execute-bit modes per file, production lines included.
- **Forge gating:** per-action `Implemented` flags. Shared-with-GitHub
  controls gate on `canWrite || forgeFeatureReady` (GitHub must be zero-diff);
  provider-only controls gate on `forgeFeatureReady` alone with the flag
  `false` for GitHub; shared controls with different per-provider ids
  guard/dispatch on the common key and carry both id pairs. Write-access
  axes: availability decides what RENDERS; permission decides what's ENABLED
  (disable-with-reason, never hide); triage is its own lower tier — see
  `src/features/pulls/usePrCapabilities.ts`. Turning a shared flag on for
  another provider needs three sweeps on both sides of the IPC: controls that
  used the flag to mean the old provider (guard those on the provider),
  placeholder values whose comment cites the old gating, and, when a field
  goes from constant to computed, logic that never read it and now should. A
  new prop default on a shared component is the same flip: check every call
  site.
- A server-constrained field in a shared PATCH rejects the whole request when
  ineligible — model as `Option` + eligibility check; hide/omit when ineligible.
- **A Tauri package's two halves move together:** the crate
  (`src-tauri/Cargo.toml` → `Cargo.lock`) and its npm half (`package.json` →
  `pnpm-lock.yaml`) must agree on major.minor or `tauri build` refuses the
  pair. An npm bump already reddens appimage-check (its paths filter lists
  `package.json`); the blind spots are a crate-only bump and a lockfile-only
  drift inside a caret range, both gated by check-tauri-plugin-parity.mjs on
  every PR. A Dependabot group can't span ecosystems, so the two PRs combine.
- **CodeMirror/Lezer core packages are lockfile SINGLETONS**, gated by
  `scripts/check-lockfile-dedupe.mjs` (its `SINGLETONS` list): two installed
  copies of `@codemirror/state` throw at editor open, and a split
  `@lezer/highlight` drops theme coloring — neither shows in build or tests.
  Remedy is `pnpm dedupe`, then an `overrides:` pin in `pnpm-workspace.yaml`
  for a split that survives it.
- **Rate limits and absent gh reads:** limit copy comes from `forge-backoff.ts`,
  never a hard-coded provider: `rateLimitSummary` gives the one-sentence reason
  and `rateLimitClause` is the one spelling of "while {Provider}'s API rate
  limit is in effect", both over the one kind→provider map `FORGE_KIND_HOSTS`
  and the runner-pinned `HELD_RATE_LIMIT_TEXTS`. `rateLimitSummary` answers only
  for a bare limit, so a cause an app headline wraps keeps that headline. A Rust
  gh read that can mean absence sends a failure through `classify_gh_failure` in
  a pure `*_outcome` fn (RateLimited/Transport → Err, NotFound/Answered →
  absence), never "none" on a non-zero exit (guard: check-rust-invariants check
  J). The exceptions: star status (github/pr.rs, forge/github.rs) and the
  Explore README map Answered → Err too. An exit-0 body that won't parse rejects
  as well, while a parsed body missing a field keeps that field's meaning; the
  lock read needs a readable `locked`. The repo view is exempt: unreadable, it
  stays forge-status's Unresolved.
- **gh rate-limit hold:** `github/runner.rs` holds a gh call whose argv
  classifies to a limited (host, bucket) pair (REST core, GraphQL or search)
  and returns gh-shaped rate-limit stderr without spawning. Evidence comes
  from `forge::session::gh_error_is_rate_limit` (the one shared predicate) or
  a 429 status line. A hold ends when it runs out, when a call on its bucket
  that started after it succeeds (or gets a non-limit 4xx), on a recheck that
  sees quota (primary holds only, never before any secondary evidence on the
  hold has run out: a quota read can't lift a secondary limit), or on an
  auth-epoch bump. A result from a call or probe that started before the hold
  may lengthen it but never clears or shortens it. A new gh family joins
  `classify_call` only after its bucket is verified in gh's source, and
  unknown argv is never held. Frontend retry and backoff key on the shared
  `isRateLimitError` / `isAuthError` (`src/lib/forge-backoff.ts`), never a
  re-spelled match.

## Code comments

Constraint-statements only: the decision + one sentence of why (≤3 lines
typical, ~6 for genuinely multi-constraint blocks). KEEP-class content:
invariants, ordering/locking rules, deliberate non-obvious choices, cross-module
and IPC contracts, empirically-learned external-API/platform behavior, public-API
doc contracts. NEVER: what the code used to do or replaced, PR/issue/review
references, how a bug was caught, worked numeric examples where the principle
sentence suffices, narrating the next line, arguing the change is correct (the
commit message and PR own the story). Trim any comment you touch to this
standard.
Carve-out: measured figures a later reader would otherwise have to re-measure
(payload sizes, timed runs) may stay and cite their source (a PR or run
reference is fine there).

⚠ Rust doc-comment rewrites are a clippy surface — a `///` line starting with a
Markdown bullet char (`+`/`-`/`*`) mid-sentence turns the following lines into
`doc_lazy_continuation` lints. Run the Verification block's clippy line after any
doc-comment edit.

## Docs-sync (same change, unprompted)

CLAUDE.md defines the full rule; short form for a user-facing feature: site
`capabilities` (+ `FeatureRow` when it warrants; non-AI features in both site
views) → in-app guide `src/features/help/pages/<page>.ts` → a
`changelog.d/<added|changed|fixed>-<slug>.md` fragment (its body is the finished
Keep-a-Changelog bullet). The README is an overview: it changes only for a
headline capability (a one-line *Highlights* bullet) or a setup, requirements or
AI-configuration change. **Never hand-edit `## [Unreleased]` in `CHANGELOG.md`**
— it's *generated* from the fragments at release time; one file per change keeps
parallel branches conflict-free. The `fragment` check is **required** on master
and keys on paths — any `src/` or `src-tauri/` change needs a fragment, the
`no-changelog` label, or `skip-changelog` in the PR title. A `fixed-`
fragment needs the bug to be OBSERVABLE in a released build: check ancestry
(`git merge-base --is-ancestor <bug-sha> <release-tag>`), then manifestation
(dep/lockfile defects can be dev-only; a stale-cache bug means tracing every
refresh path of the key). A bug minted and fixed inside one unreleased window
gets no fragment. `changed-` fragments likewise name only surfaces a release has
shipped.

**Skills ship in TWO trees — edit both.** `.claude/skills/<name>` (the Claude
store) and `.agents/skills/<name>` (the vendor-neutral store the codex and
opencode lanes read) are separate committed copies, and nothing propagates an
edit between them, so a lane resolving the copy you did not edit gets stale
text. `scripts/check-skill-mirrors.mjs` gates every skill present in both trees
and is a required `guards` step; the skips it declares (`EXEMPT` for per-harness
rewrites, `SINGLE_TREE` for one-tree skills) each carry their reason. Line
endings, the two trees' `.claude/`-vs-`.agents/` path references, the
`/cmd`-vs-`$cmd` sigil, and harness-only frontmatter keys are normalized away —
everything else must match. The path rewrite is symmetric, so byte-identical
copies always compare equal; the script header records what that costs.

**In a delegated package the spec's `Docs-sync:` field is authoritative:**
apply exactly what it lists (those files are thereby in scope); "orchestrator
handles" → skip docs; silent spec + user-facing change → flag the gap in your
report, don't exceed scope.

Help-content specifics: shortcuts are `{{kbd:action-id}}` / `{{key:…}}`
tokens, never literal keys — but an action with no default on this
platform (`defaultBindingOf(a) === null`, palette-only) gets **no token at
all** (it renders the literal word "palette" — the `PALETTE_ONLY` set in
`src/features/help/resolve-body.ts`); mention it as plain prose. AI-only content
gated with `ai: true` + `{{ai}}…{{/ai}}`. Verify every claim against code; sweep
stale "coming soon" mentions when a feature ships. A guide line never STARTS
with three backticks (or tildes) unless it opens a real fence that a later
line closes: an unclosed fence turns the rest of its section into one raw code
block (`src/test/help-guide-markdown.test.tsx` fails on one). Every page is
listed in `GUIDE_SECTIONS` (`src/features/help/content.ts`), sets a `group` and
has its place in `GUIDE_GROUPS` (`src/features/help/guide-groups.ts`). Its `##`
and `###` headings feed the guide's **On this page** outline and its search, so
a heading says in two to six words what the reader wants to do or know, covers
everything down to the next one, and is not repeated on its page
(`src/test/guide-outline.test.tsx` fails on one). Keep each stretch under one
heading to about 800 words (a single longer list item is the exception). A
heading over AI-only text sits inside the `{{ai}}` block, and a heading or the
end of the page follows that block's `{{/ai}}`.

## Prevention standing rules (owner-adopted 2026-08-15)

- **Tripwire:** a fix that closes a CLASS of defect ships its mechanical guard
  in the same change — a biome `noRestrictedImports` entry, a `scripts/check-*`
  pattern or allowlist rule, or a pinning test. A swept class without a
  tripwire has re-opened before; the sweep alone is not the fix.
- **Class-grep at accept time:** when a review or session finding is accepted,
  grep its class immediately — fix every sibling in the same batch, or record
  the count with a named home. Never leave the Nth instance for a later PR. A
  grep for a JSX element ends the name with `([[:space:]/><]|$)`, as in
  `<Button([[:space:]/><]|$)`. The formatter breaks a multi-line tag right
  after its name, so `<Button[ />]` misses it (measured at 9d901b6c with
  `git grep -l -E` under `src`: 101 files against 218). On a CRLF checkout
  a pattern ending in `$` right after the name matches nothing, because the CR
  sits before the line end; `[[:space:]]` is what carries the multi-line case,
  since it matches the CR too. The `<` takes a generic component such as
  `<DiffView<AnchorRowData>`. With `[^A-Za-z]` as the bracket class, as in
  `<form([^A-Za-z]|$)`, the pattern also takes a dotted name such as
  `<form.Subscribe` for `<form>`. Run a known member as the control.
- **Conventions-sync:** a change that builds a reusable primitive adds its line
  to THIS file in the same change (the docs-sync rule, applied to idioms). A
  change to a hard rule also updates every file that states that rule, wherever
  it is restated — the always-loaded excerpt `.claude/rules/repo-safety.md`,
  `.claude/rules/rust-tauri.md` (rule 2), the root `CLAUDE.md` (rules 1, 2
  and 4), `CONTRIBUTING.md` (rules 1, 2 and 4),
  `.github/skills/code-review/SKILL.md` (rules 1 and 3), the repo `AGENTS.md`,
  the gitignored local mounts `.claude/agents/` and `.claude/skills/delegate/`
  where present (rule 4), and any carrier added later.
- **No inline gate predicates in CI YAML:** a check's logic never ships as an
  inline `node -e`/shell string in a workflow file — it is invisible to biome,
  to `node --test`, and to every static review lane (four independent defects
  once shipped in one such predicate). Extract to `scripts/check-*.mjs` with
  hit/miss fixtures in `scripts/checks.test.mjs` or the script's own
  `scripts/check-<name>.test.mjs`; the YAML step only invokes the script.
  `scripts/check-workflow-node-setup.mjs` fails a step that carries an inline
  interpreter program: an eval flag (`node -e`, `python -c`, `ruby -e`,
  `perl -e`, `php -r`, `deno eval`, `pwsh -EncodedCommand`), a program fed on
  standard input (a here-document, a pipe, `-`), a multi-statement string
  handed to `bash -c`, `sh -c`, `zsh -c`, `cmd /c` or `pwsh -Command`, a
  `shell:` that is not a plain shell, or `actions/github-script`. Shell
  written directly in a `run:` is not flagged for its length or for being a
  predicate, and a command that a `${{ }}` expression supplies is outside its
  reach. Its `INLINE_EXEMPT` map waives one named step with a reason, and a
  stale entry fails; the script's header lists what else the scan cannot see.
- **CI jobs are bounded and run Node from `.node-version`:** every job that
  runs steps carries a literal job-level `timeout-minutes` set from measured
  durations, and a job that runs Node or a Node package manager first sets
  Node up with `actions/setup-node` and `node-version-file: .node-version`,
  after checkout. A setup-node under `continue-on-error` covers a later step
  only if that step is `continue-on-error` too or its `if:` requires
  `steps.<id>.outcome == 'success'`. A job without a bound runs to GitHub's
  6-hour default on a hang, and the image's Node drifts from `.node-version`.
  `scripts/check-workflow-node-setup.mjs` gates both; its `EXEMPT` map waives
  only a container job or a composite action running Node, with a reason.
- **Guard scripts default CLOSED on inputs they cannot read:** every
  `scripts/check-*.mjs` validation guard enumerates its unreadable-input
  arms — unquoted or folded YAML scalars, binary bytes, deleted/missing
  files, empty corpora, non-string values, duplicate keys — and FAILS on
  them instead of skipping (not `scripts/check-rust-gate.mjs`: it selects the
  rust-tests matrix, skipping only on a valid exact identity a green run
  recorded whose head commit matches the identity's ten members,
  absences included, the tested `src-tauri` tree resting on the artifact
  name alone; a failed artifact lookup, or no verified match, runs the
  matrix; a candidate whose head listing cannot be read is rejected).
  Mining minted the fail-open-checker-arm class on 12+ records across 6 PRs,
  concentrated in the guard scripts the tripwire rule itself ships: a scanner
  that exits 0 on input it could not parse approves exactly what it cannot
  see. Each arm gets a miss fixture in `scripts/checks.test.mjs` or the
  script's own `scripts/check-<name>.test.mjs`, and an empty-corpus /
  zero-files-matched result is a FAIL or an explicit annotated skip, never a
  pass. **A PR that ships a scanner/guard is a parser-grade adversarial
  surface:** budget a dedicated adversarial loop over its input grammar
  (aliased/namespace imports, destructured params, catch bindings — the
  shapes reviewers actually threw) or ship the guard as its own PR — one
  cycle-3 PR (#425) paid 9+ consecutive reviewer rounds draining exactly those
  arms one at a time.
- **A guard exemption resting on "X can't import Y: that would be a cycle"
  is a claim to probe first.** In #784 such an exemption (toast.ts kept its
  own opener) drew two bypasses in two passes: an exported forwarder, then a
  call of the private holder. The cycle itself ran fine in the app, but it
  split `@/lib/toast` mocks built with `importOriginal`: the other side got a
  second, unmocked copy, and 4 test files went red. What removed both the
  exemption and the cycle was passing the dependency in from the caller
  (`toastComposedError`'s required `view.open`). Before ruling, run every test
  file that mocks either module of the would-be cycle.
- Under `scripts/`, replace a file another process may read with `renameOver`
  (blocks) or `renameOverAsync` (awaits) from `full-suite.mjs`, never a bare
  `renameSync`: Windows refuses the rename while the file is open.

## Definition of done

Verification green (failures quoted verbatim, passes one line each), the full
suites run once through the wrapper (`pnpm test:rust:full`,
`pnpm test:vitest:full` or `pnpm test:all:full`); edge cases exercised
(first/last/empty, boundaries); keyboard nav + palette registration wired for
new UI; docs-sync per the spec's `Docs-sync:` field (gaps flagged, never
silently skipped); footprint sweep via
`git --no-pager status` accounting for YOUR files only (the tree may hold the
user's parallel WIP and sibling packages — don't touch or explain what isn't
yours).
