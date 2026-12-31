import type { GuideSection } from "../content";

export const discussionsPage: GuideSection = {
  id: "discussions",
  label: "Discussions",
  group: "hosting",
  body: `# Discussions

The **Discussions** tab ({{kbd:tab-discussions}}, in the More ▾ menu by default) browses
and takes part in GitHub Discussions for the repo. (Discussions must be enabled on the
repo.)

## Read and reply

- Read **threaded conversations** — top-level comments with nested replies — and post,
  edit, delete, or hide comments with the Markdown editor. The comment box folds to a
  one-line strip and completes **@** mentions and **#** references the same way it does
  on the Pull Requests tab.
- In a Q&A discussion, **mark a reply as the answer**.
- Add **reactions**. If they can't be loaded, a line beside the discussion's own reaction
  button says so and offers **Retry**.
- **Upvote** it or its comments. The upvote chip stays keyboard-reachable while a vote is
  being recorded, or while the discussion you picked is still loading, and says what it's
  waiting on.

## Close, reopen, lock or delete

- Manage a discussion's lifecycle: **close** (as resolved / outdated / duplicate),
  **reopen**, **lock**, and **delete**. Closing or reopening posts your drafted comment
  alongside, and the menu item says so while a draft is waiting. Closing asks first:
  everyone watching is notified, and reopening puts the discussion back but can't
  unsend that. The command palette's **Focus the comment box** works here too.

## Jump through a long thread

- On a long thread, the arrow buttons by the scrollbar jump to its top or bottom, as do
  the command palette's **Jump to the top of the thread** and **Jump to the bottom of
  the thread**.

## Create a discussion

- **Create a discussion**, or **create an issue from a discussion** when a thread turns
  into actionable work (the new issue links back to it). For a long write-up,
  **Expand editor** or {{kbd:toggle-editor-expand}} grows the New discussion dialog to
  nearly the window's full height, with the body taking its spare height. Closing that
  dialog asks before discarding a title or body you've typed, whether you press
  {{key:escape}}, click outside, or use the close button or **Cancel**.

## Sign-in and loading problems

- If GitDesktop can see that your GitHub sign-in can't write discussions, the
  discussion list, the New discussion dialog, and the thread all say so up front and
  offer an in-app reconnect (or a copyable refresh command) before a write fails.
- A discussion you're reading stays on screen if a background refresh fails, with a line
  at the top saying it couldn't refresh and a **Retry**. One that fails to load says why
  and offers **Retry**, and while you're offline, one that hasn't loaded yet says it will
  load once you're back online.`,
};
