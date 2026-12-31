import type { GuideSection } from "../content";

export const findingsPage: GuideSection = {
  id: "findings",
  label: "Findings",
  group: "hosting",
  body: `# Findings

The **Findings** tab (in the More ▾ menu by default, with no key until you bind one in
**Settings → Keyboard**) collects what your repository's security scanning has turned up,
so you can read it without opening the browser. It covers **GitHub**, **GitLab**, and
**Bitbucket** repositories, each read the way that host publishes results.

## On a GitHub repository

- **Dependabot alerts** — every open alert, grouped by the vulnerable package. Each one
  shows its **severity**, the **affected version range**, the **first patched version**,
  and a **CVSS** score when GitHub reports one.
- **Code scanning alerts** — the open alerts the repo's code scanning tools have
  raised, grouped by the **rule** that fired.
- **Secret scanning alerts** — the open alerts for credentials found committed to the
  repository, grouped by the kind of secret, each with a **validity** chip —
  **Active**, **Inactive**, or **Unknown** — for the leaked credential.
- **Security advisories** — the advisories published on the repository itself.

Move through the list with **↑ / ↓**; select a row for its detail, then **View on
GitHub** to open it there. A Dependabot alert's detail goes further: whether the
vulnerable package is a **direct** or **transitive** dependency, a **base-metric
table** for each CVSS version the advisory carries (**3.x** and **4.0** can both be
there), the **CWEs** GitHub classified it under, and its **references** as labeled
links. The **GHSA**, **CVE**, and **CWE** ids in an alert's or advisory's detail open
their advisory pages: CWEs on MITRE, CVEs on NVD, and GHSA ids in the GitHub Advisory
Database, or on a repository advisory's own page when it has one. Hover an id to
preview the full URL.

A category that isn't reporting tells you why rather than looking empty — a category
only reads as clean once GitHub has confirmed it's switched on. When **Dependabot
alerts**, **code scanning**, or **secret scanning** is switched off for the repo and you
have repo-admin access, **Open security settings** takes you straight to **Repository
settings → Security**, where you turn that scanning on (see *Repository settings*).
**Code scanning** hedges on purpose: GitHub reports nothing whether it was never set up
or its first analysis is still running, so its card says results haven't arrived yet
instead of guessing, and keeps the settings link for either case. Advisories have no
such switch — they're only published on public repositories, so their card says just
that. When your GitHub access can't read a category, you see what GitHub said about it;
when the check couldn't complete at all, you get a **Retry**.

## On a GitLab repository

GitLab keeps findings in a **pipeline's report artifacts** rather than in a
repository-wide alert list, so the tab reads the newest **completed pipeline** for your
checked-out branch — falling back to the **default branch** when your branch has no
pipelines yet, and saying so — and splits it into **SAST**, **Secret detection**, and
**Code quality**. Scans that run in **triggered child pipelines** are picked up too, so
a parent that only orchestrates still reports what its children found. A line above the
list names the pipeline, branch, and commit the findings came from, with **View
pipeline** to open it on GitLab.

Those analyzers run on **every GitLab tier**, Free included; it's GitLab's own
vulnerability report that's Ultimate-only, so this is often the only place you'll see
findings your pipelines already produce.

Move through the list with **↑ / ↓** and select a row for its detail: its **severity**,
the **file and line**, the **scanner** that raised it, its **identifiers** (CVE, CWE,
rule keys) as links where the report gives one, each previewing the full URL on hover,
and the description. **View file on GitLab** opens that line in the file at the exact
commit the pipeline scanned. Detected secret *values* never leave the report — the raw
extract is dropped before a finding reaches the app.

Each section explains itself rather than looking clean; when one cause covers all
three — no pipeline to read yet, or one problem across every category — a single card
stands in for them:

- **Scanning isn't set up** — no pipeline was found on your branch or the default
  branch, or the pipeline published no report of that kind. **Open scanning setup on
  GitLab** goes to the project's Security configuration page.
- **The report isn't downloadable** — the job lists it but GitLab returns a 404 for the
  file; add the \`gl-*-report.json\` to that job's \`artifacts:paths\` to expose it.
- **The artifacts expired** — findings come back with the next pipeline run.
- **Nothing has finished yet** — the branch has pipelines but none has completed.
- **Your GitLab sign-in can't read** the project's pipelines or job artifacts.
- **The check didn't complete** — you get a **Retry**.

An empty section only reads as clean once a report was actually parsed, and when part
of a pipeline's output couldn't be read, a quiet line above the rows says so — a short
list is never passed off as a whole one.

## On a Bitbucket repository

Bitbucket keeps findings as **Code Insights** reports attached to a **commit**, so the
tab reads the tip of your checked-out branch — falling back to the **default branch**
when your branch's tip has no reports, and saying so. A line above the list names the
**commit** and the **ref** they came from, and links the commit where Bitbucket gives a
URL. Anything that writes Code Insights lands here, so a scanner already running in
your pipeline needs nothing extra.

Each report gets its own section, newest first, headed by its **title**, what it
covers (**Security**, **Coverage**, **Test**, or **Bug**), the **reporter** that
published it, and a **Passed** / **Failed** / **Pending** chip (or **Unspecified**
when the tool posted none). Where the report carries a link, a button beside them
opens it, named for the site it lands on (**Open on sonarcloud.io**, say) rather
than for Bitbucket, since a Code Insights link goes wherever the scanner pointed
it. Hover the button to preview the full URL. Under the header sits the report's
**metrics** (counts, durations, percentages, dates, and pass/fail flags, each
formatted for the type the report declared), and its **description** where the
report carries one.

The report's **annotations** are the rows: worst severity first, then by path, each with
its **severity**, what it reports (**Vulnerability**, **Code smell**, or **Bug**), and
the **file and line** where the report gives one. An annotation with no severity carries
no chip rather than being assigned a rung Bitbucket never claimed. Move through them
with **↑ / ↓**, across report sections as well as within one, and select a row for its
full text, location, reporter, and result. Where the scanner attached a link to the
annotation, the detail opens it the same way, named for the host it lands on (an advisory
page, the rule's own docs) and previewing the full URL on hover. A report's own link
stays with the report, in its section header.

Sections say what they are rather than looking clean. A **coverage** or **test** report
carries no annotations at all, so its section is the header and its metrics, marked as
such. When nothing has been published against the commit, the tab says so (most likely
no scanner or pipe is set up yet) and offers a **Retry**. When neither your branch nor
the default branch could be resolved, it names both; when your Bitbucket sign-in can't
read the repository's reports, it says so; and when some or all of a report's annotations
couldn't be read, a line under that section says so, so a short list is never passed off
as a complete one.

The tab fetches when you open it — use the refresh button for the current state.`,
};
