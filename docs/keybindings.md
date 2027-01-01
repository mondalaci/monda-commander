# Keybindings

The panes' keys — everything below — are claimed by the window capture handler in
`App.vue`. Two checks run ahead of them and take the keyboard first: an
**expanded terminal** (`Ctrl+O`) owns it outright, and a full-screen **display**
owns `Tab` and `Escape`. While the terminal is collapsed, printable characters go
to the shell and the navigation keys still drive the panes.

## Help

`F1` does not open a manual: it annotates the interface that is actually on
screen. The window dims, and every region a gesture belongs to gets a tooltip
whose pointer aims at it and whose keys and words say what the keyboard and the
pointer do there — the tab strip, the command line or the expanded terminal, the
function key bar, the divider, the pane title's controls, the column headers, the
listing under the cursor, the footer's preview, and whatever mode the pane is in
(quick cd, find results, the thumbnail wall, the column editor, a display). The
active pane gets the full set; the other one says how to make it active. The
file-operations card
is the exception: it describes the pane as a whole rather than one control, so
it has no pointer and floats in the quietest free space instead. The cards are
read from the live state, so a key that cannot do anything where the pane is now
is not offered: an archive is read-only, quick cd has no file operations, and a
document's display offers selection rather than a playhead. `F1` again,
`Escape`, or a click outside the cards puts it away. The title bar's `?` button,
left of the window controls, is the same gesture by pointer.

The settings are also a surface of their own, dropped from the gear left of the
`?`: the palette and the animations switch, without the callouts — the gear is
where a pointer looks for a setting, and it answers with settings rather than
with help. `Escape` or a press elsewhere puts it away.

Either way, the **settings panel** is the one interactive control cluster: the
palette (Light, Dark, or System, which follows the desktop) and **Enable
animations**, which is on by default and, when off, makes every transition, sweep
and mode morph happen at once. `Tab` steps between those controls and wraps at
the ends; `Enter` and `Space` press the focused one; on the help screen the cards
are laid out around the panel rather than under it.

## Panes

`Tab` switches panes, arrows/`Home`/`End`/`PgUp`/`PgDn` move the cursor
(`←`/`→` step the clip being previewed by ten seconds, and `Ctrl+J`/`Ctrl+L` by
a minute back/forward while `Ctrl+H`/`Ctrl+;` step it by ten minutes — all only
while the command line is empty; with anything on it — typed, or put there by
readline itself (Up/Ctrl+P history recall, a completion, a yank), which the
terminal is asked about rather than the keystroke model — or in an open search
box, the arrows are the line's own keys again and the Ctrl steps belong to the
shell, whose `Ctrl+H` is backspace, `Ctrl+L` clear-screen and `Ctrl+J`
accept-line; `Space` pauses or resumes the clip being watched there — the
display's, the footer preview if none is up, or the status bar's audio player —
and with no clip it walks the
folder under the cursor, counting the total up in the row's size column as
subdirectories are traversed, and steps to the next row so a column of folders can
be sized in one pass — or, from the `..` row, sizes every folder in the listing
at once and leaves the cursor where it is, and `Shift+Space` there orders the
listing by size, largest first, an order the pane puts back to what it found when
it moves to another directory; with none of that it stays the shell's
own space — a PDF under the cursor has no playhead, so `←`/`→` and the coarser Ctrl
steps turn it a page instead, `Space` not being claimed by it, and which page it is
on is shown in the footer beside its count; in the display a PDF is a scrollable
document, so a wheel over it scrolls it (across page boundaries) rather than turning
a page, `Ctrl+wheel` — or the wheel with the right button held — magnifies the page
under the pointer instead, a middle-button drag pans it — both ways, since a
magnified page is wider than the box as often as it is taller — and `Alt+W`/`Alt+P`
fit it to the box's width or to a whole page (a fit is a rule rather than a size,
so its percentage is the box's to decide — fit width being 100% by definition),
and `Alt+=`/`Alt+-` step the magnification to the next rung above or below the
percentage shown, which then stays that fraction of the pane however it is resized.
The percentage is the page's width against the pane's — the `%` label says so in
its tooltip — so above 100% the page is wider than the pane and scrolls sideways.
`Alt+R` turns the pages a quarter turn clockwise (`Alt+Shift+R` turns them back),
with the rotation button at the transport's right end; the fit, magnification and
rotation are all remembered across launches, and the transport's fit buttons and
its `-`/percentage/`+` group are the same gestures),

`Enter` descends, or runs a file the user can run in the workspace's own shell —
the green name is a promise, and the shell is where it is kept, shown for as long
as the program runs — or opens anything else with the system default app, except
an image, a video, a PDF or a 3D model, which it displays in the other pane instead
(one there is nothing in the app to render — for a model, a CAD document with no
FreeCAD to mesh it — is opened like any other file), and except an audio file,
which starts or stops in the pane's own status bar instead (it has no picture to
enlarge), and `Escape` takes the sound and the row's mark back to the plain bar
it was before, and except an archive
(a `.zip`, a `.tar.gz`, a `.7z`, …), which it *descends into* as if it were a
directory — the pane title marks it with a chip carrying the archive's name, so
being inside `foo.zip` reads apart from being inside a folder merely named so, and
`..` at the archive's root leaves it for the folder holding it. Entering archives
needs 7z on the machine; without it an archive file is opened like any other — and
a double-click
on a row is the same thing with the mouse (`activate` → `activateRow`),
`Shift+Enter` hands the row to the system default application whatever the app
would have done with it — an image, a video, a PDF or a model that would have been
displayed, a runnable file that would have been started in the shell, an archive that would
have been walked into — while a folder still descends, since there is no default
application to force. On a target with no desktop of ours the file is fetched as
a read-only temporary copy and handed to the local application over the same
connection, with a hairline under the row while it copies; a program is refused,
and the pane says to copy it here first (F5),
`Ctrl+Enter` opens that same media as a full-screen display over the whole window
(a triple-click is the mouse's half of the gesture — on the row in the listing, on
the tile in the wall, both being the file the pointer is over; pressed again it
gives the window back, and `Escape` leaves the mode), and `Ctrl+Alt+Enter` opens
the preview pane in the other pane like `Enter` but also eases the pane being
browsed down to a third of the row, giving the preview the rest (a preview
already up from `Enter` is widened the same way). Leaving the preview eases the
split back to what it was, unless the divider was dragged in the meantime, and
`Ctrl+Alt+0` centers the panes again when the split is off-centre — the
divider's button is the pointer's half of that gesture — also cancelling the
preview's remembered split so leaving the preview keeps the centre,

`F3` opens a regular file read-only in the Monaco viewer, `F4` opens it for
editing with Ctrl+S to save (a directory still descends on `F3`), and a file the
editor cannot show — a binary, or a read that fails — never opens it at all: the
pane says so in its notice, which `Escape` puts away. The editor wraps its lines
by default and `Alt+Z` turns that off (the header's **Wrap** button is the same
gesture by pointer); the choice is the app's for the session, so a file opened
after switching it off opens unwrapped too. A file's changes against HEAD are
not shown until asked for: `Alt+D` (or the header's **Diff** button) turns the
inline diff on and off, and `Alt+S` (or **Side by side**) puts HEAD beside the
working copy instead of interleaving its removed lines — turning side-by-side on
also turns the diff on, and both choices last for the session. The find widget
(`Ctrl+F`) searches both sides of a diff: in the inline view it searches the
shown removed lines as well as the buffer, so a word that only HEAD held is
still found, and in side by side there is one search field covering both the
HEAD and working-copy halves — `Ctrl+F`, `F3`/`Shift+F3` and the next/previous
controls work from either half, highlighting and revealing matches on both
sides. While the find field (or another control in its widget) holds focus,
`Escape` closes only the find widget and returns the keyboard to the editor; a
further `Escape` closes the viewer/editor.

`Shift+F4` edits a symlink itself: the `→ target` beside the row becomes an input
holding the link's raw text, so a relative target stays relative to the link's own
folder and a dangling one may be written on purpose. Enter replaces the link
(atomically, so a failure leaves the old one) and Escape cancels. It is offered
for every symlink row — a link to a folder and a broken one included — and F4 on
such a row still edits the file the link points at; on a row that is not a link
the pane says so in its notice rather than editing anything. Inside an archive the
gesture is absent, since the entries are read-only,

`Insert` marks the current entry and moves down, `*` marks every file in the pane
— or unmarks them when they are all marked, so one key answers both, and only
files either way: a folder is marked by hand when it is wanted, since a key that
swept them up too would drag them into whatever transfer follows. "File" is every
row that is not a folder, so a symlink counts even when it dangles (a broken
`~/.steampath` is a `symlink` row, not a `file` one) while a link *to* a folder
is a folder like any other — claimed only while the command line holds nothing,
since a typed `*` is a glob for the shell,

`+` and `-` open the Select/Unselect group dialog: a shell-pattern mask — `*`
any run of characters, `?` one, `[abc]` a set, everything else itself — matched
against each entry's *name*, with **Files only** (on by default, so a folder is
still marked by hand as `*` leaves it) and **Case sensitive** (on by default, as
a Linux filesystem's names are) deciding which rows the group may touch. The two
keys are one question asked twice, so the dialog opens with the last mask,
selected and ready to be replaced, and marking a group leaves the cursor where
it is rather than walking down the listing as `Insert` does. Both are claimed
only while the command line holds nothing, since a typed `-` is an option for
the shell; the row menu's *Select group…* and *Unselect group…* are the same
gesture by pointer,

a right press marks the row it lands on, on the *release* rather than on the way
down, and leaves the cursor where it was — the right button marks, the left one
is where the cursor goes — while dragging the held right button paints that same
mark across every row it sweeps over, the rows between its own reports filled in
as it goes (holding the left button and dragging instead moves the cursor from
row to row), and that same press *held* still on a row — or `Ctrl+right-click`,
or `F2`, or the keyboard's own menu key — opens the row's menu at the
pointer, the click, the sweep and the hold being told apart by time and by what
the pointer does rather than by a modifier. **Every item in that menu writes the key
that runs it**, and those keys work while the menu is up: `F5` there is the copy,
`Shift+F6` the rename, `Insert` the mark, on the row the menu was opened on, so the
right-hand column is a shortcut list rather than a caption. Where a gesture has no
key of its own — the folder's `.mchide` list and the quick cd bookmarks are written
no other way — the menu gives it a letter to press there: `H` hides the rows (adds
them to `.mchide`), `U` takes them back out, `A` adds the folder to quick cd and `R`
removes it (the same key a quick cd row's own menu writes for the removal),

`Ctrl+O` toggles the terminal, `Ctrl+R` re-lists the active pane,

`Ctrl+G` is the commit gesture, in two steps. On a listing it puts the work tree's
changed entries on the active pane as a commit list — every one of them marked —
where `Insert`, right-click, `*` and `+`/`-` choose what will go in and the footer
counts the marked set. `Alt+T` draws the list as the thumbnail wall as it does any
listing — a changed picture from its own file, a deleted path as its icon — and
`Alt+T` again gives the rows back. A mark set already on the pane narrows the
list to the changes it holds (a marked folder carries everything changed under
it); a selection
with no changed entry says so in the pane's notice instead of opening an empty
list. `Ctrl+G` again (or a click on the title bar's git chip) asks
for the message of what is still marked and commits exactly those paths, pushing
the branch to its upstream when the dialog's box is ticked — a branch with no
upstream, or a detached HEAD, has nothing to push to and says so. `Esc` gives the
listing back with its marks as they were; a commit that *lands* spends them — the
listing comes back unmarked, since the marks were the commit's scope and their
question is answered. The commit list's marks are the staging set, so the file
operations
(`F5`/`F6`/`F8`) and the row menu's copy/move/delete are refused there; the row
menu offers Commit, Mark and View instead, and the pane's preview strip keeps
previewing the row under the cursor. It is a *local* gesture: a pane on a remote
target is browsed and marked but not written to from here. A commit that failed
keeps the dialog open with git's own message in it, so the message can be fixed; a
push that failed *after* the commit landed says so in the pane's notice.
It is a chord rather than a function key because F5–F8 are the file operations and
F9 is the menu bar in every orthodox file manager,

a path git reports as deleted keeps its row until the deletion is committed: the
listing draws it struck through and dimmed — a whole deleted folder as one struck
folder row at its parent — with the status's dot, blank metadata and no preview.
It is not a file any more, so `Enter`, `F3`/`F4`/`Shift+F4`, `Shift+F6` and
`F5`/`F6`/`F8` say so in the pane's notice rather than acting on it, and `Space`
leaves it alone — but it *can* be marked, with `Insert` or the right press, and
that is how `Ctrl+G` is narrowed to that one deletion: the commit list then holds
only the changes picked. In a listing `*` and `+` leave a deleted row out when
they mark (a sweep there is for things to transfer), while `*` and `-` do take the
mark away; in the commit list a deletion is marked and unmarked like any other
change. `F5`/`F6`/`F8` refuse a marked set that holds one rather than copying the
rest and losing it. Its own menu — the right press, `F2` — is the two gestures it
does have: `R` restores it from git, which is local-only and refused while a
conflict is unresolved, and `Ctrl+G` takes the commit list where the deletion is
committed. The commit list draws the same strike on its own deletions,

`Ctrl+T` opens a new terminal — a fresh workspace (two panes at home plus a new
shell) at the right of the tab strip, focused — `Ctrl+W` closes the active one
(the last workspace is never closed), `Ctrl+PageDown`/`Ctrl+PageUp` step to the
next/previous workspace, `Shift+Ctrl+PageDown`/`Shift+Ctrl+PageUp` (or dragging a
tab) move the active workspace right/left in the strip,

`Ctrl+C` copies the *name* of the entry under the cursor to the clipboard, and
`Ctrl+Shift+C` its full path — the file manager's own pair, the second on
Explorer's "Copy as path". It is the panes' own while the panes are in front, and
it is claimed outright there: interrupting is the *terminal's* — `Ctrl+O` expands
it, and a `Ctrl+C` inside the expanded, focused terminal is still readline's own
SIGINT — so a `Ctrl+C` with the panes showing is always the copy, whatever the
command line is doing. A search box keeps the key, since it is a text field with
a selection of its own, and so does a selected PDF page — there `Ctrl+C` copies the
selected *text* (the app puts it on the clipboard itself), the row's own copy
standing aside for it. On such a page a double-click selects a word and a
triple-click the paragraph — and holding the button and dragging adds whole
paragraphs from there, the way they would in any text — rather than enlarging the
display (`Ctrl+Enter` still does that), and a key typed while a page holds the
keyboard is handed to the command line, so selecting text costs nothing afterwards
— the first character typed goes into the shell and returns the keyboard there). On
the `..` row, or below the last one, there is nothing
to copy and it does nothing. Inside an archive the path copy takes the readable
form the pane title shows (`foo.zip/dir/file`), because nothing in there is a
real path,

`Ctrl+U` swaps the two panels (each keeps its cursor, marks and filter) — the
panes change columns in one frame, since the two are reordered in the row rather
than rebuilt, so the exchange is shown as copies of both of them travelling to
the other column, and nothing in a pane stops for it: a display among them goes
on playing as it changes column, and the columns keep the sizes they had, so the
divider does not move. While a document is being edited in its pane, it swaps the
editor and its preview the same way — the ghost carries the editor overlay and
the rendered page, because it is a clone of the whole pane — so the editor moves
to the other side and the rendered document to the one it left,

`Alt+E` builds the active pane's columns: each column's label becomes a picker of
the column types — Name, Size, Modified, Mode, Mode (num), User, Group — beside a
grip and a remove button, and an add button sits in every gap, before each column
and after the last (the first type not already shown is what an add inserts, and
its picker opens at once). The grip drags the column to another place, so a
column can be re-ordered while it is being built; the name column is the one that
cannot be removed. The pane's own edit icon is pinned to the right edge of the
header, appearing on hover and toggling the same mode. The whole mode is the keyboard's
too: the arrows move between the columns (a highlight marks the one the keys act
on, and a click puts the same highlight on a column), `Home`/`End` jump to the
first and last, `Enter` opens the focused column's picker, `Insert` adds a column
after it, `Delete` drops it, and `Alt+Left`/`Alt+Right` re-order it. A type a
column already shows is greyed out in every other picker, since a column is shown
once; `Alt+E`, the icon, or `Escape` leaves the mode,

`Alt+?` opens the Find file dialog — mc's own Find — asking about the active
pane's folder. **File name** is matched as a shell pattern (`*`, `?`, `[abc]`, as
`+`/`-` do), or as a plain substring with **Shell patterns** off;
**Content**, when one is given, is text a regular file must hold, and a folder has
none to hold, so a content search finds files only. **Find recursively** walks the
tree — a link to a folder is a match but not a road the walk takes, and the hide
mode is deliberately not applied, since a search asks what is there rather than
what a listing leaves out. The search runs where the tree is — in main for a local
pane, in the relay for a remote one — and its results **take the active pane's
listing**, arriving in batches as the host finds them, each batch appended in that
order: a search starts unsorted, so the list reads as the walk's own trail rather
than being re-ordered under the cursor with every batch, and the first header click
is what sorts it (later batches are folded in by that order). The title carries the
whole question — `Find: <mask> ⊃ “content” patterns · recursive · case in
<root>` — and, once the walk has ended, the count or state beside it; the × button
(or Escape) gives the listing back. A remote pane's root is prefixed with its host
(`in laci@monda:/home/laci`), since the title has no host chip of its own while it
is the search's question. The rows are
ordinary rows, so the arrows/`PgUp`/`PgDn`/`Home`/`End`, the marks, sorting,
`F3`/`F4`, `F5`/`F6`/`F8`, `Space`'s size walks and the footer preview all work on
them; each row draws its folder dimly after its name. `Enter` — or a double-click
— reveals the row, a file's folder with the file under the cursor and a matched
folder itself, and leaves the results. `Ctrl+R` re-runs the same search;
`Escape` stops a running walk and keeps what it found, and the next `Escape`
gives the listing back. **Start at** is the pane's own location; a typed `~` is
home, and a path that is neither absolute nor `~` is taken from the pane's folder.
Searching inside an archive is not supported yet, which the dialog says rather
than starting. The dialog's options carry midnight commander's idiom — an
underlined letter, pressed with `Alt`: `Alt+P` Shell patterns, `Alt+C` Case
sensitive and `Alt+R` Find recursively. No field, checkbox or button needs Tab:
the up/down arrows move through every control — the three fields, the three
checkboxes, then Close and Find — wrapping at the ends, and `Alt+C` is the Case
checkbox while the dialog is open rather than the pane's quick cd behind it.
Find and Close carry no mnemonic: `Enter` and `Escape` already do what they do.
The mask, content and options are
remembered for the session, while the start follows the pane. A running walk says
where it is in a status row above the rows — the folders listed, files looked at
and matches found, the folder being walked and the elapsed time, with a travelling
line along the row's bottom edge — while the title is left to the question and
shows the final count once the walk ends,

`Alt+T` cycles the active pane's view — the detail listing, a wall of thumbnails,
and back to the listing. The mode is the pane's own, like its sort and its
columns: it changes how the rows are drawn and nothing about which rows they are,
so the cursor, the marks, the transfers, the search and the row menu all go on
working. The wall draws each entry from its own picture where one can be had — an
image shrunk to a tile, a frame of a clip, a PDF's first page — and from its type
icon otherwise (a folder, a text file, a clip with no ffmpeg, and a remote pane's
pictures, clips and PDFs, whose resize and page raster are local; a remote model's
bytes are read through its target, so it turns). The pane title bar's own button is
the same gesture by
pointer. While the wall is up the header is hidden (there are no columns to head)
and the arrows move the cursor by a cell: `←`/`→` step one entry and `↑`/`↓` a
whole row, rather than the clip's ten-second seek they are in the listing — the
clip's own seek stays with the display, the footer's transport and the coarser
Ctrl steps. `Ctrl+=` and `Ctrl+-` make the tiles larger or smaller and `Ctrl+0`
puts them back at their ordinary size: a few rungs of a ladder, animated, the model
tiles growing with their boxes (Ctrl being the chord every application uses for
zoom — a PDF *page*'s own fit and magnification stay on Alt+W/Alt+P/Alt+=/Alt+-).
The pane title bar's view button is the same gesture by wheel: while the wall is
up, a wheel up over it grows the tiles as `Ctrl+=` does and a wheel down shrinks
them as `Ctrl+-`.
`Alt+E` in the wall brings the listing back and opens the column
editor, since the columns it builds are the listing's,

`Alt+M` drops the mounted filesystems from the active pane's occupancy chip —
every mount a user can browse, with the same bar and reading the chip carries, the
mount the pane is on marked `current`, and what each is and where it comes from
under its path; picking one moves that pane there. It is the keyboard's half of a
click on the chip: the menu opens under it engaged, the arrows and `Home`/`End`
move, `Enter` goes, and `Escape` (or `Alt+M` again) puts it away. It is claimed
with the panes' own keys, so a real terminal keeps its `Alt+M`; a pane whose chip
is not drawn — no filesystem reading for where it is — has nothing to drop,

`Alt+C` puts the quick cd directories in the pane in place of its listing — a list
of bookmarked folders, one path per row, with an incremental search opened with it
so the folders can be filtered by typing. The pane title bar's star button is the
same gesture by pointer: it toggles the mode, and, unlike the header's own controls,
it is still there while the mode is on, so it is also the way back. The
arrows/`PgUp`/`PgDn`/`Home`/`End`
move through what the filter leaves and `Enter` goes to it (the pane leaves the
list and loads that directory); `Left`/`Right` edit the query. The row menu is how
the list is built: on a folder row it offers `Add to quick cd` (and `Add this
folder to quick cd` on any other row, naming the pane's own folder), while on a row
*of the list* it offers `Move up`/`Move down` (`Alt+Up`/`Alt+Down`) and `Remove
from quick cd`, and a row can be dragged into another place, a line between two
rows showing the gap it will land in. The list keeps the order you put it in — it
is never sorted, so those moves and that drag are how a folder is placed — and is
one for the whole app, remembered
between launches; an empty one says so in the pane's notice.
`Escape` (or `Alt+C` again) gives the listing back exactly as it was, and `Tab`
still switches panes,

`Alt+S` starts an incremental search, `Alt+Enter` pastes the cursor entry's name
onto the command line followed by a space and `Alt+A` the directory holding it,
closed with a separator — the folder rather than the entry's own path, since the
line is where a command is typed and the folder is what one is handed, and closed
because that is how the shell reads a path as a folder it can go on completing
inside (both shell-quoted when they contain anything the shell would act on, so a
space or a `$` arrives as part of the one argument, and both typed into the shell's
own line
so its echo and history see a real command line),

`Alt+P` and `Alt+N` replace the command line with the previous or next command
from the shell's history — readline's own `Ctrl+P`/`Ctrl+N` history walk, since
the collapsed strip gives `↑`/`↓` to the listing. A displayed PDF keeps `Alt+P`
for fitting the page to the box, a running program owns the line and the keys
leave it alone, and the expanded terminal keeps its own Alt chords,

`Alt+O` points the *other* pane at what the cursor is on — a directory entry
loads that directory there (the `..` row loads the parent), and a file loads the
folder holding it, which is the pane's own — and then steps the cursor on, so a
column of folders can be walked into the other pane one key at a time. The pane
being browsed is not left; only the other one moves. It is midnight commander's
PanelOtherCd, and mc running in the expanded terminal keeps its own,

`Alt+H` points *this* pane at another host — the list a new tab opens with,
choosing that pane's target instead of the tab's — so a local folder and a host's
can be compared side by side. The tab keeps its host and its shell. It is a
select, not a dialog: the list drops from the widget the gesture came from — the
pane title bar's own host chip, or the tab strip's `+` for a new tab — with a
pointer aimed at that widget, its search field already focused, and a host that
is not saved yet can be typed there. The chip draws the pane's host, dimmed while
that is the tab's host and bright when it is not. A pane on another host runs no
commands: `Enter` on a runnable file there says so rather than typing its
path into a shell on the wrong machine, `Alt+O` refuses the same way, and the
panel ↔ shell `cd` sync keeps to the pane that shares the shell. `F5` and `F6`
between two hosts still copy and move — the app carries the bytes across, with
the same progress dialog, collision question and `Esc` stop — but a move there
is a copy followed by the removal of what was copied,

`Alt+.` switches the hide mode off and on — a `.mchide` file in a folder lists
entries for it to leave out, and the mode is one remembered state for the whole
app, so the gesture is the panes' rather than the shell's: in a real terminal
`Alt+.` stays readline's yank-last-arg, as `Alt+S`, `Alt+A`, `Alt+Enter`,
`Ctrl+R` and `F2` stay the program's there too —

`F5` copies the marked entries (or the cursor row) into the other pane, `F6`
moves them there (both take a destination field naming a directory to act into,
but for a single entry a path that is not a directory is the entry's new name —
so `blah` -> `blah2` renames or copies to `blah2`, rather than making a `blah2`
folder and putting `blah` inside it, a trailing separator, `blah2/`, asks for a
folder instead, and a `*` in the name is a mask for each entry's own name — so
`*.backup` copies `report.pdf` to `report.pdf.backup`, and a set of marked
entries is renamed that way in one gesture), `Shift+F6` renames the cursor row in
place, `F7` makes a
directory in the pane being browsed — a dialog takes the name, which is a folder
name or a path, relative to that pane or absolute, and the cursor lands on the
new folder — and `F8` deletes them after confirmation, leaving the cursor on the
row just before the one that went (the `..` row when that was the first entry). A
leading `~` in a path field a dialog offers — the transfer destination, the extract
destination or F7's name — expands to the acting target's home directory (`~/out`
is `out` under it, and `~` alone is the home itself), just as it does in Find
file's Start at; `~user` is left as typed, since only the running user's home is
known. A
file removed from under the cursor some other way — another program, a command at
the prompt, the other pane — lands it on the closest row before it all the same.

`F5`/`F6`/`F8` do not dismiss their dialog on confirm: an operation that runs long
enough keeps it up as the progress. The whole job sits at the top — a `Total` bar
whose two ends carry the file count and the bytes, with its percentage and the
remaining time beside it — and the files it is made of are a stack of thick bars
beneath it, each with its path and size written on it, appended as the files start
and scrolled to the newest. The dialog's top right names the two steps, `1 Measure`
and the operation's own second step (`2 Copy`, `2 Move`, …) as two chips with a
neutral arrow between them; a highlight pill slides under the arrow, growing or
shrinking to the active chip's width while its tint turns from the phase's orange to
blue. While the source is still being weighed there is no
total to draw, so the dialog shows the ghost in its place: the files the walk has
found so far, and how many it has found — the same label/readout/right-reading row
the copy's `Total` uses (`Found … 107,056 files/s`), its band in the measuring orange
and the found files on a faint orange tint, an accumulating, scrollable log —
because a total does not exist until the walk ends. The measuring
ghost rows are being compared with a development chord, `Ctrl+Shift+M` (chips,
outline, rail, filled), the elapsed line naming the choice for a moment. A delete
draws no file bars, each unlink being a single step. `Escape`
closes the dialog, as it closes every dialog in the app: a transfer that has
already finished it dismisses, and a running one it stops — a
job whose dialog is gone has nowhere left to be shown. A transfer that cannot be
interrupted (a relay answers a copy in one piece) is parked instead, since there
is nothing to stop. The `Cancel` button carries that stop, `Esc`, and it takes
back the entry a copy was half through (a delete has nothing to take back, so it
stops where it is). `Ctrl+B` — the `Background` button's chip — parks a running
dialog in the title bar as a pill beside the window buttons, where the operation
keeps running; clicking the pill brings the dialog back. With no dialog
in front, `Ctrl+B` jumps the keyboard to the parked pills: the first takes focus,
`←`/`→` (and `↑`/`↓`, `Home`/`End`) move between them, and `Enter` restores the
focused one exactly as clicking it does, with `Escape` coming back to the panes —
a real terminal keeps its own `Ctrl+B`, readline's backward-char, as it keeps
`Ctrl+R` and `Ctrl+G`.

A name the transfer would clobber stops it and asks in its own dialog, over the
progress one: **Overwrite / Overwrite All / Skip / Skip All / Cancel** (**Merge** in
place of Overwrite when it is a folder), the set mc, Total Commander and Double
Commander share. The arrows move between those buttons (wrapping, `Home`/`End` to
the ends), `Enter` activates the focused one — `Skip` holds the focus to begin
with, so a stray `Enter` replaces nothing — and `Escape` cancels the whole
transfer. The answer already made is remembered for the rest of it by the
`… All` buttons. The dialog appears the instant the operation is confirmed and is
gone the instant it is over — nothing lingers, so an instantaneous delete is
instantaneous.

`Escape` stops a sound playing in either pane's status bar and puts its row back
as it was before `Enter` was pressed — the plain bar, not a paused one — and then
stops the size walks: a folder walk is the other thing still working in the
background, so both are taken back before the pane's notice is dismissed.

`Backspace` never navigates: it belongs to the shell's line editor (or the search
box), so the `..` row is the way up.

## Which layer owns a key

The bottom strip is the active workspace's shell itself: the same xterm,
collapsed to a single visible line, so the prompt, font and echo are the shell's
own rather than a look-alike widget. While the active pane is inside an archive the
strip is **disabled** — the prompt stays visible under a light scrim, a centred note
says it is unavailable, and it takes no input — since a shell cannot be inside an
archive; the panes keep the keyboard instead. `Ctrl+O` expands it into the full terminal, which then owns the keyboard outright — and *outright* is the word: what
`onKeydown` claims below that check is gestures for a *pane* (its listing, the
row under its cursor, the mode it is in), which an expanded terminal has left no
room to be seen in, so they are all handed to whatever is running in it.

Midnight commander is what makes that matter, since the gesture and the program
want the same key: `Alt+S` (Search), `Alt+A` (PutCurrentPath), `Alt+Enter`
(PutCurrentSelected), `Alt+O` (PanelOtherCd), `Alt+T` (ChangeListingFormat),
`Alt+?` (Find file), `Ctrl+R` (Reread) and `Alt+.`
(ShowHidden) are pane
gestures of ours *and* of mc's, and a plain shell's readline has `Ctrl+R`,
`Alt+.`, `Alt+T` (transpose-words), `Alt+C` (capitalize-word) and `Ctrl+G`
(abort) of its own.
Above that line is only the
app's own chrome — the overlays,
`F1`, `Ctrl+O`, the tab keys, and the `Escape` of a display that covers the whole
window.

While it is collapsed, printable characters go to the shell and navigation keys
still drive the panels; `Enter` runs the typed line, or activates the panel entry
when the line is empty. `Backspace` is left alone so it edits the line, and
reaching the parent is the `..` row's job.

## The function key bar

The command row under the command line is the orthodox **function key bar** — mc's
key bar, the Total Commander family's F-key row — and it writes the panes' own
function keys, one slot each: `F1` Help, `F2` Menu, `F3` View, `F4` Edit, `F5`
Copy, `F6` Move, `F7` Mkdir and `F8` Delete. A slot is the key rather than a
second table of gestures: clicking one dispatches that key, so it does what the
key would wherever the pane is now — a dialog in front swallows it, the pane's own
refusal answers it inside an archive, and a copy there is still an extraction. The
row stops at `F8` because the family's `F9` is a menu bar and `F10` is quit, and
neither exists here; the app's own chords (`Alt+…`, `Ctrl+G`) are not slots, and
`F1`'s help annotates them.

The chevron at the row's right end hides and shows it, and the choice is
remembered across launches. Hidden, the row is gone and the chevron stays over the
command line's right end, one click from bringing it back. The row is not drawn
while the terminal is expanded (`Ctrl+O`), since the keys there are the program's,
and the file picker has none of its own: its command line is there, but no
function-key row sits beneath it.

## The file picker

The dialog another application asked Commander to show is a window of its own, and
its keys are the listing's plus its command line's: `↑`/`↓`, `Home`/`End` and
`PgUp`/`PgDn` move the cursor, `Enter` descends into a folder or answers with the
file under the cursor, and `Escape` cancels. A double-click is `Enter`. `Backspace`
is not a way up — Commander has no such gesture, and the key belongs to whatever
text field has focus — so the `..` row is the parent, exactly as it is in a pane.
`Alt+S` opens the incremental search over the listing: its field takes the
keyboard, typing filters the rows, and `Escape` closes the search before it closes
the dialog. `Alt+T` switches between the listing and the thumbnail wall; in the
wall the arrows follow the grid (`↑`/`↓` a row, `←`/`→` a cell) and
`Ctrl+=`/`Ctrl+-`/`Ctrl+0` size the tiles. `Alt+C` puts the quick cd bookmarks in
the pane's rows, where `Enter` goes to one and `Escape` comes back to the listing.
`Alt+.` toggles the app-wide hide mode. `Alt+O` answers an open (or choose-folder)
dialog from anywhere in it, the accept button's chord — for a directory request, a
marked set or a `save-files` request, where `Enter` from a row would descend or
has no single meaning; a save dialog answers with `Ctrl+S` instead. `Alt+M` drops
the mounted filesystems from the occupancy chip, anchored to the chip's own box:
`↑`/`↓` move, `Enter` goes, and `Escape` (or `Alt+M` again) puts it away, exactly
as it does in a pane. All of them are the pane's own gestures, claimed while the
command line is collapsed and the terminal is not expanded.

The dialog's file operations are the pane's too, and work from the save dialog's
name field as readily as from the listing: `F5` copies and `F6` moves the marked
entries (or the cursor's row) through the same destination question the workspace
shows — the dialog has no other pane, so its field starts at the dialog's own
folder, editable to wherever the entries should go — `Shift+F6` renames the cursor
row in place, `F7` creates a directory (the name dialog, the cursor landing on the
new folder), `F8` deletes them after confirmation, and `Shift+F4` edits a symlink's
target in place (`F5` inside an archive extracts the selection to that archive's
default folder instead). `F3` descends into the folder under the cursor (or the
`..` row) just as `Enter` does; the dialog has no viewer, so it does nothing on a
file row. `Insert` marks the cursor row and steps down, `*` marks or
unmarks every file, and `+`/`-` open the group mask dialog; the marks are what
`F5`/`F6`/`F8` act on. The transfer dialog, its progress, collision question, `Esc`
stop and background pill in the dialog's header are the workspace's own. File
operations are claimed while the command line is collapsed and the terminal is not
expanded, and quick cd — bookmarked places rather than files — offers none of them.

The dialog also has the app's **command line** under the pane, directly above the
footer: a real shell, focused by default (a save dialog puts the keyboard in its
name field instead) and kept in sync with the pane's folder both ways. Typing
reaches the shell while the listing's keys still drive the pane as long as the
line is empty; a typed line, a recalled history entry or a completion keeps its
own arrows, `Home`/`End`, `PgUp`/`PgDn` and `Enter`, and `Escape` clears the line
before it closes anything. `Ctrl+O` expands the terminal for a running program and
collapses it again. A command that changes the folder moves the pane, one that
finishes re-lists it, and a failed `cd` is said in the pane's notice.

A dialog that saves a file asks for its name as well: the footer's field is focused
at open, its filename part selected (the extension is kept), and typing replaces
the stem. There `Enter`
answers with what the field says, `Escape` cancels, `↓` leaves the field for the
listing (the arrows then move the cursor again), and `Tab` reaches the footer's
buttons. Entering a file row fills the field with its name rather than answering —
a save lands on the name, and saving over an existing file is a `Replace` question
the dialog asks before anything is written. `Ctrl+S` answers from anywhere in the
dialog — the field, the listing, a focused button — and the accept button's hover
text names the key, so a save never depends on where the keyboard happens to be.
`Alt+N` puts the keyboard back in the field and selects the filename part, so `↓` out of it
is not a one-way trip; the field's hover text names that key too. A save-files
request names no file: its names are the application's, and only the folder is
chosen.

When the asking application sent file-type filters, the bar above the footer
offers them in a **File type** field (`All files` included). `Alt+F` opens it
from anywhere in the dialog; a click, `Enter`/`Space` or `↑`/`↓` on the focused
field does the same, and a printable key on it opens the field with that
character already in its incremental search. The field drops a multi-column
panel of formats with a search box: typing narrows the options as it goes,
arrows move through the grid (`←`/`→` a column, `↑`/`↓` a row), `Tab`/`Shift+Tab`
step one option, `Home`/`End` go to the ends, `Enter` chooses the active one, and
`Escape` closes the panel before cancelling the dialog. `Alt+F` inside the open
panel returns to its search. Choosing another type filters the listing's files
to that type's globs; folders and `..` remain, and in a save dialog the name's
extension follows the chosen type (`*.step` swaps `.3mf` for `.step`). The
chosen type is what the answer reports to the asking application.

The picker's pane and its command line are always this machine's: the application
that asked can only open a local file, so there is no host switch and no second
pane. `docs/design.md`, "The file picker", has the reasoning.
