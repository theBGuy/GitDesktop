import type { GuideSection } from "../content";

export const codeTodosPage: GuideSection = {
  id: "code-todos",
  label: "Code TODOs",
  group: "git",
  body: `# Code TODOs

The **Code TODOs** tab (in the More ▾ menu by default, with no key until you bind one in
Settings) scans your working tree for the TODO-style markers left in your code comments
and gathers them in one place.

## What it scans

It searches for whole-word, case-sensitive **\`TODO\`**, **\`FIXME\`**, **\`HACK\`**,
**\`BUG\`**, and **\`XXX\`** markers in your files' comments — across both **tracked** files
and **new files that aren't ignored** (it respects your \`.gitignore\`), skipping binaries.
Very large working trees are capped at 2,000 matches.

## Finding a TODO

Results are **grouped by file** in collapsible sections. **Filter** them by typing text or
a path fragment, or narrow to one or more **markers** (show only \`FIXME\`s, say). The list
is fully keyboard-navigable. A failed rescan keeps the last results under a line saying
so, with a **Retry**.

## The detail pane

Select a TODO to see a **syntax-highlighted excerpt** of the code around that line, along
with **blame attribution** — who wrote that line, and how long ago. A line longer than
4,000 characters is cut there, as in **Blame**.

The excerpt and its attribution stay on screen if a background refresh fails, with a line
saying it couldn't refresh and a **Retry**. A file Git doesn't track yet (or any file
before the repository's first commit) shows its excerpt read straight from disk, marked
*Not tracked yet*. If Git can't read a tracked file's
history, the excerpt still shows, with the reason and a **Retry**. Only when nothing can be
read does the pane say why and offer **Retry**.

From there you can:

- **Open in editor** — jump to the file in your configured editor.
- **Promote to issue** — create a private **local issue** pre-filled with the comment text
  and a \`path:line\` reference back to it; from there it's publishable to GitHub or Jira
  like any other local issue (see *Issues → Local issues*).
- **Copy \`path:line\`** — copy the file and line reference to your clipboard.

Code TODOs are ephemeral and anchored to a file and line — you resolve one by editing the
code, not by closing a record. (They're distinct from **local issues**, which are
hand-authored to-dos you track in the app; see the *Issues* section.)`,
};
