# GitDesktop — agent guide

An AI-native, keyboard-first Git desktop client (Tauri 2 + React 19), with an Astro
marketing site in `site/`. This file is the standing brief for Claude/agents; the
full human conventions live in [CONTRIBUTING.md](CONTRIBUTING.md), product intent in
[PRODUCT.md](PRODUCT.md), and ongoing project state in Claude's project memory
(auto-loaded for Claude sessions; it lives outside the repo).

## Keep docs in sync with features — every time, unprompted

**When you add or ship a user-facing feature, update its docs in the SAME change —
don't wait to be asked:**

1. **`README.md`** — the overview, not the catalog: edit it only when a change adds,
   retires or reshapes a headline capability (a one-line *Highlights* bullet) or changes
   setup, requirements or AI configuration. Feature detail lives in the site catalog
   (step 2) and the in-app guide (step 3).
2. **Marketing site** — add the capability to `site/src/data/capabilities.ts`, the
   single source of truth for the catalog (set `ai: true` only for AI features;
   `highlight: true` to surface it on the home page). Then add or extend a
   `FeatureRow` in `site/src/pages/index.astro` when it warrants a section. That
   page has two synced views, **AI-native** and **Just Git** — put non-AI features
   in both, AI features in the AI view only. Then `pnpm build:site` to verify.
3. **In-app user guide** (`src/features/help/pages/<page>.ts`) — when a change adds or
   meaningfully alters a user-facing surface, update the matching guide section (or add a
   new one for a whole new surface), and keep it accurate (verify claims against the
   code, not memory). Shortcuts are `{{kbd:action-id}}` / `{{key:…}}` tokens, **never
   literal keys** (they resolve per-platform and reflect rebindings); gate AI content with
   the `ai: true` section flag + `{{ai}}…{{/ai}}` inline markers so *Hide AI* hides it.
   The tokens' rules are in the comment in `src/features/help/content.ts`.
   (Conventions + gotchas: `.claude/skills/gd-conventions/SKILL.md` §Docs-sync,
   "Help-content specifics", and the Claude project-memory topic
   `help-guide-content-conventions`.)
4. **Changelog fragment** — for any user-facing **app** change, add a
   `changelog.d/<added|changed|fixed>-<slug>.md` file whose body is the finished
   Keep a Changelog bullet (written for humans). The changelog ships in-app (release
   body + updater notes), so **site-only work gets no fragment** — steps 1–2 are its
   record. A fragment records a difference from what a release has shipped: a
   `fixed-` fragment needs the bug observable in a released build, a bug minted and
   fixed inside one unreleased window gets none, and a `changed-` fragment names
   only surfaces a release has shipped (ancestry and manifestation checks:
   gd-conventions §Docs-sync).
   **Never edit `## [Unreleased]` in `CHANGELOG.md` directly** — fragments
   are assembled there at release time, and one file per change keeps parallel
   branches conflict-free. Preview with `pnpm changelog:preview`; conventions live
   in `changelog.d/README.md`. CI keys on paths: the required `fragment` check
   fires on any `src/` or `src-tauri/` change; one that needs no fragment takes
   the `no-changelog` label or `skip-changelog` in the PR title.

When a change alters **existing** behavior, grep README / site / help for the old
wording (e.g. the feature's old phrase) rather than updating spots from memory — stale
copies of the same claim hide across all three surfaces.

When a change adds a prompt, question or step to an existing flow, also re-read that
section's universal sentences ("never asks", "only when", "always") in README, site and
guide: the new behavior can make a sentence false that no old-wording grep will find.

If a feature is too minor for a site `FeatureRow` or a guide section, it's fine to add
only the capability line + changelog fragment — but make the call deliberately, don't skip silently.

**Screenshots:** marketing-site screenshots for the **Just Git** view must be
captured with the app's *Settings → General → Hide AI features* ON, so they match
the AI-hidden experience. (See the Claude project-memory topic
`site-just-git-screenshots`.)

## Blog posts — anti-AI-tell copy rules and ship checklist (`site/src/content/blog/`)

Before drafting, editing or shipping a post, read `.claude/rules/blog.md`. It
loads by itself when a file under `site/src/content/blog/`, `design/linkedin/` or
`site/public/og/` is opened, and holds the copy rules, the `pubDate` scheduling
mechanics and the ship checklist. One part no diff or CI check will catch: a post
ships with its cover set, so confirm `design/linkedin/<slug>/cover.png` exists on
disk before calling a post shipped.

## Reader-facing prose outside the blog (README, changelog fragments, in-app guide, site copy)

The blog rules (`.claude/rules/blog.md`) are post-specific in their mechanics
(wrap band, closers, scheduling), but the core tells are register-independent.
Apply these to ALL reader-facing prose — `README.md`, `changelog.d/` fragments,
the in-app guide (`src/features/help/pages/`), and site copy outside the blog:

- **No paired "— aside —" interrupters** — recast with commas or parentheses.
  Single em-dash glosses are fine in moderation; the paired interrupter is the
  tell, not the gloss. Quoted UI strings are exempt: quote the app's copy
  verbatim, whatever punctuation it carries.
- **No earnestness performance or valuation tics** ("honest", "genuinely",
  "truly" as sincerity markers; "worth knowing") and **no takeaway scaffolds**
  ("the key insight…", "here's the part that…").
- **Antithesis budget**: keep "X, not Y" where the contrast IS the technical
  point; cut reflex uses.
- **Flagged words**: owner-flagged AI-register vocabulary, recast on sight even
  where the use feels natural; code comments exempt. Current list:
  "load-bearing". The list lives only in this bullet (the blog rules point
  here), so additions stay a one-place edit.

The in-app guide's back-catalogue predates this rule and gets swept as its own
change; new or edited guide sections follow it now.

When you report a change, give each changed line of copy its own entry, the
app's own strings included: the old wording, the new wording and why, never
inside a bundled item.

## Everyday commands

```sh
pnpm build      # typecheck (tsc) + bundle the frontend
pnpm exec biome check ./src/   # lint/format CHECK (no mutation)
# `pnpm lint` is a --write rewrite of src/ AND site/ (repo-safety rule 4): never
# run it tree-wide; the per-file formatting rules live in gd-conventions
cargo fmt --manifest-path src-tauri/Cargo.toml   # format Rust in your own task worktree (CI checks the whole crate)
pnpm build:site         # build the marketing site
pnpm changelog:preview  # preview pending changelog.d/ fragments
pnpm run checks         # guard scripts + self-tests (the CI guards job)
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
# while iterating: scoped tests
pnpm exec vitest related --run <changed src files> <edited test files>
cargo test --manifest-path src-tauri/Cargo.toml <module path>::
# before done: the full suites once, through the lock wrapper
pnpm test:vitest:full   # Vitest component/interaction tests (jsdom)
pnpm test:rust:full     # Rust unit tests
pnpm test:all:full      # both
```

Run the full suites once at the end, through the wrapper and in the background
(a full run may wait for another session's); a raw `pnpm test` or unfiltered
`cargo test` is the violation, since two full suites overlapping across
sessions red tests that pass solo. Scoping rules: gd-conventions, "Scoped while
iterating, full once at the end".

## A few house rules (see CONTRIBUTING.md for the rest)

- **Conventional Commits** with a scope: `feat(github,issues): …`, `fix(diff): …`.
- **Comments state constraints, concisely** — the decision plus one sentence of why
  (≤3 lines typical). Write only what the code can't show: invariants, deliberate
  non-obvious choices, cross-module contracts, hard-won external-API/platform
  behavior. Never change-history or PR references (commit messages own the story),
  never narrate the next lines or argue the diff is correct. (Multi-constraint
  blocks may run ~6 lines; measured figures a later reader would have to re-measure
  may stay and cite their source — a PR or run reference is fine there.) Trim any
  comment you touch to this standard.
- **Don't edit `src/components/ui/`** — those are vendored shadcn/Base UI primitives;
  fix at the feature/call-site level, except the sanctioned local deltas inventoried
  in `src/components/ui/README.md` (a re-vendor silently reverts them).
- **Keyboard-first, WCAG AA** — wire arrow-key nav for any new selectable list in the
  same change; never convey meaning by color alone; keep destructive paths confirmed.
- **React best practices** — before writing or refactoring any React component or hook,
  load the `vercel-react-best-practices` skill and apply it as you write (it doesn't
  auto-load — pull it in yourself). Vercel's 70-rule playbook: waterfalls, bundle size,
  data fetching, re-renders, memoization.
- **macOS Edit menu** — the app builds its own menu bar in
  `src-tauri/src/app_menu.rs::build_menu`. Whatever you change there, keep all seven Edit
  `PredefinedMenuItem`s (undo, redo, separator, cut, copy, paste, select-all) or derive
  from `Menu::default()`, or macOS text editing breaks in every input.
- The site deploys to Cloudflare Pages at `gitdesktop.app` (`base: "/"`).
