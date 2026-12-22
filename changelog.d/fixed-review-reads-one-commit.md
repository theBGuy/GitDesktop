- An AI review pins the commit it reads whenever GitDesktop can name it: its
  diff, the repository files it reads and the saved review come from that
  commit, and a review stops with a message when its pull request keeps moving
  while it loads or its diff can't be tied to that commit. An agentic review's
  pull request tools still read the pull request as it is on the forge, a CLI
  agent review run in a checkout already at that commit also reads its
  uncommitted edits, a review you start from the panel that doesn't read your
  repository can read the diff unchecked when its pull request's full head
  commit can't be read, and so can an automated review that doesn't read your
  repository, when its event names no head commit and a read of the pull
  request fails or gives no full head commit. Your project's
  `.gitdesktop/instructions.md` is still read from your checkout.
