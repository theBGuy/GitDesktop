<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="GitDesktop logo" width="88" height="88">
</p>

<h1 align="center">GitDesktop</h1>

<p align="center"><strong>An AI-native, keyboard-first Git desktop client</strong></p>

<p align="center">
  <a href="https://github.com/theBGuy/GitDesktop/releases/latest"><img alt="Download the latest release" src="https://img.shields.io/badge/Download-latest_release-4FE0C4?style=flat-square"></a>
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache_2.0-555?style=flat-square"></a>
  <img alt="Platforms: Windows, macOS, Linux" src="https://img.shields.io/badge/platforms-Windows_%7C_macOS_%7C_Linux-555?style=flat-square">
</p>

<p align="center">
  <a href="https://gitdesktop.app">Website</a> ·
  <a href="https://gitdesktop.app/features/">All features</a> ·
  <a href="https://github.com/theBGuy/GitDesktop/releases/latest">Download</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

GitDesktop is a free, open-source Git client for Windows, macOS and Linux.
It handles staging, diffs, branches and history for any remote, and runs the
whole pull-request loop (review, checks, merge) on GitHub, GitLab and
Bitbucket without a browser tab. AI drafts commits, reviews code and explains
CI failures with the provider you choose, local models included. One switch
hides all of it.

Coming from GitHub Desktop? GitDesktop keeps the same approachable model and
adds the review loop, other forges and offline local pull requests.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="site/src/assets/readme/loop-poster.webp">
  <img src="site/src/assets/readme/loop.gif" width="960" alt="GitDesktop committing three staged files with an AI-written message, publishing the branch, opening a pull request with an AI-drafted title and description, watching its three checks pass, and squash-merging it with the remote branch deleted">
</picture>

## Install

**[Download the latest release](https://github.com/theBGuy/GitDesktop/releases/latest)**
and pick the installer for your OS under **Assets**. On macOS you can also use
Homebrew:

```sh
brew install --cask thebguy/tap/gitdesktop
```

macOS builds are signed and notarized, and updates are signature-checked before
they install. The app checks for updates in the background and installs
one only when you say so (Settings → Updates). To build from source, see
[Development](#development).

## Highlights

### Git and your forges

- **The whole pull-request loop**: review, comment, approve, watch checks and
  merge on GitHub, GitLab and Bitbucket Cloud.
- **Local pull requests**: review any two branches offline, then publish the
  result as a real pull request, comments included.
- **Issues where you work**: GitHub and GitLab issues in the app, Jira Cloud on
  any repository, plus GitHub Discussions and Projects boards.
- **My work**: one inbox for your pull requests, review requests and issues
  across GitHub and GitLab, plus pull requests from your recent Bitbucket
  repositories.
- **Repository tabs**: keep the repositories you work in open above every
  screen, each one right where you left it while the app stays open.
- **A GitHub Actions cockpit**: filter runs, follow jobs step by step, read
  failed-step logs, and re-run, cancel or dispatch.
- **Precise staging**: stage lines, hunks or files from unified or split diffs
  highlighted in about 190 languages.
- **Deep git tooling**: interactive rebase, merge previews, worktrees, recovery
  of lost work, and bulk branch cleanup.
- **Keyboard-first**: a command palette, rebindable shortcuts, and arrow-key
  navigation in every list.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="site/src/assets/readme/lines-poster.webp">
  <img src="site/src/assets/readme/lines.gif" width="960" alt="Dragging across lines in two hunks of a diff and staging just those lines with a keyboard shortcut, while a debug console.log line stays unstaged">
</picture>

### AI, when you want it

- **Commit messages and pull-request descriptions** drafted from your diff,
  following your own instructions.
- **Reviews that remember**: iterative, optionally agentic reviews and
  security audits that build on earlier rounds and other reviewers' findings.
- **CI debugging**: turn a failed job's logs into a root cause and a fix.
- **Coding agents with guardrails**: let Claude Code, Codex, Copilot, opencode
  or Google Antigravity (on Windows) research, plan and edit in one session.
  You choose what it may do without asking, answer its requests in the app,
  and keep the result as a branch or a local pull request. It works in a
  worktree of its own, in your checkout, or in a container (every agent but
  Antigravity, one turn at a time and without asking).
- **MCP in both directions**: give agent sessions your MCP servers (Codex takes
  local ones only), or expose a repository, read-only by default, to Claude
  Desktop, Cursor or Claude Code.
- **Your provider, or none**: cloud APIs, any OpenAI-compatible endpoint, local
  or LAN Ollama, or the agent CLIs you already use.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="site/src/assets/readme/review-poster.webp">
  <img src="site/src/assets/readme/review.gif" width="960" alt="An agentic AI review in GitDesktop: it reads files across the repository, then reports that nothing blocks the merge but two tests can't fail the way their names say, and suggests a fix for each">
</picture>

Every feature is listed at **[gitdesktop.app/features](https://gitdesktop.app/features/)**,
and the in-app user guide (`F1`) walks through each screen.

## Setup

Only `git` is required; each integration needs what its row lists.

| To use | You need |
|---|---|
| Any repository | `git` on your `PATH` |
| GitHub: pull requests, Actions, issues, Projects | The [GitHub CLI](https://cli.github.com), signed in with `gh auth login`. Projects boards also need the `read:project` scope to view them and `project` to edit them (`gh auth refresh -s project`). For GitHub Enterprise, run `gh auth login --hostname <host>`. |
| GitLab, including self-managed | The [GitLab CLI](https://gitlab.com/gitlab-org/cli), signed in with `glab auth login` (add `--hostname <host>` for self-managed). |
| Bitbucket Cloud | An Atlassian API token, added under Settings → Accounts. |
| Jira Cloud | A Jira project linked per repository (**Link Jira project…** in the repository menu), with its own Atlassian API token or your Bitbucket one. |
| AI features | A provider under Settings → AI (see below). |

GitDesktop stores no GitHub or GitLab sign-in token: those requests go through
`gh` and `glab`. An optional GitLab review-bot token is kept in the OS keychain.
Settings → Accounts switches the active GitHub account per host.

## AI configuration

- **Providers**: Anthropic, OpenAI, Google AI Studio, OpenRouter, Ollama Cloud,
  any OpenAI-compatible endpoint (with presets for the Vercel AI Gateway,
  DeepSeek, Mistral and Z.ai), local or LAN Ollama, and the Claude Code, Codex,
  GitHub Copilot, opencode and Google Antigravity CLIs, which need no key
  (Antigravity runs on Windows and needs agy 1.5.20 or newer). Generation and
  review can use different models.
- **Keys** stay in the OS keychain (Windows Credential Manager, macOS
  Keychain, libsecret). A server outside the built-in list must be added to
  **Allowed hosts** in Settings → AI before any request reaches it.
- **Instructions** shape AI generations and reviews: global ones in
  **Global instructions** under Settings → AI, alongside per-repository ones
  in `.gitdesktop/instructions.md`.
- **Keep files out of AI context** with `.gitignore`-style patterns,
  globally in **Excluded files** under Settings → AI or per repository in
  `.gitdesktop/aiignore`. A changed file's context menu offers **Exclude from
  AI**, and the repository menu's **Manage files… → AI excluded** shows what
  each rule hides. The patterns filter the diffs that go into drafts and
  non-agentic reviews. They don't limit an agent session, an agentic review, or
  Codex, which can open files itself, for drafts too.
- **Hide AI features** (Settings → General) hides every AI surface, mutes AI
  notifications and pauses automations. Your configuration stays put for when
  you turn it back on.

## Privacy

GitDesktop never collects your code, file contents, or repository details.
Optional anonymous usage analytics can be turned off in Settings → General,
and masked session replay stays off until you opt in. Full details:
[PRIVACY.md](PRIVACY.md).

## Development

You'll need a Rust toolchain, Node 24.15+ or 26+, and pnpm.

```sh
pnpm install
pnpm tauri dev                  # run the app
pnpm build                      # typecheck and bundle the frontend
pnpm exec biome check ./src/    # lint and format check
pnpm test:vitest:full           # component tests
pnpm test:rust:full             # Rust unit tests
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers conventions, testing and the PR
process.

### Architecture

- `src-tauri/src/git/`: typed Tauri commands over the system `git` (porcelain
  v2 parsing, per-repository locks, timeouts).
- `src-tauri/src/forge/` and `src-tauri/src/github/`: GitHub through `gh`,
  GitLab through `glab` and Bitbucket over its REST API, all mapped onto the
  same models; Jira, also over REST, keeps models of its own.
- `src-tauri/src/live/`: the engine behind agent sessions, with a driver for
  each coding-agent CLI.
- `src-tauri/src/agent.rs`: runs those CLIs for keyless AI, reviews and CI
  debugging.
- `src-tauri/src/mcp_server/`: the MCP server that exposes a repository to
  other tools.
- `src/lib/`: invoke bindings, TanStack Query hooks, the AI layer (the Vercel
  AI SDK over the Tauri HTTP plugin), settings and the hotkey registry.
- `src/features/`: one folder per screen.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for setup,
the conventions we follow (Conventional Commits, Biome, a `changelog.d/`
fragment for user-facing changes), and how to open a good PR. Please also
read the [Code of Conduct](CODE_OF_CONDUCT.md). For questions, see
[SUPPORT.md](.github/SUPPORT.md); to report a vulnerability, follow
[SECURITY.md](SECURITY.md).

## Sponsor

GitDesktop is free and open source under Apache 2.0. If it earns a place in
your daily workflow, you can support continued development:

- **[GitHub Sponsors](https://github.com/sponsors/theBGuy)**
- **[Buy Me a Coffee](https://buymeacoffee.com/theBGuy)**

## License

Licensed under the [Apache License 2.0](LICENSE).
