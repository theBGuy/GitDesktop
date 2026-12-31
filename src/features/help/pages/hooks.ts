import type { GuideSection } from "../content";

export const hooksPage: GuideSection = {
  id: "hooks",
  label: "Git hooks",
  group: "git",
  body: `# Git hooks

**Git hooks…** (in the repo ⋮ menu) manages the scripts in your repo's \`.git/hooks\` —
the small programs Git runs at points like *before commit* or *before push*. When
\`core.hooksPath\` points Git at another folder, the dialog works there and names it.

## Edit, enable or delete hooks

- See every hook with its state (active / disabled / inactive) — the list is
  arrow-navigable — and **edit** it in a built-in editor.
- **Enable or disable** a hook without deleting it, or delete it outright. To skip the
  pre-commit and commit-msg hooks for one commit and leave them enabled, use the arrow
  beside **Commit** (see *Committing*, under *Changes, diffs & commits*).

## Start from a template

- **Templates** give you a one-click starting script for any of the standard hooks
  (pre-commit, commit-msg, pre-push, …). The pre-push **Block pushing WIP commits**
  template stops a push carrying WIP, \`fixup!\` or \`squash!\` commits, checking only the
  commits not already on the destination remote as this clone last fetched it, and
  refuses a push whose commits it can't list.

## The terminal push guard

- The **terminal push guard** for branches marked **Keep local** is installed from a
  kept-local branch's context menu (**Block terminal pushes too…**) or the command
  palette (*Terminal push guard…*), not from here. It's a pre-push hook that stops
  \`git push\` for a kept-local branch{{ai}}, in a terminal or in an agent's own
  shell{{/ai}}. It covers this clone only, and \`git push --no-verify\` skips it. Once
  installed it's listed here like any other pre-push hook, so editing, disabling or
  deleting it here changes the guard too. While it's active, its row reads **Managed by
  GitDesktop**, and **Save**, **Disable** and **Delete** on it ask first.

## Changed, unreadable and linked hooks

- When a hook changes on disk while it's open, the dialog catches up the next time it
  reads the script (when you select the hook, after you save, enable or disable one, or
  when you switch back to the app): an unedited script shows the new text, and an edited
  one keeps your edit and offers **Reload**. A hook whose script can't be read
  when you select it shows the reason and a **Retry**. **Save**, **Disable** and
  **Enable** stop with a notice when the terminal push guard was added or removed since
  the list loaded. **Enable** and **Disable** on a hook that is a link stop and say so, as
  does **Save** when the active hook is a link. When \`core.hooksPath\` names a folder
  among your project's files, all three and **Delete** also stop if a link takes that
  folder out of the repository, into its Git folder or to a place that can't be found. A
  hooks folder linked to another place in the repository works as usual, and so does a
  linked \`.git/hooks\`. **Delete** removes a hook's active and disabled copies together.
  A copy that is a link is removed as a link, so a file it points to elsewhere stays.

## Hook managers

- If your repo uses a hook manager — **husky**, **pre-commit**, or **lefthook** —
  GitDesktop detects it, opens its config, and can run the right install/update command
  for you.`,
};
