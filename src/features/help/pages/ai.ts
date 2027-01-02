import type { GuideSection } from "../content";

export const aiPage: GuideSection = {
  id: "ai",
  label: "AI & automations",
  group: "ai",
  ai: true,
  body: `# AI & automations

GitDesktop uses AI for commit messages, branch names, PR titles/descriptions, issue and
release drafts, PR reviews, CI debugging, and agent sessions. It's entirely optional and
configured in **Settings → AI**.

## Providers

Bring your own model:

- **Anthropic, OpenAI, Google AI Studio, OpenRouter, Ollama Cloud** — paste an API key
  (stored in your OS keychain, never in app files). Google AI Studio is Gemini: save
  the key and the model picker fills with your live Gemini catalog.
- **OpenAI-compatible** — any endpoint that speaks the OpenAI API, with one-click presets
  for **Vercel AI Gateway, DeepSeek, Mistral, and Z.ai (GLM)**.
- **Ollama (local or LAN)** — a local model (your code never leaves your machine), or one
  running on another machine on your network — set its URL in Settings.
- **Claude Code, Codex, GitHub Copilot, opencode, Google Antigravity CLIs** — *keyless*:
  they reuse your existing CLI login, with no API key (Antigravity signs in with your
  Google account in \`agy\` itself, and GitDesktop never reads its credentials). Pick
  **opencode**, **Codex**, **GitHub Copilot**, or **Google Antigravity (CLI)** and the
  model picker fills from the CLI's own catalog (opencode's custom providers included);
  opencode, Codex, and Antigravity start on your account's default model.
  opencode's own hosted catalog includes free models that need no sign-in. The
  CLI agents also power agent sessions, where they can change files, and can
  read repo files for deeper reviews. They also drive **generation** (commit messages,
  PR descriptions, and the rest): pick one under the AI provider or review model in
  Settings. Generation runs the CLI per request, so it's noticeably slower than an
  HTTP provider and draws on your plan's quota; the agent only completes the prepared
  prompt and never explores the repo on the generation path. Codex is the exception: it
  has no prompt-only mode, so it may still read files in the repo (read-only sandbox).
  In a project with a \`.codex\` folder it starts in an empty folder outside the project,
  with the prompt GitDesktop prepared and the project's \`AGENTS.md\` files, or
  \`AGENTS.override.md\` where a folder has one, up to 32 KiB in all.
  In a project with opencode settings (such as a \`.opencode\` folder or an
  \`opencode.json\` file), opencode 1.x (from 1.17.1) starts in such a folder too, with
  the prompt alone. Where Codex, or opencode 1.x from 1.17.1, reads files for
  **Debug with AI** or **Resolve with AI** in such a project, it reads a copy of your last
  commit, without your uncommitted edits. If that copy can't be made, it starts in such an
  empty folder instead.
  GitDesktop runs opencode 1.x and 2.x (2.x from 2.2.0,
  tested with opencode 2.2.0 to 2.3.2), and an opencode it can't run is named, with the
  version it reports, in **Settings → AI**, the PR review panel, and **Settings → About**
  before any run. On Windows, opencode doesn't start while the folder it starts in, usually
  the repository's top folder, holds a program file named like a tool opencode uses, such
  as \`git.exe\`, and the message names the file to remove or rename; a session in a
  container still starts.
  Google Antigravity runs on Windows only in this release and needs agy 1.5.20 or newer;
  an older agy, or another operating system, is named in the same places. Each
  Antigravity run draws on your weekly Antigravity quota, and its effort comes from the
  model you pick (one whose name ends in low, medium, high or xhigh).

You can set **separate models** for generation (commit/PR messages) versus review. Toggle
**Use a different model for security audits** under the review model to give audits their own
provider/model — e.g. a stronger model for audits and a faster one for general reviews.
Left off, security audits use the review model. The choice applies to both automated audits
and the **Security audit** button on a PR; picking a model in the PR panel still overrides
both for that one run.

**Default agent.** Under **Agent sessions**, *Default agent* decides which CLI new
sessions open on. On **Auto** they follow the AI provider above whenever it's an agent
CLI (and start on Claude when it isn't), so choosing Codex as your provider starts your
sessions on Codex too. Pick an agent explicitly to pin it whatever the provider is.
Either way it's only the starting point: each session can pick another. The same group
holds **Continue sessions after a restart**, **Let agents ask other agents**, **When
Claude flags a message**, **Move finished sessions to Earlier** and the isolation new
sessions start with (see *Agent sessions*).

**Custom & LAN servers — allowed hosts.** To reach an Ollama or OpenAI-compatible server
that isn't \`localhost\` (a box on your network, or a self-hosted endpoint), enter its URL in
Settings → AI and add its host to the **Allowed hosts** list — or click **Allow host** on the
prompt that appears next to a not-yet-permitted URL. Built-in providers and \`localhost\` are
always allowed; every other host must be on your list, which GitDesktop checks before each AI
request so it never reaches a server you didn't authorize.

## Generation

AI streams into the same inputs you'd type in, so it's always editable: **commit
messages**, **branch names**, **PR titles and descriptions**, **issue drafts**, **release
notes**, and **repository descriptions**. With Codex and Antigravity the whole draft
arrives at once.

The dialogs that draft an issue, a pull request, or release notes keep generating after
you close them before any of the draft has arrived. Close one with nothing typed and
nothing generated yet, and the run still finishes: a toast announces the draft when it
lands, and its **View** action brings the dialog back with the draft in place. Once
there's text to lose, closing asks first: **Keep editing** leaves the run going, and
**Discard draft** stops it, so no draft and no toast follow. Switching repositories
discards a draft that's still in flight, since it belongs to the repository it started in.

A repository description generated in **Repository settings** keeps running across a
repository switch, held for the repository it started in. Close that dialog while it
runs and a toast tells you when the description is ready; **View** reopens it on
**General**, and from another repository it names the one to switch back to.

## Instructions & privacy

- **Instructions** steer AI generations and reviews: set **global** instructions in
  Settings (e.g. "Follow Conventional Commits") and project rules in a per-repo
  \`.gitdesktop/instructions.md\`; the two are used together.
- **AI-ignore patterns** keep sensitive or noisy files (lockfiles, vendored folders) out
  of the AI's context while still committing them normally — global in Settings, or
  per-repo via \`.gitdesktop/aiignore\`. A model that reads your repository itself isn't
  limited by them: an agent session, a review with **Agentic review** on (see *Pull
  requests*), or Codex, which can read files for a draft too. They're \`.gitignore\`
  patterns: \`secrets.env\` hides that file at any depth, \`/secrets.env\` only the copy
  at the repo root, \`node_modules\` or \`vendor/\` a folder wherever it sits, and
  \`docs/*.log\` just that folder's logs. A \`!\` line puts back something a broader
  pattern hid — to spare a file inside an excluded folder, exclude the folder's
  *contents* (\`vendor/*\`, not \`vendor/\`), since git never re-includes below an
  excluded directory. Your global patterns are applied last, so a repo's committed file
  can never re-expose what you excluded yourself.
  While patterns are set, any part of a diff whose file can't be identified is kept
  from AI too, so outside an agentic review GitDesktop puts no part of a diff into a
  draft or review prompt without checking it against them.
  No need to hand-edit the file: {{secondaryclick}} a changed file → *Exclude from AI*
  (the file, its folder, or its file type — or a multi-selection) appends to
  \`.gitdesktop/aiignore\`, creating it if needed — an anchored line (\`/src/config.ts\`,
  \`/vendor/\`) for exactly the file or folder you picked.
- **See what your patterns hide.** The repo ⋮ menu → *Manage files…* has an **AI
  excluded** tab (also a command palette entry of its own, **AI excluded files**,
  which opens straight onto it). It lists every tracked or untracked file the
  patterns hide right now, plus any file whose name can't be read as text: those
  are always kept from AI, in their own always-hidden row. Rule-hidden files are
  labelled with the rule that decided them and whether it came from **Repo**
  (\`.gitdesktop/aiignore\`) or **Global** (Settings). Untracked files your
  \`.gitignore\` already hides aren't listed, since the diffs GitDesktop sends never
  include them.
  Above the list are your rules in evaluation order with how many files each one
  hides; click a rule to narrow the list to its own matches. A \`!\` line that
  decides nothing is flagged right there, and where an earlier rule excludes the
  folder it sits in, the flag carries the fix (exclude \`dir/*\` rather than
  \`dir/\`). Select files and **Remove** the rules behind them — repo rules are
  deleted from \`.gitdesktop/aiignore\`, so commit the change to share it; global
  rules leave your Settings patterns and stop applying in every repository. Going
  the other way, the **Tracked** tab's **Exclude … from AI** hides a whole selection
  in one step. If your AI settings can't be read, the **AI excluded** tab says so and
  offers **Retry**.
- **AI text leaves out your folders.** In commit messages, pull request text, reviews,
  plans and research reports, a file is named from the project down (\`src/cart.ts\`) and
  your home folder reads \`~\`. Code blocks normally stay as the AI wrote them.
- **Hide AI features** (Settings → General) hides the AI surfaces (finished AI activity
  in the activity dock and notification inbox included), mutes AI desktop notifications,
  and pauses your automations — nothing new runs or posts while it's on. Your
  configuration and rules are kept, and automations start again when you turn AI
  features back on.

## Automations

**Automations** (Settings → Automations, and per-repo via the repo ⋮ menu → *Automations…*)
run an AI action automatically at a point in your workflow — so a routine review happens
without you asking. It's a **lifecycle grid**: one section per moment — *On commit*, *On pull
request opened*, and *On new commits to a reviewed PR* — with **AI code review** and **AI
security audit** as toggles under each. There's no "add a rule" — a given moment × action
exists at most once, so you can't create conflicting duplicates. Reviews use the review model
from the AI section (security audits use the dedicated audit model when you've set one); PR
results are posted as a comment, commit results open from their notification row, and from
**Automation history** whatever your **Notify on** choice for **Automation results** is.
**Review draft PRs when created** (off by default) controls draft handling:
left off, a draft PR gets its automated first review when it's marked ready for review, not
at creation — marking it ready **in GitDesktop** always fires that first review, while a
draft readied elsewhere is picked up by the background catch-up poller within its window.

- **Branch conditions.** Each enabled action can be scoped to branches: *only these branches*
  (include globs) and *except these* (exclude globs — an exclude always wins; an empty include
  means all branches). For the PR moments, a **Match against** selector picks *Source branch*,
  *Target branch*, or *Either branch*. A **Try a branch** field tells you live whether a branch
  would run, and names the exclude that skips it. Glob syntax matches branch rules — \`*\` within
  a path segment, \`**\` across \`/\`, \`?\` one character, \`{a,b}\` alternation.
- **Save / Discard.** Both surfaces edit a draft (no per-toggle autosave): the repo dialog
  behind Cancel / **Save changes**, and Settings behind **Save changes** / **Discard**, where
  Discard asks first.
- **Per-repo overrides.** The repo dialog shows the **effective** state (global defaults merged
  with this repo's overrides), badges each overridden cell as *Overridden*, and can enable an
  action that's globally off. **Reset to global defaults** drops every override so the repo
  inherits again.

On new commits to a reviewed PR only re-reviews PRs you've already reviewed in that mode, and
cancelling an auto re-review dismisses that commit so it won't run again on restart — a genuinely
new commit still triggers. On pull request opened also catches up your own PRs opened outside the
app (via the CLI, the web, or a bot) that never got their initial review — a non-draft PR of yours
opened in the last two weeks and not yet reviewed gets one automatically on the next poll. Existing rules from the older flat list are migrated automatically on
first load; any duplicates are merged and disclosed once with a toast.

## Automation history

**Automation history…** (the repo ⋮ menu, or the *Automation history* row at the bottom of
the activity bell) is this repository's decision log. It opens on the repository's effective
configuration, one line per moment, then lists every recorded decision, newest first.

- **Skips are recorded too.** Each line names the action it belongs to and what came of it:
  posted as a comment, review saved, skipped because branch conditions didn't match, already
  reviewed, a draft while draft reviews are off, skipped because the pull request's head
  commit changed before the review ran, handed off to another review run, failed (with
  the error), timed out, cancelled, or didn't settle (the app closed mid-run, or another
  instance owns the run and will still post). When a moment is switched off entirely,
  nothing is recorded for it, and the configuration lines at the top say so.
- **Repeats read as summaries.** A decision that recurred coalesces into one row with its
  count — "Skipped 23 commits — branch conditions didn't match" for a run of commits, or
  "(seen 4×)" for a pull request checked again.
- **Pull request rows open their pull request** on click or Enter; a commit row with a
  stored result carries a **View result** button that opens it, and markers are text. The
  arrow keys walk the whole list.
- **Pausing is logged.** With an automation enabled, turning **Hide AI features** on
  records *Automations paused*, and turning it off records *Automations resumed*, so a
  quiet stretch in the log carries its own reason. While GitDesktop runs on its defaults
  after your settings were lost, automations stay paused and a line at the top of the log
  says so.

The command palette ({{kbd:command-palette}}) can also run your enabled automations
against the pull request you currently have open, without waiting for the next trigger.
It needs a pull request in view to have a target, and it confirms before starting, since
the result posts as a comment on that pull request.`,
};
