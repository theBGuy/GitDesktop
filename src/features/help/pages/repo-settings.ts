import type { GuideSection } from "../content";

export const repoSettingsPage: GuideSection = {
  id: "repo-settings",
  label: "Repository settings",
  group: "hosting",
  body: `# Repository settings

**Repository settings** (the repo ⋮ menu) manages your GitHub repository — a GitLab
project (see **GitLab projects** below) or a Bitbucket repository (see **Bitbucket
repositories** below) too — without leaving the app. It's organized as a sidebar of
grouped sections; changes apply on the host immediately unless noted. On GitHub it looks
like this:

- **General** — description, topics, homepage, default branch, features (issues,
  projects, wiki, discussions), pull-request merge options (allowed merge methods,
  default squash/merge commit messages, auto-merge, delete-branch-on-merge), template
  repository, and (on org-owned private repos) allow-forking.
- **Access** — collaborators and their roles; invite someone at any level on an
  organization repo (Read / Triage / Write / Maintain / Admin) and change a role
  inline, invite someone with Write access on a personal repo (the one level GitHub
  grants there), remove access, and manage pending invitations.
- **Rules** — GitHub's **rulesets**: list them, flip enforcement
  (Active / Evaluate / Disabled), and create or edit a **branch** ruleset (require a PR
  with approvals / code-owner review, required status checks, block force pushes,
  restrict deletions, linear history, signed commits). Tag and push rulesets appear in
  the list with the same enforcement control, and are edited on GitHub. Rulesets
  inherited from an **organization** are read-only here, with their enforcement
  shown as a badge.
- **Security** — secret scanning (with AI detection and non-provider-pattern
  sub-toggles), push protection, code scanning, Dependabot alerts and security updates,
  and private vulnerability reporting, behind a save/discard bar. Dependabot **version
  updates** scaffolds a \`.github/dependabot.yml\` for you to commit.
- **Pages** — enable GitHub Pages from a branch + folder or via Actions, set a custom
  domain, enforce HTTPS, and see the live URL and build status.
- **Sponsor** — edit \`.github/FUNDING.yml\` (GitHub Sponsors, Patreon, Open Collective,
  Ko-fi, and more); saving writes the file to your working tree to commit.
- **Secrets** — Actions, Dependabot, and Codespaces **secrets** plus Actions
  **variables**, at repository or environment scope. Values are encrypted on your
  machine and, as on GitHub, can't be read back — only replaced or removed.
- **Webhooks** — add, edit, and remove webhooks; pick events, send a ping or test
  delivery, and inspect recent **deliveries** with their request/response payloads.
- **Danger zone** — **rename**, **archive / unarchive**, **change visibility**,
  **transfer ownership**, and **delete** the repository. The three irreversible actions
  are each behind a type-the-\`owner/repo\`-name confirmation, and your local clone is
  never touched. When the repo has an **upstream remote**, **Remove upstream remote**
  detaches this clone from the parent locally (the Fork/Upstream switcher and "Update
  from upstream" disappear — reversible by re-adding the remote); it also lives in the
  **repository menu** and the **command palette**, so it works on clones where
  repository settings need admin access. On a **fork**, **Leave
  fork network** detaches the repository from its fork network: on **GitLab** it happens
  right here (Owner-only — open merge requests to the parent are closed, and stay closed),
  while on **GitHub** and **Bitbucket** it links out to the provider's page (neither has an
  API for it; the action can't be undone). **Re-check fork status** then refreshes the badge
  in place.

> Some options GitHub exposes to no app appear as **"Manage on GitHub"** links rather
> than dead toggles.

## GitLab projects

The same dialog manages a **GitLab** project (it needs the **Maintainer** role; the
menu item appears only when you have it, greyed out while your access is being checked):

- **General** — description and topics (AI-generate works here too), default branch,
  per-feature **access levels** (Issues, Merge requests, Wiki, Snippets, Forking — each
  everyone / members-only / disabled), the **merge method** (merge commit, semi-linear,
  fast-forward), the **squash policy**, and the merge checks (pipelines must succeed,
  all threads resolved, delete source branch by default).
- **Members** — add someone by username at a role (Guest … Owner), change a role
  inline, or remove them. A personal project's owner is badged **Owner**, and its
  Remove button explains the owner can't be removed; Add and the role pickers say
  why they're unavailable while held (offline, or a change still saving). Loaded
  members stay listed when a refresh fails (with a **Retry**) or you're offline.
  Members **inherited from a group** show read-only — they're managed on the group.
- **Protected branches** — protect a branch or wildcard with per-rule **allowed to
  push** / **allowed to merge** access levels and an **allow force push** toggle;
  unprotect with a confirm. Rules **inherited from a group** show read-only. Access
  levels are set when you protect a branch — to change them, unprotect and re-protect.
- **Variables** — the project's **CI/CD variables**: add, edit, and delete, with
  **protected** (protected refs only) and **masked** (hidden in job logs) flags.
- **Webhooks** — create, edit, and delete hooks with per-event triggers and a secret
  token; **send a test event**; and debug with the **delivery log** — each delivery's
  request/response payloads, with one-click **re-send**. A hook GitLab auto-disabled
  after failures shows a **disabled** badge.
- **Danger zone** — **rename** (name + path) and **transfer** to a new namespace
  (GitDesktop updates your local \`origin\` remote automatically for both),
  **archive / unarchive**, **change visibility**, and **delete**. The Owner-only
  actions disable with an explanation when you're a Maintainer.

## Bitbucket repositories

The same dialog manages a **Bitbucket** repository (it needs **admin** on the repo; the
menu item appears only when you have it, greyed out while your access is being checked):

- **General** — description, **website**, primary **language**, **fork policy** (allow
  all forks / private forks only / no forks), and the **default branch**, saved behind a
  Save button.
- **Default reviewers** — the accounts auto-added to every new pull request: add one from
  the workspace members not already listed, or remove one.
- **Branch restrictions** — rules that limit matching branches (by a **glob** like
  \`release/*\`): **prevent pushes**, **prevent force pushes**, **prevent branch
  deletion**, **restrict merges**, and **require approvals / passing builds / resolved
  tasks** to merge (the count-based ones take a number). Edit a rule's pattern or count,
  or delete it.
- **Variables** — the repo's **pipeline variables**: add, edit, and delete, with a
  **secured** flag (a secured value is write-only and never shown again). If Pipelines
  are off, an **Enable pipelines** action turns them on first.
- **Schedules** — **pipeline schedules** that run a branch's pipeline on a recurring
  **cron** (Bitbucket uses Quartz cron, e.g. \`0 0 12 * * ?\`): add one, toggle it
  enabled/disabled in place, or delete it.
- **Deployments** — a read-only list of the repo's **deployment environments** (with tier,
  and hints for ones not yet used or restricted to admins). Environments are created and
  managed on Bitbucket, so there's a **Manage on Bitbucket…** link out rather than editing
  here. (Like Variables and Schedules, deployments need Pipelines enabled first.)
- **Webhooks** — create, edit, and delete webhooks with a payload URL, an active toggle,
  and an event checklist. Bitbucket has no delivery-log API, so there's no deliveries
  view.
- **Danger zone** — **rename** (this changes the repository's URL slug; GitDesktop
  updates your local \`origin\` remote automatically), **change visibility**
  (public / private), **transfer** (a link out to Bitbucket, which handles transfers on
  the web), and **delete**. Bitbucket has no archive, so that action isn't shown. Your
  local clone is never touched.`,
};
