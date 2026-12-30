- **GitDesktop no longer follows a link out of a repository when it changes a file.**
  When it changed `.gitignore`, a file in `.gitdesktop` or `.github`, a saved report or
  a hook, a link there could send the change to another place on your computer. It now
  leaves such a link alone and tells you. A container session also tells you when it
  can't use the repository's agent Dockerfile.
