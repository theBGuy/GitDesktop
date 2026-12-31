- Saving shared rules in **Branch rules** leaves your team's
  `.gitdesktop/branch-rules.json` as it is when the file isn't valid JSON, such as one
  with merge conflict markers, or when its rules changed after you opened the dialog.
  GitDesktop tells you what to do. If someone copied a protection in that file by hand,
  id included, editing one of the two no longer changes the other.
