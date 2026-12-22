- **AI agents on Windows run on the Node you installed.** That holds for an agent
  set up through npm in every repository, even one with a `node.exe` of its own.
  Outside a container, opencode doesn't start while the repository's top folder
  holds a program file named like a tool it uses, and the message names that
  file.
