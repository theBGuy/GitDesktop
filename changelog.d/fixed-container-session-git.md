- **Git hooks and settings an agent adds in a container session stay off while
  GitDesktop works in its folder.** It ignores them when it reads or saves the
  work there. Once an agent has worked there, your own hooks don't run in that
  folder either. A hook file you keep on the branch is part of your repository
  again, so review it before you check the branch out.
