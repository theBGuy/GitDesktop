import type { GuideSection } from "../content";

export const bitbucketPage: GuideSection = {
  id: "bitbucket",
  label: "Bitbucket repositories",
  group: "hosting",
  body: `# Bitbucket repositories

## Connect with an API token

GitDesktop works with **Bitbucket Cloud** repositories. Connect once in **Settings →
Accounts**: create an **Atlassian API token** at id.atlassian.com, then enter your
Atlassian **account email** (not your Bitbucket username) and the token. It needs the
five read scopes \`read:user:bitbucket\`, \`read:workspace:bitbucket\`,
\`read:repository:bitbucket\`, \`read:pullrequest:bitbucket\`, and
\`read:pipeline:bitbucket\`. To also **act on** pull requests and Pipelines (below), add
the write scopes \`write:pullrequest:bitbucket\`, \`write:pipeline:bitbucket\`, and
\`admin:pipeline:bitbucket\` (pipeline variables & config). To **manage repositories** —
publish a local repo, edit repository settings, branch restrictions, default reviewers,
webhooks, or delete — also add \`write:repository:bitbucket\`,
\`admin:repository:bitbucket\`, \`delete:repository:bitbucket\`, and the webhook scopes
\`read:webhook:bitbucket\`, \`write:webhook:bitbucket\`, and \`delete:webhook:bitbucket\`.
A write fails with a clear message if the token lacks the matching scope. The token is
stored in your OS keychain — never in app files.

## Clone a repository

Once connected:

- **Clone browser** — the **Clone repository** dialog ({{kbd:clone-repository}}) gains a
  **Bitbucket** tab that lists your repositories to filter and clone. (Cloning a private
  repo uses your system git credentials, e.g. Git Credential Manager — GitDesktop doesn't
  inject the API token into git.)

## Work on pull requests

- **Pull requests** — the **Pull Requests** tab lists a Bitbucket repo's PRs; open one to
  read its **diff**, **comments**, and **build statuses**, and to act on it: **comment**,
  **decline**, **merge** (merge commit, squash, or fast-forward, with an optional
  delete-source-branch; a merge commit or squash takes a commit message you can edit
  first, see *Merge commit message* under *Pull requests*), **edit** the
  title/description (and **retarget** the destination
  branch), **approve/unapprove**, **request changes** (a true toggle — click again to
  revoke; approving also clears it), pick **reviewers** from your workspace members (the
  PR author can't review their own PR, so they never appear; the picker filters as you
  type, and a list that stops at its first 500 people says so), and flip **draft ↔ ready**
  in either direction. Its
  **line-anchored review comments** render too — grouped by file in the conversation
  column and anchored in the Files diff (see *Review comments* under *Pull requests*) —
  with reply-in-thread and edit/delete of your own thread comments (Bitbucket has no
  thread resolve/unresolve). Use
  **Create** to open a new PR (drafts included) — the create dialog also lets you pick
  **reviewers** up front (leave it empty to keep Bitbucket's default reviewers). An open PR
  also gets a **Tasks** checklist in the conversation column: **add**, **edit**, and
  **delete** tasks, **resolve/unresolve** them (a progress bar tracks completion), and jump
  to the list from an "N open tasks" chip in the PR header; a task attached to a comment
  links back to it. On a closed or merged PR the checklist is read-only. One thing Bitbucket
  itself can't do from the API: **reopening a declined PR** (so there's no Reopen button — a
  Bitbucket platform limit).

## Run and stop pipelines

- **Pipelines** — the **Actions** tab lists Bitbucket **Pipelines**; open one to see its
  **steps** with their **logs**. You can **rerun** a finished pipeline (re-triggers its
  branch), **trigger** a new one on a branch or tag (with optional variables), and **stop**
  a running pipeline. The row {{secondaryclick}} menu carries the same actions, named for
  pipelines: **Rerun pipeline** on a finished one, **Cancel pipeline** on a running one,
  **Run pipeline…**, **View on Bitbucket**, and **Copy pipeline URL**. They're in the
  command palette too, with no default shortcut. When the repo's \`bitbucket-pipelines.yml\`
  defines **custom pipelines** (\`pipelines.custom.*\`), the **Run pipeline** dialog adds a
  **Pipeline** picker — run the branch's **Default** pipeline or a named custom one, with
  the same variables.

## Insights and findings

- **Insights** — the **Insights** tab works on Bitbucket repos: the local-git charts
  (commit activity, code frequency, contributors, punch card), a **Pipelines** duration
  and success-rate chart, a **Fork activity** card listing the repo's recently active
  forks, and a **More on Bitbucket** card that links out to the
  **Commits**, **Branches**, **Pipelines**, and **Deployments** pages (these only render on
  the web). GitHub-only cards (community, traffic, dependencies, star history) stay
  hidden.
- **Code Insights** — the **Findings** tab lists the reports published against your
  branch's tip commit, a section each, with their metrics and annotations (see
  *Findings*).

## Publish or manage a repository

- **Publish a local repo** — a repo with no remote can be published to Bitbucket. From
  the sync bar's **Publish repository…** (or the not-ready panel), pick **Bitbucket**,
  choose a **workspace**, give it a name (which becomes the URL slug), and optionally a
  description, website, and private/public — GitDesktop creates the repo, adds it as
  \`origin\`, and pushes the current branch. (Bitbucket has no topics, so there's no topics
  field.)
- **Repository settings** — for a repo you **admin**, the repo ⋮ menu's **Repository
  settings** manages the Bitbucket repo: General, Default reviewers, Branch restrictions,
  Variables, Schedules, and Deployments (Pipelines), Webhooks, and a Danger zone (rename,
  visibility, transfer, delete). See **Repository settings → Bitbucket repositories** for
  the details.

## Issues and Jira

- **Issues** — Bitbucket has retired its native issue tracker (issues live in **Jira**),
  so a Bitbucket repo shows no native issues. Instead, **link a Jira project** to browse
  its issues right here (see *Jira issues* under *Issues*) — the Issues tab's empty state
  offers this directly. Private **local to-dos** still work too.

## If sign-in fails

If a Bitbucket panel says it can't sign in, your token may be expired, revoked, or
missing scopes — update it in **Settings → Accounts**.`,
};
