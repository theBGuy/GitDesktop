import type { GuideSection } from "../content";

export const releasesPage: GuideSection = {
  id: "releases",
  label: "Releases & tags",
  group: "hosting",
  body: `# Releases & tags

The **Tags** tab ({{kbd:tab-tags}}, in the More ▾ menu by default) manages your
repository's tags and releases — GitHub and **GitLab** releases both (the GitLab section
below covers the provider differences).

- See every tag and **create a tag** (also available from a commit in History).
- **Create a release** from a tag: set the title and notes, mark it a **pre-release** or
  **draft**, and publish. Releases show badges (**Latest**, **Pre-release**, **Draft**).
  A new tag name is checked as you type, and a **target** picker appears once you
  leave the field; a **previous tag** that doesn't exist is flagged as ignored
  (generated notes use their default range). Closing the dialog asks before discarding
  a title or notes you've typed or generated, whether you press {{key:escape}}, click
  outside, or use the close button or **Cancel**. {{kbd:focus-filter}} finds text in the
  notes, in **Write** or **Preview**. While the find bar is open, {{key:escape}} closes
  the bar first.
- **Edit a release** — revise its title and notes any time, in an editor that fills the
  dialog. When a **GitHub** release carries a \`latest.json\` updater manifest, the dialog
  offers to update the manifest's notes in the same save, so the "what's new" that
  installed apps show on update matches the release page. Emptying the notes clears
  them on the release; the manifest's notes stay as they were. {{kbd:focus-filter}}
  finds text in the notes here too, in **Write** or **Preview**.
{{ai}}- **Generate release notes with AI** — draft the notes from the commits and
  changelog between this tag and the previous one, then edit before publishing.{{/ai}}

## GitLab releases

Point the app at a **GitLab** repo and the **Tags** tab lists its **releases** alongside your
local tags (release rows carry the **Latest** badge). Open one to read the release **notes**,
who published it and when, and its **asset links** — click to open them in your browser. The
release actions work here too: **publish a release** (from an existing tag or a new one
created from a target branch/commit), **edit** its title and notes, **delete** it (optionally
deleting the tag), **upload** a file as an asset link, and **delete asset links**. GitLab has
no draft or pre-release concept and picks the latest release itself, so those GitHub toggles
don't appear.`,
};
