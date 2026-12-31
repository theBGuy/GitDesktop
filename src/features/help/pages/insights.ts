import type { GuideSection } from "../content";

export const insightsPage: GuideSection = {
  id: "insights",
  label: "Insights",
  group: "hosting",
  body: `# Insights

The **Insights** tab ({{kbd:tab-insights}}, in the More ▾ menu by default) is a dashboard
of repository analytics, mixing local Git history with hosted data (GitHub, GitLab, or
Bitbucket). The repository statistics, commit activity, code frequency, top contributors,
and punch card are computed from your clone: they work offline and on private
repositories, need no sign-in or token, and never meet a rate limit. **All time** reads
the whole history. The other cards read from the forge.

## Cards from your clone

- **Repository statistics** — commits, contributors, branch and tag counts, and sizes,
  plus a **Code makeup** breakdown: a language bar over a table of the top languages'
  share, lines and files, with the rest under **Other**. On a branch other than the
  default, a section below compares the two: commits ahead, contributors, files and
  lines changed, and the dates of the branch's first and latest commits.
- **Commit activity** — commits per week, and a **code-frequency** chart of additions and
  deletions over time.
- **Top contributors** and a **punch card** heatmap of commits by day and hour.

## Cards from the forge

- **CI usage** — recent run duration and success rate (GitHub workflow runs, GitLab
  pipelines, or Bitbucket Pipelines).
- On GitHub: **community health** (stars, forks, watchers, a health percentage),
  **traffic** (14-day views, clones, and top referrers — needs push access), and
  **dependencies**.
- **Star history** (GitHub) — a cumulative curve of the repository's stars by the week
  each current stargazer starred, following the board's **52 weeks** / **All time**
  toggle. Hover or arrow through the chart for a week's new stars and running total, or
  open **Show data table**. All time loads the full history page by page, with a counter
  in the card header while it loads; if a page fails, the card keeps the weeks it loaded,
  says from when, and offers **Retry**. While you're offline, it says the older weeks will
  load once you're back online. If GitHub doesn't report the star total and the history
  runs past what the 52-week view loads, the card plots new stars per week instead; the
  running total returns once **All time** has loaded every page. The tooltip and table
  label each week by the date it starts ("Week of Nov 1, 2026"), never a time of day.
- **Fork activity** — the repo's recently active direct forks on GitHub, GitLab, and
  Bitbucket: up to ten, most recent first. Each row links to the fork on its forge and
  shows how recently it has been active and its stars where it has any (Bitbucket has no
  stars); the card header counts every fork, and a footer link opens the full list on
  the forge. On GitHub, a row's **Compare** fetches that fork's ahead/behind counts on
  demand, so you can see which forks carry commits this repo doesn't.

## Links to the web

- Quick links jump to the pages best viewed on the web — GitHub's Pulse, Network,
  Dependents, and Actions (the Network graph is where forks of forks live), plus
  **Stars over time** on star-history.com for github.com repositories; GitLab's
  Activity, CI/CD analytics, and value stream analytics; or Bitbucket's Commits,
  Branches, Pipelines, and Deployments.

## Read a chart

The plotted charts (commit activity, code frequency, CI run duration, traffic, and star
history) each carry a one-line caption describing the data, with **Show data table**
beneath it for the same numbers as rows. Once a chart has focus, {{key:left}} /
{{key:right}} step through its points. The punch card is a grid instead: {{key:left}},
{{key:right}}, {{key:up}} and {{key:down}} move cell by cell, and its caption reads out
the focused cell.

## If a card can't load

The repository statistics stay up if a background refresh fails, with a line saying they
couldn't refresh and a **Retry**. If they fail to load, the panel says why and offers
**Retry**. On the board, a chart whose local read fails says so, and one line at the top
offers a single **Retry** for every failed chart. When a failed chart has nothing loaded,
that line gives the first failure's reason in board order, if known. A local chart that
fails to refresh keeps its last loaded data. While you're offline, a hosted card with
nothing loaded says it will load once you're back online.`,
};
