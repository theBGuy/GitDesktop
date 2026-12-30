- **GitDesktop no longer follows a link out of a repository when it changes a file.**
  That holds for `.gitignore`, files in `.gitdesktop` and `.github`, saved reports,
  hooks in a folder of your project and review suggestions. If a link there leads to
  another place on your computer or into the Git folder, GitDesktop leaves the file
  alone and tells you. A container session also tells you when it can't use the
  repository's agent Dockerfile.
