import type { GuideSection } from "../content";

export const actionsPage: GuideSection = {
  id: "actions",
  label: "GitHub Actions",
  group: "hosting",
  body: `# GitHub Actions

The **Actions** tab ({{kbd:tab-actions}}, in the More ▾ menu by default) is a cockpit for
your GitHub Actions workflow runs (needs \`gh\` + a GitHub remote). **GitLab** and
**Bitbucket** pipelines show here too (see below).

- The list shows recent runs with live status, refreshing while any run is active;
  loading older runs pauses the auto-refresh, and **Refresh** updates everything
  you've loaded. **Load more** at the bottom pages older runs in, all the way back
  through the repository's history, and shows GitHub's total run count while older
  pages remain. **Filter** the list from the funnel beside the search box by
  **workflow, event, status, branch, or actor** (each filter shows as a chip you can
  remove; **Clear filters** drops them all, from the chips or the command palette), or
  press **This branch** for the current branch; the search box narrows the loaded rows
  by text. Filtering by branch, event, status, or actor caps what GitHub pages at 1,000
  runs, so the count reads 1,000+ once there are more; a workflow filter alone shows
  the full count. A **Workflows** section at the top of the list shows each workflow
  with its latest run's status when that run is among the most recent (pick one to
  see only its runs), and the **Open on GitHub** button beside Refresh opens the
  repository's Actions caches, deployments, attestations, runners, and usage and
  performance metrics on GitHub.
- Click a run to see its **jobs and steps** with status and durations — a job or step
  that's still running counts its elapsed time up live.
- **Re-run all jobs**, **Re-run failed jobs**, or **Cancel** an in-progress run; a
  failed job's own row adds **Re-run job** once the run has finished, restarting
  that job and any jobs that depend on it. In a narrow pane the buttons on a job's
  row show only their icons. A pull request's checks rollup carries its own re-runs
  as well (on GitHub the failed batch, or every job of a run cancelled without
  failing; the pipeline retry on GitLab; and per-job for failed jobs on both), so a
  red or cancelled build restarts without a trip here.
- {{Secondaryclick}} a run in the list for its actions without leaving the list — the
  run is selected, so the detail pane follows. You get the same **re-run** and **cancel**
  offers, **Run workflow again…** (the Run dialog opens with that run's workflow already
  picked), **View on GitHub**, and **Copy run URL**. Only what applies to that run
  appears; if your sign-in can't push, the write actions stay visible and disabled with
  the reason. The command palette carries these too, with no default shortcut:
  **Run workflow/pipeline…** from anywhere in the tab, and re-run or cancel for whichever
  run you have open.
- A run GitHub is **holding for approval** — its gate on a first-time contributor's
  fork pull request — says so in the run, and **Approve and run** (it confirms first)
  releases it. The same offer appears above the pull request's checks list,
  and in the command palette with no default shortcut. Run approval is a GitHub feature,
  so GitDesktop offers it there only — there's no approval action on GitLab or Bitbucket
  pipelines.
- **Run workflow…** manually dispatches a workflow (one with a \`workflow_dispatch\`
  trigger) on a branch you choose. The workflow's \`workflow_dispatch\` inputs show as
  fields (a picker for a choice, a checkbox for a boolean, a text field for the rest)
  with their defaults filled in and required ones marked; anything the workflow doesn't
  declare goes in by name under **Additional inputs**, which is also where every input
  goes when the file can't be read on the ref you picked. The
  picker marks a workflow that has no \`workflow_dispatch\` trigger on the ref you picked
  as **(no manual trigger)** and won't let you choose it; if the workflow you already had
  selected turns out not to have one there, a line under the picker says so.
- Expand any job for its **logs** — or a failed run's **failed-step logs** — inline, and
  **copy** them with the button in the log's top-right corner.

## GitLab and Bitbucket pipelines

Point the app at a **GitLab** repo and the same tab lists its **pipelines** (newest first,
filterable by **event, status, branch, or actor** from the funnel, optionally scoped to
the current branch; there is no workflow filter, since GitLab has one pipeline
configuration per project), with the header CI badge tracking the
latest one. Open a pipeline to see its **jobs** (status + durations, counting up live while
a job runs); expand a job for its **log** (copyable from its corner). The pipeline actions
work here too: **Cancel** a running pipeline, **Retry** a failed or canceled one (GitLab
restarts its failed and canceled jobs), **Retry job** on a failed job's row to retry just
that job, and **Run pipeline…** starts a fresh pipeline on a branch or tag, with optional
**CI/CD variables**. The row {{secondaryclick}} menu carries the same offers, named for
pipelines. A **manual job** (one that waits for a manual trigger) shows a **Run job**
button that plays it. The **Open on GitLab** button links to the project's pipelines and
caches, environments, CI/CD settings, and CI/CD analytics.

A **Bitbucket** repo lists its **pipelines** in the same tab too, filterable by **event,
status, branch, or actor** from the funnel (again with no workflow filter), and its
**Open on Bitbucket** button links to the repository's pipelines and caches, and to its
deployments.
{{ai}}
## Debug with AI

On a failed job, **Debug with AI** reads that job's logs and streams a diagnosis: the
likely **root cause**, a concrete **fix**, and — at the end — a ready-to-paste **agent
prompt** you can hand to a coding agent to implement the fix. Copy just that prompt with
**Copy fix prompt**.

{{/ai}}## The CI badge and notifications

A small **CI badge** in the header tracks the latest run of the current branch
while that branch is on a remote; click it to jump to that run. You can also get an OS
**notification** when a run finishes: successes and failures, only the failures,
or only the successes
(**Settings → Notifications**).`,
};
