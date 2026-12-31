import type { GuideSection } from "../content";

export const projectsPage: GuideSection = {
  id: "projects",
  label: "Project boards",
  group: "hosting",
  body: `# Project boards

The **Projects** tab (in the More ▾ menu by default, with no key until you bind one in
Settings) shows a **GitHub Project** as a board, so you can see where a whole piece of
work stands without leaving the app, and move a card along its columns without switching
to the browser.

## Picking a board and its columns

The toolbar above the board holds your choices. Which board, which view, how it's grouped
and whether archived cards show are for this visit only, so looking around saves nothing.
Adding items and the project and view actions do change what's on GitHub:

- **Project** lists the boards this repository and its owner have, the repository's own
  first. Closed ones follow in their own **Closed** group, each marked **(closed)**, and
  open and work like any other board. The **⋯** menu beside it manages the project itself
  (see *Managing projects and views*).
- **Add item** puts work on the board (below).
- **View options** gathers the controls for how the board is laid out. **View** picks one of
  the board's saved views as a lens over it (below). **Group by** picks which of the board's
  **single-select or iteration** fields becomes the columns, starting on **Status**, since
  that's what a board's columns usually mean; group by an iteration field and you get a
  sprint board — a column per iteration it defines, in the field's own order, followed by
  any finished iteration that still holds a card. **Show archived cards** brings the
  board's archived items back into view (below). All three apply straight away, so you can
  try a few without closing the popup. Anything the grouping field doesn't cover collects
  in a final **No {field}** column, so nothing on the board is hidden from you. A board
  with no field of either kind shows every card in one column.

Beside them, the count says how much of the board you're looking at, and **Load more**
fetches the next page of a big one. Both the count and the board's own total describe the
cards the current read asked for, archived ones included only when you've asked for them.

## Archived cards

Archiving takes a card out of the board's columns without taking it off the project, and
**View options → Show archived cards** is how you look at what's there. With it on, archived
cards sit in the columns their fields put them in, marked **Archived** and drawn quietly so
a live card still reads first, and they count in the column headers like everything else.
The switch is for this visit only (nothing is saved), and the command palette carries it as
**Show or hide archived cards**.

**Restore card** on an archived card's own menu puts it back on the board, in place and
with no prompt, since archiving was the step that asked. The card stops being archived as
you click, and stays that way: GitHub's own read of it can lag by a few seconds, so
GitDesktop keeps the answer the write gave rather than asking again. Under a saved view
the card is back straight away too, and the next refresh settles whether that view's
filter keeps it. **Remove from project…** is still there too, and still confirms. Four
rows would change what the card IS: **Move to**, **Position**, **Edit draft…** and
**Convert to issue…**. Each of them says **Restore this card to change it** instead,
since those four work only on a live card; restoring comes first.

Every other card can still be repositioned while archived cards are shown, and the
archived ones never move on their own account. GitHub won't place a card against an
archived one, so each move anchors on the nearest card that isn't archived. **Move down**
lands the card just below the next live card. **Move up** lands it above the previous
live card, and usually above the archived cards directly over that one too. **Move to
top** lands it above the column's first live card, and usually above any archived cards
heading the column as well. The order you see is the order GitHub keeps.

## Adding items

**Add item** offers two ways to put work on the board; the command palette carries both,
as **Add issue or pull request to board…** and **New board draft…**.

- **Add issue or pull request…** searches this repository: the one the board was opened
  from, on whichever side of a fork's **Fork | Upstream** lens you're on. Each result
  carries its state glyph, its number and its title. Pick one and its row says it's
  being added, then that it was; the dialog stays open, so you can add several in a
  row. A row that's already on the board says that instead of offering a second
  copy — for the pages the board has loaded, which is why an item further down a big
  board can still be offered (adding it again changes nothing). The arrows walk the
  results, **Enter** adds the one you're on, and **Esc** ends the run — closing over an
  add still in flight is fine, the board finishes it and says so in the toolbar.
- **New draft…** writes a note that lives on this board and nowhere else. It takes a
  title and **Markdown** notes, kept exactly as you write them — the card's own popover
  renders them. {{key:mod+enter}} creates it from anywhere in the dialog, and
  **Expand editor** or {{kbd:toggle-editor-expand}} grows the dialog (and **Edit draft…**)
  to nearly the window's full height, with the notes taking its spare height. Closing
  either one asks before discarding a project draft item's title or notes you've typed,
  whether you press {{key:escape}}, click outside, or use the close button or **Cancel**;
  assignees picked on their own don't count.

While any of this is on its way, a spinner in the toolbar, just left of **View
options**, says what the board is waiting on (the count, when there's more than one thing; the spinner alone, in a
narrow window, with the words on hover). The card is there as that clears: the board
draws it from GitHub's own answer to the write rather than waiting on a fresh read of the
project. After a change the board has to re-read, the same spot says **Updating the
board…** until the new read lands, so nothing looks finished before it is. Under a saved view, the next
refresh settles whether that view's filter really keeps the item; **Clear view** shows the
whole board either way.

**Add item** is held with its reason on it when your GitHub sign-in can read projects but
not change them, when you don't have write access to the board, and while **Load more** is
still fetching a page. Its last row, **Post status update…**, is covered next.

## Status updates

A project's **status updates** say how the work as a whole is going. Once a project has
one, a strip between the toolbar and the board shows the latest: its status as a named
chip (**On track**, **At risk**, **Off track**, **Complete** or **Inactive**; an update
posted with no status reads **Status update**), the first line of its note, its target
date, and how long ago it was posted. A project with no updates shows no strip at all.

Click the strip, or press {{key:enter}} or {{key:space}} on it, to fold out the history
below it, newest first. Each entry carries its status, who posted it, when, its start and
target dates, and its note rendered as Markdown. {{key:up}} and {{key:down}} move
between entries and {{key:home}} and {{key:end}} reach the first and last. GitDesktop
reads the newest 25; when there are more, the history ends with **Older updates
are on GitHub**. The history starts folded each time you pick a project. Use
{{kbd:find-in-page}} to search the notes in the expanded history.

**Add item → Post status update…** posts a new one, and so does the command palette's
**Post project status update…**. Pick a status (**Post update** says it's waiting on
one until you do), write a Markdown note if you like, and set a start or target date
with the date fields; **Clear** beside each empties it. {{key:mod+enter}} posts from
anywhere in the dialog, and **Expand editor** or {{kbd:toggle-editor-expand}} grows it to
nearly the window's full height, with the note taking its spare height. Closing the
dialog asks before discarding a note you've typed or changed, whether you press
{{key:escape}}, click outside, or use the close button or **Cancel**; a status or dates
picked on their own don't count. The new update leads the strip straight away while
GitHub takes it.

The updates **you** posted carry a menu, from the **⋯** button on the entry or
{{secondaryclick}}: **Edit update…** reopens the dialog with everything filled in (an
edit can also set **No status**), and **Delete update…** asks first. Both change the
project for everyone. Updates other people posted are read-only here; edit those on
GitHub.

## Saved views

A board's saved views, whether they were set up on GitHub or here, are listed under
**View** in **View options**.
Pick one and it becomes a lens over the board:

- Its **filter** travels to GitHub with the read, so the columns and the count are the
  filtered set rather than the whole board.
- Its **grouping** seeds **Group by** at the moment you pick it, whether the view groups by
  a single-select or by an iteration field. Change **Group by** afterwards and the board
  regroups with the view still on, filter, sort and chips intact. A view grouped by
  something that makes no columns here (a multi-select, say) leaves your current grouping
  alone.
- Its **sort** orders the cards inside each column, on the **Title** column or on a text,
  number, date, single-select or iteration field. A card with nothing in the sorted field
  goes last whichever way the sort runs, and cards the sort can't separate keep the board's
  own order. A view sorted by a multi-select, or by something GitHub owns on the issue
  itself (assignees, labels), keeps the board's own order instead.
- Its **visible fields** show as chips on the cards, in the view's order, skipping what the
  card already carries: the title, the assignees, and the field the columns are grouped by.
  Fields GitHub owns on the issue itself (labels, milestone) carry no chip either, and a
  field you haven't filled in draws nothing.

A view saved as a **table** opens as a table (see *Working in the table*), and one saved as
a **roadmap** opens as a timeline (see *Working in the roadmap*). The strip above the board
names the view and its filter, and carries **Clear view**;
the command palette's **Clear project view** does the same from the keyboard, and **No
view** in the popover is the third route back. Picking a view changes what you see, never
what GitHub has saved; changing the view itself is covered next.

While a view's read is on its way, the board you were already looking at stays put, with
the count, **Load more**, and the card menu's move rows held until the new one lands. A
filter that matches nothing says so in place of the columns, and offers **Clear view**
there too.

## Managing projects and views

The **⋯** menu beside **Project** looks after the project itself:

- **New project…** creates one under this repository's owner and puts it on screen. It
  is linked to this repository whenever GitDesktop could read the repository; the dialog
  names the repository it links to, or says the project will be created unlinked under the
  owner's account. It starts with a single table view and GitHub's default fields. A
  repository with no projects offers **New project…** in place of the board.
- **Edit details…** changes the title and the short description. A description can be
  rewritten but not cleared: GitHub only clears it from the project's settings page on
  github.com, so the dialog won't save an emptied one and says why.
- **Close project…** asks first, then files the project under **Closed** in the list; it
  stays on screen and keeps working. **Reopen project** brings it back straight away.
- **Delete project…** asks first, naming the project. Its items, fields, views and status
  updates go with it, for everyone, and there's no undo. Draft items live only in the
  project and go with it too; the issues and pull requests on it stay in their
  repositories.

Under the **View** list in **View options**, **New view…** adds a saved view with the name
and layout (table, board or roadmap) you give it, and picks it. The rest act on the view the
list has picked:

- **Rename…** changes its name for everyone.
- **Duplicate** makes **Copy of** the view, with its layout, filter and shown fields, and
  picks the copy. The copy's shown fields follow the project's own field order, and GitHub
  offers no way to write a view's grouping or sort, so the copy starts without them.
- **Fields…** picks which of the project's fields the view shows. **Title** always stays,
  and the shown fields follow the project's own field order.
- **Delete…** asks first, naming the view. GitHub can't bring a deleted view back, and a
  project always keeps one view, so Delete is held on its last.

These project and view actions all need the \`project\` sign-in scope, and all but **New
project…** also need write access to the project itself; a menu row or button that can't
act says why. The command palette carries **New project…**, **Edit project details…**,
**Close or reopen project**, **Delete project…** and **New project view…**.

With a view on, **Layout** switches between table, board and roadmap for this visit only.
Once the layout differs from the saved one, **Save layout to view** writes it to the view,
which takes the same write access.

## Working in the table

A table view shows the board's items as rows and the view's **visible fields** as columns:
**Title** first, then the rest in the view's saved order. Fields GitHub keeps on the issue itself get columns too:
assignees, labels, milestone, repository, reviewers, and linked pull requests, each list
ending in **+N** when GitHub sent only part of it. A field an item hasn't filled in leaves
its cell empty, and hovering a cell that cuts its value short shows all of it. The header
row stays put as you scroll down, and the **Title** column stays put as a wide table
scrolls sideways. Each title carries the item's type and state glyph; with **Show archived
cards** on, an archived row reads quietly and carries an **Archived** badge.

The view's **sort** orders the rows, and each sorted column's header carries ▲ or ▼,
numbered when the sort has several keys. A view sorted only by fields the table can't
order (a multi-select, or assignees and labels) keeps the project order, and the strip
says so. A view that groups its rows by a single-select or iteration field shows each
value as a section headed by its count; click the header to fold the section away.
Grouped by any other field, the table lists every row in one run and the strip names the
field. **Group by** in **View options** belongs to boards: a table keeps the grouping it
was saved with.

{{key:up}} and {{key:down}} move between rows, skipping a folded section's rows,
{{key:left}} and {{key:right}} move between cells, {{key:home}} and {{key:end}} reach a
row's first and last cell, {{key:mod+home}} and {{key:mod+end}} the first and last row,
and **Page Up** and **Page Down** move a screen at a time. On a board field's cell,
{{key:enter}} and {{key:space}} edit it (below); on the title or any other cell,
{{key:enter}} opens the item and {{key:space}} peeks at it, as on a card (a draft shows
its notes either way); on a section header, either one folds or unfolds it. Clicking a
title opens it too.

A board field's cell (text, number, date, single-select, multi-select or iteration)
edits in place: click it, or press {{key:enter}} or {{key:space}} on it, and a small
editor opens over the cell. Type a text, number or date and press {{key:enter}} to save
it; empty the box and {{key:enter}} clears the field, and an entry the field can't take
(a half-typed number or date, or a number beyond what GitHub stores, which the editor
names under the box) saves nothing. A single-select or an iteration saves
the option you pick, and **Clear** empties it; the arrow keys move the choice, and
{{key:enter}} saves the one you're on. A multi-select saves when its editor closes.
{{key:escape}} leaves without saving, and every way out puts you back on the cell. The
write shows beside **View options** while it's on its way, then **Updating the
table…** until the re-read lands, and the cell shows GitHub's answer when it does; if the view sorts or groups by that field, the row moves
to where the new value puts it and your place goes with it. A cell that won't save says
why in a toast, with **Details** or **Copy** for GitHub's full answer. One cell saves at
a time, so the next edit opens once the last one has landed. Fields GitHub keeps on the issue
itself (assignees, labels, milestone and the rest) aren't edited here, and a cell that
can't be edited says why when you try: a sign-in or access that can't change the
board, an archived row, an organization's issue field on a pull request or draft (or on
an issue whose organization doesn't let you set it), multi-line text, or another change
still being written.

Selecting rows works the way selecting cards does: {{key:mod}}-click, {{key:shift}}-click,
or {{key:shift}} with the row keys. A range runs straight down the rows, across sections,
and never into a folded one. The selection bar, the row menu ({{secondaryclick}}, or
{{key:shift+f10}} on Windows and Linux) and every bulk verb are the board's own, worded
for rows, and **Move N rows to** lists the sections of a grouped table. In a table that
neither sorts nor groups its rows, {{key:alt+up}} and {{key:alt+down}} move the row
you're on through the project order and {{key:alt+home}} and {{key:alt+end}} send it to
the top or bottom; otherwise the **Position** rows say what's holding them.

## Working in the roadmap

A roadmap view lays the board's items along a timeline: each row keeps its title on the
left, where it stays as you scroll sideways, and draws the item on its timeline to the
right. An item with a start and a target date is a bar between them; one with a single
date is a diamond on that day; one whose target comes before its start sits at the
earlier date and says **Dates reversed**; one with neither says **No dates**. Placed by
an iteration field, an item spans its whole iteration.

GitHub doesn't say which fields a roadmap is drawn from, so **View options** does:
**Start field** and **Target field** each list the project's date and iteration fields,
plus **None**, and **Zoom** switches between **Month**, **Quarter** and **Year**. Picking
the view fills the two fields in for you: the first two date fields the view shows, else
the project's own, else an iteration field for both. Your picks and the zoom hold until
you switch to another view; switching back fills them in afresh, at **Month**, and
nothing is saved. With no field to draw from, a line above
the timeline says so, beside a button that opens **View options**.

The header's scale reads months over days at **Month**, months over weeks at **Quarter**
and years over months at **Year**. A strip under it names what's drawn down the timeline:
**Today** on its line, each iteration (of the iteration field placing the items, else the
project's first; the current one shaded and marked **Current**), and each milestone due
date on its line, several due the same day sharing one mark that names them all on
hover. **Today** in the header's corner
brings today back into view, and the command palette carries **Jump roadmap to today**,
**Zoom roadmap in** and **Zoom roadmap out**. A timeline wider than five years is cut
around today, and a line above it says so; a bar running past the cut shows an arrow at
that edge.

The keys are the table's: {{key:up}} and {{key:down}} move between rows, {{key:left}} and
{{key:right}} between the title and the timeline, {{key:enter}} opens the item and
{{key:space}} peeks at it. On the timeline, {{key:alt+left}} and {{key:alt+right}} move
the item a day earlier or later (start and target together), or to the previous or next
iteration when an iteration field places it, stopping at the first and last.
{{key:alt+shift+left}} and {{key:alt+shift+right}} move the target date alone, never to
before the start; an item placed by an iteration can't be resized that way. On the title
cell these keys say to move to the timeline first. The bar moves as you press and the
toolbar shows the write on its way; hold the keys down and GitDesktop keeps saving to
catch up with the bar. A very long hold can stop short of it, and then the roadmap
refreshes to show the dates GitHub saved. A write GitHub refuses puts the dates back and
says why. When a shift can't happen (no dates to move, a sign-in or access that can't
change the board, an archived row, another change still being written, or the roadmap
still refreshing after one) the keys say why instead. A date that is an organization's
issue field moves only on an issue whose fields you can set, and a bar moves whole or not
at all: if any date it would write can't change on that row, none of them move.
On a roadmap row {{key:alt+left}} and {{key:alt+right}} always belong to the dates, so a
Go back ({{kbd:go-back}}) or Go forward ({{kbd:go-forward}}) bound to one of them does
nothing there; the mouse's side buttons and the command palette still work.

Sections, selection, the row menu and the bulk bar work as they do in the table, and so
do {{key:alt+up}} and {{key:alt+down}} for the project order.

## Reading a card

A card carries its type and state glyph, its title, its number, and up to three assignee
faces (with a **+N** for any beyond that). A card from another repository names that
repository, so a board that spans several stays readable. **Draft** items (the notes that
live only on the board) say so, and open their text in place, with when the note was
written and when it last changed under it — hover either for the exact time. An item you
don't have access to shows as **redacted** and says so, rather than silently thinning the
board.

Open an issue or pull request from its card and it lands on its own sidebar tab. A card from the
other side of a fork's **Fork | Upstream** lens switches sides and opens there. One from
another repository opens in the app too when a clone of it is among your repositories
(a clone of your fork counts when its \`upstream\` remote points at that repository):
GitDesktop switches to it and opens the item, a pull request in the worktree that has its
branch checked out when there is one, an issue in the main workspace. A card with no
clone among your repositories opens on GitHub in your browser, and so does one whose
clone can't be confirmed in time, or turns out not to be that repository (its folder is
on a drive that doesn't answer, or its origin now points somewhere else, say). If that
check takes more than a moment, the card (or its row, in a table or roadmap) dims while
it runs and a screen reader hears that it's opening. Clicking a card or pressing
{{key:enter}} on it, and clicking a title or pressing {{key:enter}} on it in a table or
roadmap, opens it where the menu's destination row says (the row under **Open in new tab**,
when the menu has one). When that row names another of
your clones, GitDesktop confirms that checkout as you open the card, and a card it can't
confirm opens on GitHub instead; a card the menu sends to GitHub because of a fork
clone's \`upstream\` remote checks that remote again first and opens in the app when it
now can.

From an item you opened here, {{kbd:go-back}} or your mouse's back button returns to the
board on the same project and view with that card focused (its row, in a table or
roadmap), and {{kbd:go-forward}} goes forward again. When the item opened in another
repository or on the other side of the fork, Go back switches back to the board's
repository and side first. That holds after a visit to Settings or another screen too:
the board comes back on its view as saved, so any unsaved layout, grouping, date fields
or zoom you had picked on the board starts over, and **Show archived cards** is put back
as you had it, so an archived card is found again. If the board is still there but the
card can't be found, focus goes to the first card instead, when there is one (in a table
or roadmap, to a row that is still there). A screen reader is told the card is gone, or,
on a board with more to load, to load more to look for it: there the card may only sit
past **Load more**. Focus you have moved to another card or row while the board loaded is
left where it is, and a screen reader may be told nothing then.

{{key:space}} peeks at an issue or pull request card instead of opening it: a small panel
with the title, what the card is, and its dates — when it was opened, when it joined this
board, and when it last changed. Hover any of them for the exact time. **Enter** still
opens the item, {{secondaryclick}} → **Show details** is the same peek from the pointer,
and **Esc** closes it and leaves you back on the card. Drafts have no separate peek,
since their card already opens their notes, and a **redacted** card has nothing to show.

## Working on several cards at once

{{key:mod}}-click cards to pick them out one at a time, or {{key:shift}}-click for a
range down a column. From the keyboard, hold {{key:shift}} with **↑ / ↓** or **Home /
End** to extend the range from the card you started on. A plain click or a plain arrow
goes back to one card, and {{key:escape}} drops a selection of several back to none.

A range runs down **one column**: the columns are buckets of a field rather than an
order, so a {{key:shift}}-click in another column adds that card instead of drawing a
box across both. Selected cards carry a tick beside the title as well as the highlight.

From two cards up, a bar appears above the columns with what the selection can do:

- **Move N cards to** picks a column, exactly as the card menu's **Move to** does.
- **Edit fields of N cards…** opens an editor for the board's own fields (below).
- **Archive N cards…** and **Remove N cards from project…** ask first, and each prompt
  says where the cards go: with **Show archived cards** off, archiving takes them out of
  the columns; with it on, they stay in place under their new badge. A removal names how
  many drafts are in the set, since those live on this project and nowhere else.
- **Restore N cards** puts archived ones back, with no prompt, for the reason the
  single-card restore has none.
- **Clear** ends the selection and hands the keyboard back to the card you were on.
  {{key:escape}} does the same from the board or from the bar itself.

Every count is the number the verb will actually reach. A mixed selection **scopes** a
verb rather than blocking it: **Archive** over three live cards and one archived one
says **Archive 3 cards…** and leaves the fourth where it is, and a verb with nothing to
reach says so in place of its count. The command palette carries four of them
(**Edit fields of selected board cards…**, **Archive selected board cards…**,
**Restore selected board cards** and **Remove selected board cards from project…**)
plus **Clear board card selection**. There is no palette move, since picking a column
needs the menu.

{{Secondaryclick}} a card in the selection and the menu speaks for the whole set. The
rows that can only mean one card (**Position**, **Edit draft…** and **Convert to
issue…**) say **Acts on one card — clear the selection** rather than quietly acting on
the one under the pointer; **Show details** still reads the card you pointed at.
{{Secondaryclick}}ing a card **outside** the selection drops the selection onto that card
first, so the menu and the board always agree about what a click will do.

A card that leaves the board leaves the selection with it, whatever took it away — the
archived toggle, a view's filter, a refresh, or another change. The verbs act on what
the board is drawing, never on what it was drawing when you picked.

When some cards refuse a move, archive, restore, remove, or field edit, the toast counts
them and names the first reason GitHub gave, and **Details** lists each refused card by
title with GitHub's full answer, even when only one card refused.

## Setting fields on several cards

**Edit fields of N cards…**, from the selection bar, the card menu or the command
palette, opens the board's writable fields as a list of rows. Every row starts on
**Leave as is**, and a row left there is not written at all — so a bulk edit carries
exactly the fields you meant and nothing else. Each row offers three choices:

- **Leave as is** — the default. The field keeps whatever each card already holds.
- **Set to** — reveals the field's own control (options, iterations, a date, a number,
  a line of text) and writes the value you pick to every eligible card.
- **Clear** — unsets the field on every eligible card.

Beside each field name, **Now:** says what the selection holds today: the value itself
where every eligible card agrees, or **(mixed)** where they don't. It's there to tell
you what you're about to overwrite; it never decides what gets written, and a mixed
field is as editable as an agreed one.

Nothing is sent until you press **Apply** ({{key:mod+enter}} from anywhere in the
dialog), and **Cancel** or {{key:escape}} discards the whole draft without asking.
Reopening starts fresh on **Leave as is** everywhere. **Apply** says **Nothing to apply
yet** until you've drafted at least one row.

Archived cards are skipped, so the count on the button is the number of cards the write
reaches. An organization's issue field reaches fewer: it's set on issues, so its row
reaches only the issues you can set it on, says how many (**Issues only: 2 of 5
cards**), and reads **Now:** from those alone. A card with nothing left to write is
skipped and counted apart when the write lands. Fields GitHub owns on the issue itself
(assignees, labels, milestone) carry no row here. If a card refuses the write, the rest
still land and a message says how many didn't. While the write is on its way, the toolbar
says so beside **View options**, whether or not you left the dialog open.

## Moving a card

{{Secondaryclick}} a card for its menu. On Windows and Linux, {{key:shift+f10}} (or the Menu
key) opens it on the card you're on. For an issue or pull request that opens in the app,
the menu starts with **Open in new tab**, which keeps the repository you're on as a tab
and opens the item in its repository's tab, adding that tab if it has none; a middle-click
on a card does the same, though not on a table row or a roadmap bar. Next comes a row that
names where the item will open: **Open** for this repository, **Open in** and
the repository's name for a clone of another one, **Open in Upstream** or **Open in
Fork** for the other side of a fork, and **Open on GitHub** when the app has nowhere to
open it (with the reason beside it when a clone of your fork can't open it). Under it, **Open on GitHub** is always there too, unless the first row already
says it. Next, **Move to** lists the columns of whatever the board is grouped by: pick one
and the card is there straight away, with the write going to GitHub behind it. The row
matching the card's current value is ticked and can't be picked, so a move can't be sent as a
no-op; the **No {field}** column clears the field rather than setting it, and stays pickable
for a card whose stored option the board no longer offers. Your keyboard place follows the
card, so the arrows carry on from where it landed; if GitHub refuses the write, the card
returns to its old column and a message says why. A **draft** card carries no **Open** row,
since its notes already open from the card itself.

With the mouse, drag the card there instead: press it, move into another column and let
go where the line shows. The card lands in that column at the place the line marked, with
its new column written to GitHub first and its place right after. A column that can't
take the card shows no line, and letting go over it says why instead of writing. The
reasons are the ones that hold **Move to**, below, plus one of a drag's own: on a board
still paging in, a drop below a column's last card may need **Load more** first. Which
cards lift, and dragging inside a column, are covered under **Ordering a card inside its
column**.

One move at a time: while a write is in flight the menu says so in place of the columns, and
it waits the same way while **Load more** is still fetching, so a move can't cut the page you
asked for short. **Load more** waits for a move to finish for the same reason, and says so —
the two never run at once, in either order. The section is held with its reason on it when
your GitHub sign-in can read project fields but not change them, and when you don't have write
access to the board. On a board grouped by an organization's issue field, a move sets that
field on the issue, so it holds for a pull request or a draft, and for an issue whose
organization doesn't let you set its fields; a move across a selection takes only the
issues it can. An ungrouped board has no columns to move between, so its cards carry
no **Move to** section, and a card whose contents you can't see carries none either.

{{ai}}An agent connected to GitDesktop's MCP server can read this repository's boards too.
With remote writes allowed it can add, move, archive and restore cards, set their fields,
edit drafts and post status updates (see *Agent sessions*).

{{/ai}}## Ordering a card inside its column

A column's cards sit in the **project order** — the one GitHub keeps for the board itself,
shared with everyone who opens it. {{key:alt+up}} and {{key:alt+down}} move the card you're
on one place along that order; {{key:alt+home}} and {{key:alt+end}} send it to the top or
the bottom of its column. The card's menu carries the same four as **Move up**, **Move
down**, **Move to top** and **Move to bottom**, and so does the command palette for the
card you're on (**Move board card up**, and its three siblings). Your keyboard place
follows the card each time, and the board says where it landed.

With the mouse, drag the card instead: press it and move, and a copy of it follows the
pointer while a line shows where it will land. Let go and the card takes that place, and
the board says where it landed, as it does from the keyboard. A press that barely moves is
still a click, so opening and selecting cards work as before, and a press on a card in a
selection drags that card alone. Dragging works on the board layout; table and roadmap
views don't drag. {{key:escape}}, a right press, switching to another window or letting go
outside the columns cancels the drag without writing anything, and letting go on the
card's own place changes nothing.

Hold the keys down and the board keeps up: the cards move as fast as you press, and
GitDesktop writes where the card finally rests rather than every step it passed through.
The card holds its new spot until GitHub's answer is known. GitHub sometimes reports a
failure for a move it did make, so while the board is on screen GitDesktop reads it again
before saying anything: a move that landed stays where you put it with no message, and one
GitHub refused goes back, with a message saying why. It goes back with that message too
if no fresh read arrives in time, or straight away once no view on screen can check the
move: you left the board, or switched to a view that hides the card or the one it was
moved after, or one that hasn't loaded yet. If another card on the board is repositioned,
archived, restored or removed before the read, the message comes at once, and the board's
next read from GitHub settles where it sits.

A row that would change nothing is greyed out, and the keyboard says **Already first** or
**Already last** instead. Only cards that aren't archived count toward a column's ends:
the first of them can't go up, and the last can't go down, whatever archived cards sit
beyond it. On a board that's still paging in, **Move to bottom** is greyed with
**(load more first)**, and so is **Move down** on the column's last card: the rest of the
column may be in a page that hasn't arrived, so moving it past the loaded end would be a
guess. The keyboard route says the same in full — **Load more cards to move past the
loaded end**. Under a saved view that
**sorts**, the whole section says **This view orders cards by its sort** — the columns are
drawn in the sort's order there, not the board's own, so **Clear view** (or a view without
a sort) is what brings the project order back. Reordering needs the same write access and
\`project\` scope every other board write does, and waits the same way while another change
to that card, or a **Load more** page, is still finishing.

A drag keeps the same rules. A drop beside archived cards lands above them, where the line
shows it. An archived card doesn't lift, and neither does a card in a view that sorts, one
with another change still finishing, or any card on a board you can't write to: each says
why instead. On a board that's still paging in, a drop at the very end of a column, below
its last card, may need **Load more** first; every other place works.

## Editing, converting, archiving and removing

Below **Move to**, the same menu holds the rows that change what a card is. The last three
ask first, and each prompt says where the card goes:

- **Edit draft…** reopens a **draft** for rewriting: its title, its **Markdown** notes,
  and who it's assigned to — the picker offers this repository's collaborators, and
  changing it replaces the draft's assignees. {{key:mod+enter}} saves from anywhere
  in the dialog, and the card carries the new text as soon as GitHub takes it. Drafts
  only: an issue or a pull request is edited on its own tab.
- **Convert to issue…** turns a **draft** into a real issue in this repository, and swaps
  the card over to it in place — the draft's title and notes become the issue's. The swap
  lands when GitHub answers; until then the card itself dims and the toolbar says what's
  happening beside **View options**. Drafts only: anything else on the board is already an issue or a
  pull request.
- **Archive card…** takes the card out of the columns and leaves it on the project. Turn
  on **View options → Show archived cards** and it's back in front of you, with **Restore
  card** on its own menu (above).
- **Remove from project…** takes the card off this project. For an issue or a pull request
  that unlinks the membership and nothing else — the issue itself is untouched, and you can
  add it back from **Add item**. For a **draft** it's a deletion: a draft lives on this
  project and nowhere else, and the prompt says so.

When a card leaves the columns (any removal, or an archive while archived cards are
hidden), your keyboard place lands on the card that took its slot, or on the board's first
card when that column emptied. When nothing is left to stand on, focus moves to
**Add item** in the toolbar, or to the notice's **Clear view** when this view's filter is
what left the board empty. Archiving with **Show archived cards** on moves nothing: the
card keeps its slot under its new badge, and so do you. A card whose contents you don't
have access to still carries **Remove from project…**, and **Archive card…** or **Restore
card** according to which state it's in, since all of them reach it by its place on the
board rather than by what's inside it; **Show details**, **Edit draft…** and **Convert to
issue…** aren't offered there.

**Edit draft…**, **Convert to issue…**, **Archive card…**, **Restore card** and **Remove
from project…** are each held with their reason on them when your GitHub sign-in can read
projects but not change them, when you don't have write access to the board, and while
another card write or a **Load more** page is still finishing. On an archived card the
first two are held as well (above), while the restore and the removal stay live. **Show
details** is never held: reading a card's dates asks nothing of the board.

## Keyboard

The board is fully keyboard-operable: **↑ / ↓** move through a column, **← / →** step to
the next column at the same height, **Home / End** jump to a column's first or last card,
**Enter** opens the card you're on and {{key:space}} peeks at its details; on Windows and
Linux, {{key:shift+f10}} opens its menu. Hold {{key:alt}} with **↑ / ↓** or **Home / End**
and the card moves instead of the cursor (above); hold {{key:shift}} with the same keys
and the selection extends instead (above), with {{key:escape}} to drop it. Collapsing the
sidebar ({{kbd:toggle-sidebar}}) hands the board its width. {{kbd:go-back}} and
{{kbd:go-forward}} work from a card and from any row in a table layout, section
headers included, unless you rebind one to a key the board uses itself.

GitHub only. Reading a board needs the same \`project\` or \`read:project\` sign-in scope the
Projects picker on issues and pull requests already asks for; with neither, the tab says so
and offers a one-click **Reconnect GitHub…**, which requests \`project\`. Every write here
(adding, moving, reordering, editing a draft, converting, archiving, restoring, removing,
and posting, editing or deleting a status update) needs the full
\`project\` scope, so a \`read:project\` sign-in draws the board with those controls held.`,
};
