---
paths:
  - "src/**/*.tsx"
  - "src/**/*.ts"
---

# Frontend quick rules (the most-violated subset)

> Excerpted from `.claude/skills/gd-conventions/SKILL.md` §Frontend conventions and §Seam
> idioms — read the first in full, and the seam entries your change touches, before
> substantive frontend work; this file is the tripwire, not the playbook.

- Every new selectable list gets arrow-key navigation in the same change
  (`listKeyboardNav`, `src/lib/list-keyboard-nav.ts`) — invariant, not polish.
- Any new tab/surface/action needs an ACTIONS entry in `src/lib/hotkeys/registry.ts` +
  `useHotkeyAction` wiring in the same change (`defaultBinding: null` = palette-only).
- Shortcut hints render via `isMac` / `formatBinding` — never a literal ⌘ or "Ctrl+".
- Destructive paths confirm via the shared `useConfirm`/`ConfirmDialogHost` primitive;
  commit-level prompts share wording through `src/features/history/commit-confirms.ts`,
  stage-over-conflict-markers prompts through
  `src/features/repository/conflict-confirms.ts`. Prompts are repo-scoped by default
  (a switch or close cancels them); app-level prompts pass `scope: "app"`.
- Disabled actions explain why: `DisabledReasonButton`, or `useDisabledReason` +
  `ARIA_DISABLED_CLASS` on raw-button and form-wrapped-Button (`form.SubmitButton`)
  sites — never hide, never a bare `disabled`.
- Truncated user/repo content: `clipTitle`/`clipTitleFromText` only-when-clipped; Base UI
  Select rows via `SelectClipText` as the row's SOLE child; file/directory paths
  middle-truncate via `PathText` (`src/components/path-text.tsx`), never hand-rolled.
- Semantic state tokens (`--success`, `--warning`, `--info`, `--merged`, `--destructive`)
  — no hardcoded green/amber/red classes; never meaning by color alone.
- Per-variant copy/labels/glyphs are `Record` lookups, never ternary chains.
- Loading: `ListRowSkeletons` for bordered row lists, `LazyPanelFallback` for Suspense —
  never `fallback={null}`, no spinner where skeletons exist. A boot-path boundary over a
  panel with a settled resting state renders that state as its fallback instead
  (`DiffRestingFallback`, message shared via `diff-resting-message.ts`), with an
  aria-busy region and its sr-only status beside it rather than inside it.
- Queries with identity axes beyond the repo use `keepPreviousDataForKeyAxes`; callers
  gate derived UI on `!isPlaceholderData`.
- Before a paint-time or polled read calls a Tauri command, read its Rust body: a `list`
  command can prune, sweep or write first. Call its side-effect-free form, or add one
  (`listUserWorktrees(repo, { prune: false })` is the model).
- Never pause a poll when the window loses focus (owner ruling: the user works in an
  editor with GitDesktop on another screen): cut each poll's cost instead. A
  minimized-only pause is an open owner call.
- A mutation whose host can unmount mid-flight rides `await mutateAsync` continuations,
  never `.mutate(vars, { onSuccess })` — react-query drops per-call callbacks on unmount.
- Open-transition resets ride `useSeedOnOpen` — a bare `if (open)` effect re-fires when a
  hidden `<Activity>` tab re-mounts on show.
- Mount a dialog whose success path switches tabs once in `RepositoryView`, outside the
  tab panels, and open it through the ui store (`CreateLocalPrDialog`): in a tab panel
  the switch hides its host, so its close waits until that tab is shown again.
- Per-repo state in a Zustand store outside `ui.ts` is either keyed by repository or
  cleared by the store itself, in a `useUiStore.subscribe` that fires when `repoPath`
  changes (`confirm.ts`): `CROSS_REPO_RESET` can't reach it, so unkeyed state leaks into
  the next repo, where remounted views act on it.
- Test scroll and focus rules in WebKit too, at 85%, 90%, 110% and 125% zoom: it cuts scroll
  positions to whole pixels under zoom and has no scroll anchoring, so jsdom and Chromium
  pass code that moves the reader's place on macOS.
- Docs-sync rides the same change: site capabilities → help `pages/<page>.ts` →
  `changelog.d/` fragment (never hand-edit CHANGELOG.md's Unreleased); the README
  only for a headline capability or a setup, requirements or AI-configuration change.
- Typecheck = `pnpm exec tsc -b --noEmit` (or `pnpm build`) — plain `tsc --noEmit` is a
  NO-OP in this repo (project references) and passes without checking anything.
- Tests: iterate SCOPED with
  `pnpm exec vitest related --run <changed src files> <edited test files>`, plus
  `node scripts/check-banned-patterns.mjs` on every frontend step (it scans `src/test/`
  too, and tsc, biome and vitest all pass code it fails); before done, run the full
  suite ONCE through the wrapper, `pnpm test:vitest:full`
  (`pnpm test:all:full` when Rust changed too), in the background. A raw `pnpm test`
  or `vitest run` is the violation: full suites overlapping across sessions red tests
  that pass solo (rules + shared-infrastructure list: gd-conventions, "Scoped while
  iterating, full once at the end").
- Untrusted JSON in TS derivers (CLI output, forge payloads): `typeof`-guard every
  field and try/catch per item — one malformed record must never blank the list.
