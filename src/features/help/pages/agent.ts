import type { GuideSection } from "../content";

export const agentPage: GuideSection = {
  id: "agent",
  label: "Agent sessions",
  group: "ai",
  ai: true,
  body: `# Agent sessions

In the **Agent** tab a coding agent on your computer can research a question, plan a
change or edit your files, in one conversation you can follow, answer and steer. Each
conversation is a **session**. GitDesktop works with **Claude Code**, **Codex**,
**GitHub Copilot**, **opencode** and, on Windows, **Google Antigravity**. Each one needs
its own CLI, installed and signed in. The tab is there while AI features are on.

**If you know Delegate, Plan and Research:** they are now the three levels of one
session, **Research**, **Plan** and **Edit** (Edit is what Delegate did). You can change
the level in the middle of a conversation, so a plan is carried out where it was
written. Best-of-N is now **Send the same task to several agents**. Your older sessions,
plans and research are in the list (see *Sessions from older versions*).

## Start a session

1. Press **New** above the list, or run *New agent session* from the command palette
   ({{kbd:command-palette}}).
2. Say what the agent should do.
3. Pick a level: **Research**, **Plan** or **Edit**. The buttons beside it choose the
   agent, its model and how hard it thinks. The row below the box chooses where it works
   and what it may do without asking, and the line under that row says what your choices
   mean.
4. Press **Start** or {{key:enter}}.

While you write:

- **@** finds a file of the repository.
- **#** finds an issue or a pull request (on GitLab, **!** finds a merge request) and
  sends its description and comments along, up to 8,000 characters.
- **/** opens the commands: \`/review\`, \`/test\`, \`/fix\`, \`/explain\`,
  \`/refactor\`, the agent's own commands, your custom ones and its **Agent Skills**.
  Skills are read from the project and from your home folder, the shared
  \`.agents/skills\` folder included (with Antigravity, only from the project's).
  \`/goal\` keeps the agent going until something is true (see *Goals*).
- **Files and pictures** come in by pasting, by dropping them on the window or with the
  **Attach files** button, up to 50 MB each. opencode takes text files up to 256 KB and
  PNG, JPEG, GIF or WebP pictures up to 3.75 MB. When a message is cut off before the
  agent starts to answer, its files go along with your next one, and the conversation
  says so.

The agent opens on your **Default agent** from **Settings → AI**. The model box lists
what the agent's CLI reports. You can type another id, though Copilot and Antigravity
refuse one their CLI doesn't offer, or leave the box empty for the agent's own default.
Levels of effort a model lacks are listed with the reason. Antigravity takes its effort
from the model you pick.

## Other ways to start

- **Start from an issue** puts its description and comments beside your text. **Plan**
  and **Solve with agent** on an issue's own page do the same and set the level. Nothing
  runs until you press **Start**.
- **Start from a pull request** fetches its newest commit and starts a new worktree from
  it. If it isn't from a branch of the repository and has files that can start
  programs, such as an agent's hooks, GitDesktop names them and asks before a session on
  this computer starts. Issues and pull requests on Bitbucket can't be picked here: check
  the pull request out on its own page, then start from its branch.
- **Send the same task to several agents** gives one task to two to five agents, each in
  its own worktree. Pick an agent, a model and an effort for each. Once past sessions
  have recorded a cost, a line estimates the total from each agent's own average and
  names the agents it can't count. The sessions stand in the list one by one; look
  through their changes and keep the best (see *Finish*).

## On a schedule

Set **When** to **Once**, **Every day**, **Every weekday** or **Every week**, pick the
time, and **Start** becomes **Schedule**. Each time, a new session begins with the same
words and choices. Your schedules are listed under the box, where you can **Run now**,
**Pause** or **Delete** each one. The line under the list of sessions leads there.

- They run only while GitDesktop is open, in the tray too. A time that passed more than
  an hour ago is skipped.
- They start nothing while GitDesktop runs on its defaults after your settings were lost,
  until you've checked them (see *Settings & updates*). **Run now** still works.
- A schedule takes words only, works with one agent, starts from a branch rather than a
  pull request, and never edits your current checkout. A goal can't be scheduled.
- Nobody may be there to answer. When the agent asks, its session waits under **Needs
  you**, and that schedule starts nothing new until you answer. A question about a flagged
  message runs out after a few minutes, and that run then counts as failed. **Never asks**
  has to be picked again for each schedule.
- At most three scheduled sessions work at the same time. A schedule stops starting new
  ones while five of its sessions wait for you to read them or to keep or discard their
  worktree. **Run now** starts one all the same, unless the schedule's last session still
  works or waits for your answer.
- After three failed runs in a row a schedule pauses.

## Research, Plan and Edit

- **Research** reads your files and the web and changes nothing. **Brainstorm** looks
  for several directions with their tradeoffs; **Deep research** follows one in depth
  and names its sources. The result is a report you can **Copy** or, with **Save
  report**, write to \`.gitdesktop/research/\` in the repository. Committing it is up to
  you. Antigravity searches the web here but can't open pages.
- **Plan** reads your files and changes nothing. It can ask you questions. Ask for a
  plan and you get one with the approach, the files and how to test it; ask something
  else and you get an answer. File paths the plan names that aren't in the repository
  are listed at its top, apart from new files it proposes. **Create issue** turns the
  plan into a local issue, or a GitHub or GitLab one.
- **Edit** can change files.

When a plan is ready, type what should be different, or press **Start editing**. The
agent keeps the conversation and works on a new branch, or goes on in the worktree or
checkout the session already has. If it has neither, the arrow beside the button also
offers **In my current checkout** and, when a container is ready for that agent, **In a
container, as a new session**, which opens the box for a new session with the plan in it.
**Use another agent** hands the plan to a different one.

The level is in a menu under the message box of a session, so you can go from research
to a plan to edits, or back, at any time. When a change has to wait, the page says **from
the next turn** beside it.

Research and Plan are held to reading by the agent's own rules. In a container, Codex is
held by a folder it can't write to. Codex and Antigravity can also read files outside the
repository at these levels, and settings, rules, hooks or plugins of the agent, yours or
the repository's, can let some actions run without asking. The page says so for the agent
you picked. Look at what a repository brings along before you start an agent in one you
don't trust.

## Where it works

At Edit you choose the place:

- **New worktree** is a copy of the repository in a folder of its own, on its own branch,
  hidden (\`gd/session/…\`) until you name it. It starts from the branch, pull request or
  session named beside it. Your files stay as they are, and the agent's changes are
  committed there after each turn. When a branch picker is shown beside it, typing while
  the picker is closed opens it and searches.
- **Current checkout** edits the files you have open. There is no extra branch, and
  nothing is committed to yours: the changes are on the **Changes** tab, for you to look
  through and commit. To show what each turn changed, GitDesktop keeps hidden snapshots
  of your files in the repository until you discard the session. They leave out what Git
  ignores, but a file you start to ignore during the session stays in them. One session
  at a time can edit in a checkout.

**Where it runs** is **This computer** or **Container**. On this computer, Codex works
inside its own sandbox, except at **Never asks**; the other agents' commands can reach
outside the session's folder once they are allowed to run.

**In a container.** With Docker or Podman, a session on any agent but Antigravity can
edit inside a container that confines it and its commands. It needs a new worktree, not
your current checkout. **Settings → AI** builds the image and sets the default. A new
session at Research or Plan only reads, so it runs on this computer whatever the default
is. The page says what is missing when a container can't start, with a way to
**Set up in Settings…** where that helps. An agent there runs one turn at a time:

- It can't ask, so at Edit the one permission on offer is **Never asks**, and you have
  to pick it yourself.
- It can't read a message while it works, so what you send waits for the next turn.
- It can read the files you attached in its conversation, but it can't change them, and
  it sees nothing else of the folders they came from.
- After going back or forking it starts from a summary of the conversation, without the
  files of messages it has answered. Attach one again if it's needed.
- Settings, skills and commands it leaves for itself outside the session's folder are
  gone at the next turn. The conversation stays, and so do the tools \`npx\` downloaded.
- When you switch it to Research or Plan it can only read, but Codex's commands can use
  the network there.

GitDesktop keeps your repository's Git hooks from running on what an agent in a
container wrote, because the agent can edit hook files:

- They don't run in a container session's folder.
- In a repository where such a session has worked, they also don't run when GitDesktop
  merges a pull request, local or remote, or updates a branch in a checkout of its own
  that you don't see. In every other repository they run there as usual.
- In the separate checkout an AI review reads they never run, in any repository.

Changes inside a repository nested in a container session's folder aren't saved by a turn
or listed in **Changes**; commit them in that repository. If the agent put a repository
of its own in the place of the session's, GitDesktop sets it aside, says where, and
deletes it along with the session.

The agent image installs opencode 2, so an image built earlier asks for a rebuild (about
1 GB more to download) before opencode runs in a container. When this computer runs
opencode 2, a container session copies its opencode sign-ins in at the start, and the
conversation says so when that couldn't be done or there was nothing to copy.

A repo can also layer **extra tools** into the agent container: commit a
\`.gitdesktop/agent.Dockerfile\` (a plain UTF-8 text file of up to 1 MB that starts
\`FROM gitdesktop-agent:latest\`), and, after you review and confirm it in
**Settings → AI**, GitDesktop builds it into a per-repo image this repo's container
sessions then run in. When that file can't be read or starts differently, a session runs
in the base image, and a note in the conversation says why.

A CLI that is too old for a live session, or doesn't start one, can also run one turn at
a time on this computer, with much the same limits. Codex stays in its sandbox there:
the one permission on offer is **Accept edits**, but it can't ask. It changes files that
can start programs, such as hooks in \`.husky\`, without asking, and its commands are told
to stay offline. On Windows, some programs, such as Node, can still connect. The page says
so, and updating the CLI gives you the rest.

## What it may do without asking

**Permission** applies at Edit and can be changed in the middle of a session:

- **Manual** asks before each edit and command. Claude and Codex let simple commands that
  only read run without it.
- **Accept edits**, the default, changes files in its folder freely and asks before
  commands and anything beyond. Claude also runs common file commands there, such as
  \`mkdir\`, \`mv\` and \`rm\`. Codex runs commands inside its sandbox and asks when one
  has to leave it. Edits to files that can start programs, such as Git hooks and the
  agents' own settings, still ask, but commands can change some of them without asking.
  Codex asks only for those that were there when it started, and in your current checkout
  only for those in \`.git\`, \`.codex\` and \`.agents\`. The end of the turn names the
  ones that changed, except those you allowed, or says that GitDesktop couldn't check
  them.
- **Auto** lets the agent judge in your place. Claude offers it with the models that have
  it. It edits files in its folder freely, checks riskier steps itself and can still ask.
  Codex does what it does at **Accept edits**, and where it would ask you, its own
  reviewer answers instead. A request too long for the reviewer still comes to you. The
  conversation shows what the reviewer allowed or refused, and why. Your own settings for
  the agent count too. With Claude, GitDesktop adds no question of its own about files
  that can start programs, such as Git hooks and the agents' own settings. With Codex, its
  reviewer answers about those it would ask you about at **Accept edits**. The end of the
  turn names the ones that changed, except those you allowed, or says that GitDesktop
  couldn't check them. With Codex, a change into or out of Auto counts from the next turn.
  With Claude, a change to Auto can too, and the page says so.
- **Never asks** lets it reach everything on this computer. In a container it is held to
  the container.

What an agent can't hold to is said in the same menu, under the level or, when it holds
for several, under **About** and the agent's name, and GitDesktop never moves a session to
a looser level by itself. The settings, rules and hooks from *Research, Plan and Edit*
count here too.

If you lower the permission, go into or out of **Auto**, or leave Edit, commands Codex
left running in the background stop when your next turn starts.

## Answer the agent

When the agent needs an answer, a card opens above the message box, and the session
moves to **Needs you** in the list, unless you snoozed it for a set time. The Agent tab
counts those sessions, and a notification tells you when you're looking at something
else. Click it to open the session.

- **A request** shows the whole command, or the lines an edit adds and removes. The card
  says so when the agent sent no lines, or when a part of the change can't be shown.
  **Allow once**, **Allow for this session** or **Decline** it with the buttons, or with
  the numbers on them once the card has the focus ({{key:shift+tab}} from the message
  box). Some requests offer fewer answers. A long one opens in full with **Review all …
  lines** before you can allow it. The same answers are in the command palette. When
  several cards are open, they answer the one that has the focus.
- **Say why.** Type into the message box to decline with a reason. Copilot and
  Antigravity end their turn when you say no, so send the reason as your next message.
- **A question** takes one of its answers, and most take your own words too. Copilot asks
  in its reply instead of on a card.

## While it works

The conversation shows each file the agent reads, each command with its output, each
edit and what the agent says about them. Steps of the same kind fold into one line.
**View diff** on an edit opens the change in the panel beside the conversation.

- **Send a message** and it reaches the agent in the middle of its turn (**Steer**).
  {{key:mod+enter}} queues it for the next turn. Copilot can't be interrupted this way,
  nor can an agent that runs one turn at a time, so your message waits in the queue.
- **The queue** stands above the box. Reorder it with {{key:alt+up}} and
  {{key:alt+down}}, or use **Send now**, **Edit** and **Remove** on a message. Press
  the icons with numbers on a message to see the files, comments and references that go
  with it. After a stop or a failure the queue waits until you press **Resume queue**.
- **Stop** ends the turn and keeps the edits it made. On Claude and opencode, **Stop
  this command** ends one command and lets the turn go on.
- **The small meter** by the button shows how much of the agent's memory for this
  conversation is used, where the agent reports it.
- {{key:up}} in an empty box brings back your earlier messages.
- **Text that wasn't sent** waits above the box, for example when sending it failed or
  the agent finished before reading it. **Edit** puts it back into the box, and so does
  {{key:up}} with the newest one. GitDesktop keeps what you never sent for 60 days, with
  its files and comments.

## Goals

Type \`/goal\` and what has to be true, for example \`/goal all tests pass\`. The agent
then goes on turn after turn until that is met. You can begin a session with a goal or
set one later (*Set a goal for the session* in the command palette).

- A goal ends after 10 turns or 2 hours, or once its turns cost $10 or more where the
  agent reports a cost. GitDesktop looks at these limits between turns, so the last turn
  can run past them.
- A goal also ends when two turns in a row change no file, when a turn fails or can't be
  committed, when you decline a request, and when the agent needs you. The line above
  the box says why it ended.
- **Stop goal** ends it (*Stop the goal* in the palette) and lets the running turn
  finish. **Go on** takes it up again. If the goal ended because the agent needs you,
  your reply does that too. Either way it starts with fresh limits.
- A goal needs Edit and one agent, takes only words, and can't be set in a side chat.

## The side panel

The panel beside the conversation has four tabs. In a narrow window they stand in a
strip, one at a time.

**Changes** shows what the agent did: **This turn**, the **Whole session**, or what is
**Uncommitted**. It follows the agent while it works. {{Secondaryclick}} a file to open
it, see its history or blame, or copy its path. To comment, press the **+** beside a
line, or use **Comment on a line** in the bar above the diff. Your comments wait beside
the message box and go along with your next message, each with its file, line and the
text it is about.

**Terminal** ({{kbd:agent-toggle-terminal}}) is a real shell in the session's folder, or
inside its container. It keeps running, with its output, while you hide it or go to
another session, tab or repository, so a dev server you start stays up. It ends when you
keep, discard or delete the session, and when you quit GitDesktop or install an update.
For a container you choose the ports to publish before it starts. When a container still
runs after its shell has ended, the tab offers **Reconnect**, which leaves its server
and ports as they are, and **Stop container**, which frees them.

**Subagents** lists the helpers an agent started, with their steps. Antigravity doesn't
report what its subagents do. Claude starts them only at Edit.

**One agent can ask another.** During a turn an agent can ask another one you have
installed for a second opinion. The other one reads files, changes nothing and answers in
the same turn; it is stopped when that turn ends, and its provider sees what it reads.
With Codex, rules you have set can still let a command run. You allow each start on a
card, once or for the session. At Edit with **Auto** or **Never asks** an agent can
start one by itself, as long as GitDesktop is certain that the turn runs at that level.
If the agent began the turn by itself, your current pick must also be Edit with **Auto**
or **Never asks**.

- A session can have two such questions open at once and four in a turn, with four at
  once in the whole app. Each has 15 minutes.
- They stand in the **Subagents** tab. Open one to read it, stop it, discard it or write
  to it yourself. **Add to chat** puts its answer into the session's message box.
- When the other agent needs an answer from you, the session moves to **Needs you**, and
  its row names who asks.
- An agent in a container can't ask another one, and neither can one whose CLI runs one
  turn at a time.
- A goal's cost leaves out what the agent asked others.
- Turn it off with **Let agents ask other agents** under **Settings → AI**, or untick
  **Other agents** in a session's tools.

**Side chat** answers a question while the session goes on. It starts with a summary of
the conversation up to then, reads the same folder and changes nothing. It doesn't hear
what the session does later.

- Ask in the tab, with \`/side\` and your question, or by marking text in the
  conversation and pressing **Ask in a side chat**.
- **Add to chat** puts an answer into the message box of the session as a quote.
- Side chats have no row of their own. The session's row shows a mark when one has news.
  A search finds their words too: when only a side chat has them, picking the row opens
  that chat. They go when you discard or delete the session. A kept session has to be
  resumed before you can ask.

## Go back, or try another way

Every turn ends with two ways on:

- **Edit from here** goes back to before that message. It and everything after it leave
  the conversation, and your words return to the box so you can change them. In a
  worktree you can also tick **Also put the files back as they were then**, which
  replaces edits you made there yourself. In your own checkout the files stay as they
  are.
- **Fork** makes a second session that knows the conversation up to there. **Fork into a
  new worktree** starts with the files as they were after that turn, or, for a session
  in your current checkout, at your last commit. **Fork without editing** reads in the
  same folder. If you start editing there later, its branch begins at the first session's
  newest commit.

Copilot and Antigravity can't go back in a conversation or branch it, so they continue
from a summary.

## Change the agent or the model

Open the agent's button under the message box. A new model or effort counts from the
next turn at the latest. A new agent takes over with your next message, once the one at
work has finished. It gets a summary of the conversation, or remembers its own part when
it has worked here before. Requests that are still open stay with the agent that asked.

When Claude's safety check flags a message, Claude can switch to another model. The
session then goes on with that one, and the agent's button shows which model Claude is
on. To go back, pick your model again.

Claude can also ask you first, on a card. **Switch to …** lets the other model answer.
**Edit the message**, offered when the message was yours, ends the turn and gives you back
your words with their files and comments, so you can change them. A message you send
meanwhile waits in the queue. **When Claude flags a message** under **Settings → AI**
decides for GitDesktop alone whether Claude asks or switches. It starts as **Same as in
Claude Code**, and a change counts from Claude's next turn. Neither the card nor this
choice works in a container or with an older Claude Code.

A message stays unanswered if you skip the question, if nobody answers it within a few
minutes, or if Claude can't switch to another model. GitDesktop doesn't repeat its words
to Claude, so say again what matters in your next one. An agent you change to gets it in
its summary like any other message, unless you took it back to edit it.

If the new agent doesn't offer the session's permission, the session goes on at a
stricter one. Where only looser ones are left, nothing changes until you pick one. MCP
servers the new agent can't use stay picked for the others. A session in a container
can't change to Antigravity.

## Branch and pull request

Once you name a session's branch, it is in the branch menu like any other (see *Branches
& compare*), and the session goes on working on it.

- **Create PR** opens a pull request on GitHub or Bitbucket, a merge request on GitLab,
  or a **Local pull request**, from an open session or one you kept. If you haven't named
  the branch yet, **Name the branch first** asks for it. The pull request is proposed for
  the branch the session started from, or for the default branch where the repository it
  goes to has no branch of that name. When there is one commit and you or the agent wrote
  its message, it begins with that title and description. You stay on the session's page.
- **The name** starts from the session's title. **Generate from changes** under it
  suggests one from the session's commits. A commit's title and description have a
  **Generate from changes** of their own. They start empty unless you or the agent already
  wrote a message for the commit.
- **The commits** are in the same dialog while the session is open. With several, **One
  commit** joins them under your title and description, and **All … commits** leaves them
  as they are. One commit also takes the files that are staged in the session's worktree.
  A single commit that GitDesktop named has the same choice: **With a new title** or **As
  it is**. If some of the commits are on a remote already or came from another branch, they
  all stay as they are. **Push** only asks about the new ones.
- **Push … commits** shows at the top of an open session when its branch is on a remote
  and has new commits. It asks about the commits in the same way, and an open pull
  request updates with them. When the remote has commits the session doesn't, it says so
  and waits. It never pushes by itself or with force. Push the branch of a kept session
  from the branch menu.
- **The pull request** shows at the top of the session with its state. Press it to open it
  in **Pull requests**. Once it is merged or closed, you can create another for new
  commits.
- **Rename branch** is the pencil beside the branch's name. You can also rename the branch
  in the branch menu or a terminal: the session finds it again.

## Finish

- **Keep** removes the worktree and leaves the work on the session's branch. If you
  haven't named the branch yet, it asks for the name and about the commits, as **Create
  PR** does. If the worktree holds files that Git ignores and you could miss, such as
  local settings, it names them, and the button reads **Keep and delete**, because no
  commit has them. For a task you gave to several agents, you can tick **Discard the …
  other sessions on this task**. The button then reads **Keep and discard**. One that is
  still working stays, and so does one that had another turn in the meantime. When one is
  discarded, edits you made in its worktree yourself go with it. When there is nothing to
  ask about, **Keep** goes ahead at once.
- **Discard** deletes the session, its worktree and its branch, with every commit on it.
  Only a branch you named stays. Edits in the worktree that aren't committed go too. It
  names the ignored files that go as well. A session in your current checkout leaves its
  changes in your files, and has no **Keep**. In a session's own worktree, **Keep** and
  **Discard** both stop when another worktree is in that folder, or has its Git data
  there, and say what to do with that one first.
- A kept session offers **Create PR** and **Delete**, which removes the conversation and
  leaves the branch. **Resume** builds the worktree again so you can go on. If the branch
  is open in another folder, **Resume** names that folder: switch it to another branch
  first. If you deleted the branch in GitDesktop, bring it back with **Recover lost
  work** first. The row shows the state of a pull request on its branch.
- If a session's worktree was deleted outside GitDesktop, **Changes** says so and offers
  **Resume** too.
- If a session's folder is only partly there, **Resume** makes it complete again. When
  that would delete edits, or ignored files you could miss, it names them and stops. Move
  them somewhere else, then resume again.

Discard and Delete ask before they delete anything. A session shows its **cost** where
the agent reports one: Codex, Copilot and Antigravity don't.

When a turn fails, or you stop it, the edits it made are committed as after any other
turn. If Git refuses that commit, the edits stay in the worktree and are listed under
**Uncommitted**. Send another message to have them committed, or commit them yourself.

GitDesktop doesn't commit a turn that left conflicts, or that ended in the middle of a
merge or a rebase. The turn says so, your queued messages wait, and **Keep** refuses
until that is done. Ask the agent to finish, or resolve them yourself.

GitDesktop commits only on the session's own branch. If the agent left the worktree
somewhere else, first finish or abort any rebase, merge, cherry-pick or revert there, in
a terminal. If the worktree isn't on a branch at all, create one for the commits made
there, because switching away leaves them on none. Then switch back to the session's
branch and send a message.

**Keep** won't run while it would lose edits in the worktree. If a program held the
folder open while Git removed it, files can stay behind. **Keep** then names the folder:
move out what you need, delete it, and keep the session again.

## The list of sessions

Sessions stand in groups: **Needs you**, **Working**, **Ready for you**, **Snoozed** and
**Earlier**. {{Secondaryclick}} a row to pin it, mark it as unread or move it to
**Earlier**, and to keep or discard the session. **Snooze** puts it away for an hour,
until tomorrow or Monday, or until it needs you. With a set time it stays silent until
then, even when the agent asks you something, so pick **Until it needs you** if you want
to hear of that.

A session you have read moves to **Earlier** when nothing has happened in it for 7 days.
Pinned, unread and interrupted sessions stay, and nothing is kept, discarded or deleted
by the move. Change the time, or pick **Never**, under **Settings → AI** with **Move
finished sessions to Earlier**. **Move out of Earlier** brings one back until you move
it again yourself.

The search field looks at titles, branches, agents and numbers (\`#12\`), and at what
was said in the conversations. With the focus on a row, typing the start of a title
jumps to it.

## After a restart

You can quit or update GitDesktop while a session works. A session that was in the
middle of a turn goes on by itself at the next start, if that turn began in the last 24
hours. An older one shows as **Interrupted** and waits until you press **Continue**. So
does one whose agent you changed during that turn, or whose agent hadn't saved the
conversation yet. To decide each time, turn off **Continue sessions after a restart**
under **Settings → AI**. Messages that were still in the queue wait for **Resume
queue**.

## Sessions from older versions

The first start brings your sessions, plans and research over. They are only read, so an
older version still finds its own. If you keep one of these sessions later, GitDesktop
notes that in its old file, because the worktree is gone for the older version too. Most
stand under **Earlier**; work nobody has kept yet stands under **Ready for you**. A plan
and the session that carried it out are two rows.

An older version of GitDesktop doesn't show sessions made here, and an older session you
go on with there continues from where it was before the move.

## MCP servers

Register **Model Context Protocol** servers under **Settings → MCP servers** — local
(\`stdio\`) processes or remote (HTTP) endpoints, with environment variables / headers
and **secrets kept in your OS keychain**, never in your settings file. Edits to the
list, secrets included, apply only when you press **Save changes**; **Discard** asks
first and leaves stored secrets exactly as they were.

### Use servers in a session

Each session takes the ones you tick in its tools menu, which counts what is on
(**No tools**, **2 tools** and so on). Its first entry, **Other agents**, is GitDesktop's
own (see *The side panel*). In a running session the menu is behind the agent's button,
and a change counts from the next turn at the latest. All five agents can use them at
every level. **Codex** takes local (\`stdio\`) servers only. A server's tools ask before
they run, unless you picked a permission that doesn't. When the agent runs one turn at a
time they never ask, not even at Research and Plan. In a container the servers run
*inside* it. Each session there keeps its own downloads of \`npx\` servers, and so does a
side chat or another agent you switch to, so a server's first start takes longer. Codex
and opencode begin without it and use it once it is ready. Claude waits for it up to two
minutes, and Copilot up to three. In a live session on this computer Claude, Codex,
Copilot and opencode get the servers you ticked and none of the others in their own
settings. An agent that runs one turn at a time there can't always do that, and Codex and
Antigravity then can't use your servers; the page says which applies.

### Remote servers and allowed hosts

**Remote (HTTP)** servers are checked against your **AI allowed hosts** list: a server
already in your registry keeps working and carries a **host not allowed** badge as a
reminder, while adding a new server, importing one, or saving an edit needs its host on
the list first. Each route offers a one-click **Allow host** that adds it; the registry
browser keeps it in the row's expanded detail.

### GitDesktop as a server

**The other direction — GitDesktop *as* a server.** At the bottom of the panel, **Use
GitDesktop as an MCP server** lets any external MCP client (Claude Desktop, Cursor, Claude
Code) use *this* repo's tools. **Reads are always on and are the default**: status, log,
diffs, blame, branches, file history/read, PRs, issues, CI logs, labels, milestones,
releases, a PR's full timeline, and **project boards** (their fields, cards, saved views
and status updates). The PR, issue, and CI tools work
across **GitHub, GitLab, and Bitbucket** — they route through GitDesktop's forge layer and
dispatch by the repo's remote (Bitbucket covers PRs and pipelines, but not issues — its
native tracker is deprecated). The project tools are GitHub-only and reach this
repository's linked projects, then its owner's, resolved from the **origin** remote. If the
repo has a **linked Jira project**, a set of \`jira_*\` tools list and read that project's
issues too — the tools resolve the repo's stored link themselves, so an agent never passes
a site or project. The app itself runs as a stdio server, so an agent can understand a repo
without changing it: on macOS and Linux that's the app binary directly, or the AppImage
file when you run GitDesktop from one (a Personal config embeds its absolute path), and on
Windows a dedicated update-safe \`gitdesktop-mcp\` copy (so running servers never block
app updates).
**Copy** the snippet and paste it into your client's config, or hit **Write to
.mcp.json** to merge the \`gitdesktop\` entry into the open repo's \`.mcp.json\` for you —
existing servers are preserved, and you're asked before an existing GitDesktop entry is
replaced. Or **install it globally** for **Claude Code** or **Copilot** — a per-client row
for each adds the \`gitdesktop\` entry to that client's user config (so it's in *every*
project, no per-repo file) via the client's own CLI, with a project-aware \`--repo\` so the
single entry follows whatever repo you open. Each row shows its **live state**: already
installed and pointing at the current launcher, or pointing at an older install (a one-click
**Reinstall** switches it over) — with **Remove** to take it back out, no confirmation needed.
An installed row also reads out the entry's **permission tier** (e.g. *Installed (local +
remote writes)*, or *read-only*), and once you change the permission checkboxes so they no
longer match the installed entry it flags the mismatch and offers **Reinstall** to apply the
new selection.
Two toggles shape what gets written: **Shareable entry** swaps machine-specific
absolute paths for portable \`\${GITDESKTOP_BIN:-gitdesktop-mcp}\` / \`\${CLAUDE_PROJECT_DIR}\`
ones a teammate can commit (they point \`GITDESKTOP_BIN\` at their own launcher, or keep
\`gitdesktop-mcp\` on their PATH), and **Allow write tools** adds \`--allow-write\` so an agent
can also **create**, **comment on**, set the **status** of, and **approve** *this repo's*
local PRs — and create, comment on, and set the status of its **local issues** — GitDesktop's
own app-data review artifacts (nothing is pushed). An agent that approves can name the
commit it reviewed: it is refused when the branch is on another one, or when the PR isn't
open.

### Launcher and AppImage paths

To make the bare launcher command actually resolve in a terminal (so the **Shareable
entry** works with no hardcoded path and no \`GITDESKTOP_BIN\`), use the **Command-line
launcher** at the bottom of the disclosure: **Add to PATH** puts the launcher's folder on
your user PATH on Windows so \`gitdesktop-mcp\` resolves, or symlinks \`gitdesktop-mcp\` into
\`~/.local/bin\` on macOS/Linux (open a new terminal afterward on Windows), and **Remove**
undoes exactly that — no admin needed either way. On Windows, **Add to PATH** also
replaces an entry for the app's install folder that an earlier version added.

If you run GitDesktop from an AppImage, a Personal config, a global install and the
\`gitdesktop-mcp\` link all name the AppImage file. After you move or rename that file,
open GitDesktop from its new place and set up the ones you use again.

### Let agents write

Writes escalate through **four separate flags**, each unlocking one tier — enabling one
never grants another, and every flag is **off by default**, so read-only stays the default.

Beyond \`--allow-write\` (local PRs and issues, above), **Allow remote write**
(\`--allow-remote-write\`) lets an agent make **real forge writes** in this repo under your
authenticated identity (GitHub \`gh\`, GitLab \`glab\`, or a stored Bitbucket token):
**create, merge, update**, and **close/reopen** pull requests, **create, extend, or
dissolve** a GitHub PR stack, toggle **draft** state, **request reviewers**, **edit**
and **create labels**, set **assignees** (on issues and PRs), **approve**, **request
changes**, or **withdraw** either, **start**, **reply to**, and **resolve** review
threads, add or remove **reactions**, **rerun/cancel/dispatch** CI, **create/update
releases**, **create, comment on, close/reopen**, and set the **milestone** of issues,
and, on GitHub, edit **project boards** (**add** this repo's issues and PRs or new
drafts as cards, **move**, **archive** or **restore** cards, set their **fields**,
**edit drafts**, and post **status updates**) and **create, comment on, answer, and
close/reopen discussions**. An agent can set text, number, date, single-select and
iteration fields, and setting **Status** moves a card between columns on a board grouped
by Status. One caveat: **creating** a pull request pushes its head branch first, so it
additionally needs \`--allow-git-write\` (below). A **merge** can carry its own commit
message, a title and an optional description. On GitHub and GitLab it is sent with the
head commit it was written for, and the merge is refused if the pull request has moved
on. A GitLab squash that also writes a merge commit takes a second pair for that commit.
The same flag also unlocks the linked Jira project's write \`jira_*\` tools —
**comment**, **close/reopen**, **create**, **assign**, **log work** (a Jira duration
such as \`2d 4h\`, with an optional note), and **update** (due date, priority, labels,
and the original and remaining estimates) its issues. Issue writes cover GitHub and
GitLab (not Bitbucket); discussions and project boards are GitHub-only; PR comments
cover all three. PR comments an agent posts carry a small **Posted by GitDesktop**
footer so they're identifiable as automated, and on the read side an agent can pull a
pull request's full comment set — the conversation, review summaries, and the file:line
review threads. A board open in the app picks up an agent's project change on its next
refresh: when you switch back to the app or reopen the board, once its data is over a
minute old.

**Allow git write** (\`--allow-git-write\`) is a further, independent tier for **recoverable
local-git mutations** of the bound repo — stage/unstage, commit (and undo the last commit),
create/checkout/rename branches, push/pull/fetch, stash push/pop/apply, merge, rebase,
revert, cherry-pick, and tags — plus two always-on reads it pairs with: list stashes and
preview a merge's outcome. On top of that, **Allow destructive** (\`--allow-destructive\`,
which requires \`--allow-git-write\` too — on its own it grants nothing) unlocks the
**irreversible** operations: delete a branch, discard changes, reset, force-push (with
lease), delete a remote branch, drop a stash (by the sha that list stashes reports), delete
a tag, and drop commits on a guarded rebase pull. The hidden branches of agent sessions
(\`gd/session/*\`) are refused by the branch-mutating tools; push and force-push refuse
one, whether given by name or checked out, and it can't be a pull request's head. Push and
force-push also refuse a push that would land on a \`gd/session/*\` branch through another
branch, and a push of a branch into the local branch it tracks. Push and Publish in the
app never publish a hidden one either. A session's branch that you named is an ordinary
branch to these tools. After a rename the session finds it again. After you kept the
session, deleting it answers that the session can't be resumed without it. While the
session is open, the delete is refused. A branch marked **Keep local** is refused the same
way: push, force-push and pull-request creation won't publish it, and none of the three
pushes to a remote configured as a mirror.

### AI generation recipes

The server also exposes GitDesktop's own **AI generation recipes** (always on, no flag):
\`generate_commit_message\`, \`generate_pr_description\`, and \`generate_branch_name\` each hand
the agent the *same* fully assembled context and prompt the in-app feature builds — the
staged or branch diff (with the same low-value-file budgeting), recent commit subjects as a
style reference, and your repo and global instructions, with your AI-ignore patterns
(global and \`.gitdesktop/aiignore\`) applied. They refuse while your settings can't be
read, or were lost and not checked yet, so files you keep from AI aren't handed over. The
tools don't call a model; the agent completes the returned prompt with its own inference,
so you can trigger GitDesktop's generation from any client. The same three recipes are
also exposed as native **MCP prompts** (\`commit-message\`, \`pr-description\`,
\`branch-name\`) — the slash-command-like primitive many clients surface — each handing
your model the assembled prompt to complete.

### Find and import servers

New to MCP? **Browse** opens the official Model Context Protocol registry right in that
panel — search it and add a server in a click; it arrives **disabled** for you to review
and enable. You can also reach it from the command palette (*Browse MCP registry*). Each
result carries signals to vet a server first — **GitHub stars** and last-updated, weekly
**npm installs**, deprecation status, and (when you expand it) the source repo plus exactly
**what it runs or connects to** and which secrets it needs. Toggle between two sources: the
**official registry** and **GitHub** (repositories tagged \`mcp-server\`, ranked by stars).
GitHub results are rougher — ones with a manifest add cleanly, the rest arrive marked
*needs setup* for you to finish.

Already have servers configured? Use **Import** in that panel to pull them in from the
open repo's \`.mcp.json\` or your global Claude config — you pick which ones, they arrive
**disabled** for you to review, and any secret-looking values are moved to your keychain
when you save. A server whose secret can't be stored there is held, with the reason on its
row. Nothing is inherited automatically; the source files are left untouched.

### Servers per repository

Each server is **scoped** either **Global** (every repo) or to **one repo** — import sets
this from where the server came from, and you can change it when editing. The panel groups
the list accordingly, and a repo-scoped server only appears in that repo's session picker,
so the registry stays tidy as it grows.

When you open Settings **with a repo active**, each global server's row shows a per-repo
control: **On** (available and pre-selected here), **Optional** (available but off by
default), **Off** (not offered in this repo), or **Default** to follow its global setting.
That lets you keep a shared server on in one repo and off in another without touching the
others.`,
};
