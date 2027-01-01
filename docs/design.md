# Design notes

Why the code is the way it is: the reasoning behind decisions that are easy to
undo by accident. `AGENTS.md` carries the rules themselves; this file carries the
justification, so a change that looks harmless can be checked against what it
would break. Loaded on demand.

## Window and shell

### The remembered window geometry

`src/main/windowState.ts` keeps the window's size, position and maximized flag in
`userData/window-state.json`. Only the *normal* bounds are stored (a maximized
window's own bounds are the screen), written on a debounce so a drag is one save
rather than one per frame, and restored only if the display it was on is still
attached — a window placed on a coordinate no display covers cannot be reached,
so its position is dropped and its size clamped to the display it lands on.

### The frameless window

The window is frameless (`frame: false`), so the OS decoration is replaced by
`TitleBar.vue` (a single 32px row that holds the logo, the workspace tabs and the
window controls; clicking the active tab toggles its terminal). Moving the window
depends on `-webkit-app-region`: the header is `drag-region` and interactive
children must be `no-drag`, otherwise a new control silently swallows clicks.
Both are `@utility` rules in `main.css`. Window controls go through
`window.mc.win`; main broadcasts `window:maximized-change` so the maximize/restore
icon stays in sync. Double-clicking the bar toggles maximize, and it must key off
`button` targets, not `no-drag` ones: the tab strip is a `no-drag` `flex-1`
child, so a `.no-drag` test would swallow every double-click on the bar's empty
middle (only the small logo/drag area would respond).

### The workspace stack

The app is a stack of workspaces — one tab each, shown in the title bar. A
workspace owns its own pair of file panes and its own shell — except on an ssh
target, where the shell is one per ssh host and shared between tabs (see "One
shell per ssh host") — so switching tabs switches sessions; only the active
workspace is rendered, and a tab that comes back replays its session buffer (see
`useWorkspace.ts`).

### The shell outlives its view

`TerminalPane` must not kill the shell on unmount — main reaps local sessions when
the window goes away, and a workspace ends its own session only through
`shell.dispose()` when its tab is closed, and then only for a local shell (a relay
shell is detached, not ended). Killing it on unmount let any remount
(a Vue HMR update, a workspace switch, a reload) race a fresh spawn and take the
*new* shell down with it. For the same reason `attachTerminal` does not drain the
output buffer: a view that attaches later replays the session so far. A workspace
object (`createWorkspace`) survives tab switches, so its shell's `startPromise`,
buffer and cwd are preserved and remounting the view re-attaches rather than
respawns.

#### The replay is parsed with the input side held

A terminal answers what it parses: a device-attribute query, a cursor-position
question, a colour request are all answered by emitting the answer on the same
`onData` a keystroke arrives on, which is wired to the pty. Live, that is the
reply a program is waiting for. Replayed, it is the answer to a question a program
asked once, long ago, and the shell reads it as typing — so every workspace switch
replayed its history, re-answered those queries, and typed `1;2c0;276;0c` onto the
command line (the reply to `CSI c` and `CSI > c`), where it also pushed the line
the `cd` sync and the prompt capture read out of agreement with the screen.

So `TerminalPane` parses the replay with `replaying` set and releases it on the
write's own callback: after the history's last byte, and before the next write is
parsed, because live output is appended behind it. Nothing current is refused, and
the replay's device answers never reach the pty. A history replay is a *drawing*
of what happened, not a conversation — a server-side grid model would sidestep the
whole class (see "A drop is a reconnect, not an error", byte replay's other
limit), and this is the same replay done honestly within what bytes can promise.

### The collapsed strip is the shell, so its input line is state we model

`shell.inputLine` (one per workspace) is fed from xterm's `onData`. It decides
whether `Enter` runs the line or activates the panel entry, and it stops the cwd
sync from injecting a `cd` into a half-typed command.

The model only sees what was *typed*, and readline also draws the line itself: a
history entry recalled with Up or Ctrl+P, a Tab completion, a Ctrl+Y yank are put
there without a byte reaching `onData`, so the model reads empty while the line
is full. Emptiness has consequences beyond `Enter` — it is what hands the arrows
to the clip (`seekPreview`) instead of the line — so the panes' keys take the
terminal's word for it as well: `TerminalPane.lineHasContent()` remembers where
the cursor rests while the shell reports it is waiting at a prompt (that spot is
the prompt's end), and calls the line occupied once the cursor is anywhere else.
The spot is re-read from every parsed write, not only from the idle transition,
because the panel → shell `cd` sync is a **builtin**: it never leaves the shell's
process group, so `pty:state` never reports a busy spell and the transition that
a `cd` typed into the shell would produce never comes, while the prompt it prints
(a new cwd, so a new length and possibly a new row) has still moved the spot. A
key-driven readline redraw — the exact thing that must read as occupied — is held
off, so it does not overwrite the spot with the end of the recalled line.
The remembered spot can go stale and read an empty line as occupied, which only
costs the clip scrub; the reverse — an occupied line read as empty — would send
the arrows away from the text, which is the one thing that must not happen.
(`shell.inputLine`, unfixed, still gates the cwd sync, so the sync can still
append to a line recalled from history.)

`Alt+P` and `Alt+N` give the collapsed strip that history walk without taking
`↑`/`↓` from the listing: they send readline's `Ctrl+P`/`Ctrl+N` through xterm
(`TerminalPane.recallHistory`), so the previous/next command arrives as a
readline redraw and the line-edit guard keeps the prompt spot where it was. A
displayed PDF keeps `Alt+P` for its page fit above the history keys.

### Panel → shell cwd sync

The panel and the shell keep their cwd in sync in both directions, which is why
it needs a guard: the shell's cwd is *polled* (300ms), so a read can be stale for
a moment after we inject a `cd`. `pendingPush` in `useWorkspace.ts` marks the path
we asked for so those stale reads are ignored rather than bouncing the panel back.
The injection is also gated on `pty:state` reporting the shell is at a prompt —
writing mid-command feeds the text to whatever is running.

The sync types a real `cd` into a real prompt, so the shell echoes it and the
strip fills with commands the user never issued. The injected line carries a
trailing `printf '\033[1A\033[2K'` that walks back over the echo and clears it,
so only the new prompt shows. `&&` keeps a failed `cd` visible as an error.
Gating on an empty input line is what stops the injection from being appended to
a half-typed command. Erasing the echo is only half of it, because readline added
the line to the **history list** before running it, so Up offered the sync as if
the user had typed it: the line ends by deleting the entry it just became
(`history -d "$HISTCMD"`, guarded on `$BASH_VERSION` so a non-bash `$SHELL` is
not handed a command that errors). It must *not* be prefixed with a space: a space
is the usual request to forget a line, but `HISTCONTROL=ignorespace` drops it
before it is ever numbered, so `$HISTCMD` would still name the user's previous
command and the delete would take that one. Started at column 0 the entry is
always ours — and if a shell drops the line anyway (`ignoredups` on a repeat) the
worst it can reach is an earlier copy of this same line.

This erase only works while the terminal has a row to spare: a **one-row**
terminal scrolls on every newline, so the echoed `cd` leaves the viewport for the
scrollback before the `printf` runs, and `Ctrl+O` then shows a transcript of them.
`refit()` in `TerminalPane` therefore clamps the terminal to at least two rows,
and the collapsed strip clips the spare row away rather than showing it. What is
visible must be the row the **cursor** is on, not the top of the buffer: the strip
is the command line, so `applyStripViewport()` measures a row's height, sizes the
host's content box to exactly that, and shifts the terminal up so the cursor's row
lands inside it. Leaving the terminal at the top instead showed the row *above*
the cursor — after `ls`, the last output line rather than the prompt sitting under
it. The clip must be the row exactly, so the host carries no vertical padding:
`overflow: hidden` clips at the **padding box**, and with the `py-1` the strip
used to have, the translated row above the cursor painted its descender tips into
the top padding — a stray pixel of the previous line under the strip's border,
visible only when that line had a `p`/`y`/`g`/`q` or an underscore low enough to
reach it. The gutter above and below is the host's margin (`my-1`), which lies
outside the clip edge, so the height written there is one row on its own.

### A `cd` that did not take is said in the pane

The command line is the real shell, so a `cd` typed at it runs in the shell and
the shell's complaint about a path it cannot enter is printed to the pty. The
collapsed strip shows the row the **cursor** is on, which after a failed command
is the fresh prompt — so the error sits one row above it, in the clip's
scrollback, and the only way to see it is `Ctrl+O`. That is the whole reason the
pane says it instead: the gesture was made in the pane, and the pane is where the
user is looking.

Three things have to be true to say it without lying. First, the app has to know
a *directory change* was asked for: the submitted line is read off
`shell.lastCommand`, which is the model's line (`noteInput`), so only what was
typed is seen — a command readline drew itself (a history recall, a completion)
reaches the shell without a byte passing through `onData` and is not captured.
Second, it has to know the change did not take: `useWorkspace` remembers the
shell's cwd when the command was submitted and compares it once the command has
settled (`shell.cwd` is re-polled in `settleCommand` before `finishCommand`, so
the comparison is against a fresh read). Third — and this is what keeps `cd .`
from reading as a failure — it has to know the target is not a directory the
shell could have entered: "the cwd did not change" is also what a `cd` naming the
directory the shell is already in looks like. The target is resolved against the
submitted cwd (`lib/directoryChange.ts`) and asked of the filesystem, and only a
`list` that fails is reported, in the shell's own words.

The reading of the line is deliberately conservative. Only a plain path is
judged: a `~user`, a `$VAR`, a glob, an escape, a brace — anything the *shell*
resolves — is left to the shell, because the app resolving it wrongly would mean
a failure reported for a `cd` that worked. A change naming no path at all (a bare
`cd`, `cd -`) is likewise the shell's to judge, since whether it worked is not
something the target can be checked for.

The notice is set on the pane *after* the re-lists the end of a command triggers,
not before: a `refresh` clears a stale `state.error` on its way through, and the
re-list is asynchronous, so setting the notice first would let that clear land
after it and wipe the message. `refreshPanelsAtShellCwd` was made to hand back
the promises it starts for exactly this ordering.

### `pty:state` is Linux-only

It reads `/proc/<pid>/cwd` for the cwd and `tpgid` in `/proc/<pid>/stat` to tell
whether the shell is at a prompt. A shell that a multiplexer owns is asked of the
multiplexer instead (see "The shell announces its state"), which is as Linux-only
as the rest: tmux is found by the sockets in the user's socket directory and the
client by the tty in `/proc`. Elsewhere it reports `idle: false`, which disables
injection rather than guessing. That same answer is reported as `mux`, and it
changes what `idle` means: for a multiplexer's client, `idle` is the *pane's*
shell's foreground group, which is the command line on show (see below).

### The strip shows one thing: whether the command line is busy

The app does not try to name what is running. Busy is the reading that both
sources can give honestly: `!shell.idle` (a child owns the terminal's foreground
process group) **or** xterm's active buffer being the alternate one (a
full-screen program).

A multiplexer's client is the exception, and it needs the flag it already has.
A host's login file commonly runs `tmux attach`, so the pty's child is bash and
the client is *its* child, sharing bash's process group (job control is off
before a login file runs) — `idle` says "at a prompt" for ever, and the client
keeps the alternate screen up for its whole life, so the screen half says busy
even though the command line on show is the tmux pane's own shell. The strip
would be orange for ever on such a host. `PtyStateSnapshot.mux` — the same answer
the panel follows the pane's directory by, asked of the multiplexer itself — says
the child is a client, and the state is then read from **the pane** instead of
the client: `pane_current_path` for the directory (as before), and the pane's own
shell (`pane_pid`) for the prompt question, because the pane's pty is the
terminal the user is typing into. `tpgid` on that shell is the pane's prompt test
exactly as it is a plain shell's: at a prompt the pane's shell owns its
foreground group, and a command in the pane takes it — tmux itself is not in the
way. So the strip keeps its meaning inside a multiplexer; what `mux` silences is
only the *client's* alternate screen, which is tmux's UI and not a program
holding the command line.

`TerminalPane` derives that boolean itself — only the renderer knows the
alternate screen, and only main's `/proc` read knows the foreground group — and
draws it as an orange rule (`--color-warning`) one pixel below the panes' outline,
just above the command line. The rule is 2px and absolutely positioned, so it
never takes a row, never covers the command line, and never changes the pty's
geometry. It fades in as the program takes the terminal and out when the prompt
comes back (`styles/terminal-busy.css`): a quick opacity rather than a width or a
movement, so nothing re-lays out and nothing sweeps across the window. It is
hidden when the terminal is expanded, because the panes are hidden then too and
the bar exists to warn from outside the terminal.

## Directory listing

### A pane's directory is watched, not polled

`useDirectory` subscribes to `fs:changed` for its current `state.path` and
re-lists on a match, so files made by another program appear on their own. Main
refcounts watchers per webContents id, *not* per directory: both panes can show
one directory, and a plain Set would close the shared watcher when the first of
them navigated away. Notifications are debounced (200ms trailing edge, but never
later than 750ms after a burst's first event) because one action (a recursive
copy, an editor's write/rename) emits a burst of inotify events — and a pure
trailing debounce never fires while events keep arriving, which is exactly a
download streaming a `.crdownload` file, so the pane stayed frozen until it
finished.

### A refresh highlights what changed

`useDirectory` diffs each re-list and marks entries that are new or whose
size/mtime/kind changed into `fresh`; `FilePanel` puts `flash-row` on those rows,
which runs the looping `flash-sweep` animation in `styles/flash.css`. The clear
timer is re-armed by every refresh, so a one-off change sweeps exactly once while
a file still being written (a download) keeps sweeping until a full cycle passes
with no change. The gradient holds two peaks and never reaches zero alpha and
scrolls one period per cycle — a single band with a blank tail leaves a dead beat
between passes, which reads as the animation stalling. A batch over 150 entries is
skipped so a big copy or checkout cannot animate hundreds of rows.

### The cursor follows its entry, and otherwise the row before it

A re-list keeps the cursor where it was by matching the entry's path, so an
unrelated change — a file appearing in the folder — does not move it. When that
entry is *gone* (deleted by another program, by a command at the prompt, by the
other pane's `F8`, or by this pane's own), the cursor settles on the row closest
**before** where it was rather than falling to the top of the listing: the nearest
surviving predecessor in the order the user was looking at, falling forward only
when nothing before it remains. `resolveAnchor` in `refresh` is the one place this
rule lives, so `F8` carries no cursor logic of its own — the rows it deleted are
simply absent from the listing the re-list reads back. Both listings that walk
hands in are the *visible* ones (`filteredRows`), so a filter is respected: an
active query cannot strand the cursor on a row it is hiding. `focusPath` still
wins where the caller knows where the entry went — an in-place rename, a
same-directory move, a fresh folder.

### Only changes made behind the app's back sweep — and the file it is still writing

A copy, move or `mkdir` the user asked for must not animate its own *result*: the
watcher reports those changes exactly like an external writer would, so the app
marks the panes involved as making the change themselves (`beginSelfChange` /
`endSelfChange` in `useDirectory`). While the operation runs, `markFresh` still
records what changed but sweeps nothing on a path's *first* sighting during it — a
copied small file, or the folder `mkdir` just made, stays quiet — and
`endSelfChange` starts a 1000ms tail (enough to cover the watcher's debounce) so
neither the operation's own re-list nor the watcher's delayed notification for it
ever flashes. What it *does* sweep is a path that changed on the *previous*
re-list too: a large file being copied keeps growing across the watcher's
re-lists, so its row sweeps for as long as the copy does. Only that second
sighting earns a sweep, so a copy of many small files — each seen once, whole —
flashes nothing; and because the swept set is *replaced* on every re-list rather
than added to (`pendingFresh` is the last diff, `liveFresh` what is sweeping), a
long copy lights the one file it is writing now rather than every file it has
already finished — the batch would otherwise pulse together, each row's 1.6s
window re-armed by the next file's. `endSelfChange` drops the last file and starts
the tail. `App.vue` wraps the F5/F6 transfer on both panes (the target always
gains entries, the source too when the destination is a relative path). A command
typed at the prompt is deliberately not muted: the shell is a program writing
behind the pane's back, exactly like another terminal, so whatever it creates or
rewrites — a quick `touch`, or a download it started, which keeps sweeping through
the watcher while it grows — sweeps on the post-command re-list. A download in
another directory, or one that starts after the tail, still sweeps; so does
`Ctrl+R`.

### The row list must contain only entries, and the notice travels

The pane's row list must contain only entries. A status message rendered as a
sibling `<li>` shifts every index, which silently breaks cursor scrolling and page
jumps; `FilePanel` renders that notice as a sibling of the `<ul>`.

That notice *travels* (`styles/notice.css`): it descends into place, and ascends
back out when Escape puts it away — the gesture reads as taking the message away
rather than as the message vanishing. It moves inside a window of its own height,
an `overflow: hidden` box, and **the window's height is animated with it**: the
window is a `0fr → 1fr` grid row, so the listing below is pushed down by the same
motion the message arrives with rather than being shoved down the instant the notice
mounts and then waiting for the text to catch up. The message's own box travels
inside that window too, so the text comes down from behind the path bar instead of
over it, and room opening and message descending read as one gesture. (The inner
carries `min-height: 0`, without which a grid item's automatic minimum refuses to
shrink past its content and the row could never close.)

The travel being the *message's* alone was the earlier choice, and the reason it was
taken — the room animating would move the rows under a cursor sitting behind the
motion — is answered by animating the room instead of ignoring it: the rows below
translate as one block, cursor row included, so nothing about their order or the
cursor's place in it changes; a row is moved, not re-sorted, and the push-down reads
as the notice making room rather than the list jumping. `onListResize` still only
reveals the cursor for a footer change, so the notice's own resize does not scroll
the view. The message is keyed by its text, so a new one replaces the old through
the animation (out-in: the old ascends, the next descends) while a repeat of an
identical one is the same notice still standing and does not re-announce itself.

### The columns sort, and can be rearranged

Each header is its column's switch. Clicking one orders the listing by that
column; a column not in use becomes the sort ascending, and the column already in
use flips (ascending → descending → ascending), so one header walks both
directions with no third state. The direction is drawn beside the name it belongs
to — a downward arrow for ascending, an upward one for descending — and only on
the column in use, so an unsorted header claims nothing about an order it is not
part of.

The order lives in the pane (`sortKey` / `sortDir` in `useDirectory`), not in
`FilePanel`, so it survives the view being remounted on a tab switch and stays
with the directory it was chosen in rather than resetting on navigation. Folders
keep their place in front whatever the column — a directory is not a row among
files, it is where they live — and within each group the chosen column decides,
in the chosen direction. The name is the tie-break, always ascending: entries the
column cannot tell apart (two files of one size) keep a stable, alphabetical
order rather than whatever order the read happened to return. When the column
*is* the name, that tie-break is the comparison itself, so the default is exactly
the old folders-then-name order. The `..` row is prepended rather than sorted in,
so no column — a size, a time — can move the way up out of first place.

The set of columns is the orthodox one — the name, the size, the three times a
listing is read for (`modified`, `accessed`, `changed`), the mode drawn two ways,
the owner and the group, and the hard-link count — and every one of them is
a sort key: a column a reader can show is a question the listing can answer, so
showing and sorting are one list, not two that could drift apart. The access and
change times and the link count are the identical numbers `ls -lu`, `ls -lc` and
`ls -li` print, read by the same entry reader as the size and the modification
time, so a remote pane's extra columns cost no extra round trip. A source that
keeps none of them — an archive's entries are not files of any filesystem, a quick
cd bookmark is a path — answers null: the cell stays blank and the sort reads
zero, which is the same "nothing to say" the blank already means.

The columns can also be dragged into another order. `columnOrder` in the pane is
the single source both the header and the rows' cells read, so a dropped header
can never put a column in one and not the other; the name column carries the
row's icon, its name and its symlink target, so all of it travels together. The
gesture chooses a *gap*, not a column: while dragging, an insertion point is
drawn between the two headers the column would land between — a white line down
the header to its bottom edge, and, as the line's own elongation upward, a
downward triangle that overshoots the header's top and hangs over the pane title
above. The triangle is what makes the marker unmistakable as a place to drop; it
is one element at the header's own level rather than a copy per column, because
only the header's box can hold something that overshoots its top — read from which
column's midpoint the pointer has passed (measuring the
columns rather than the gap under the pointer keeps a fast drag honest, since the
pointer may be over no column at all between two of them). The gaps on either
side of the dragged column itself are not offered, because dropping there would
move nothing. A drop inserts at that gap; `moveColumn` takes a gap index in the
order as it stands before the move and corrects it for the column being lifted
out, so a gap to the right closes up by one.

A header is both sortable and draggable, and a browser may still deliver a click
after a drag, so a drop is told from a click by the time the drag ended
(`columnDragEndedAt`) and never sorts as well. The image the drag carries is
built rather than borrowed: a header is a transparent button, so the browser's
own image is bare text, and `setDragImage` is handed an offscreen clone painted
as a chip — the same label on a solid background, the way the column reads in the
bar — so what is being dragged stays legible over whatever it passes. A click or
a drag leaves DOM focus on the button, where typing would go nowhere; the header
gives it back once the gesture is over, and the app's own focus model re-claims
it for the command line. Dragging cannot `preventDefault` its `mousedown` — that
would cancel the drag — so this is done on the way out rather than on the way in.

### The columns can also be built, not only rearranged

Dragging moves the columns a pane starts with; it cannot add one, drop one, or
change what one shows. That is what the column editor is for, and it is a mode of
the *pane* (`columnEdit` in `useDirectory`) rather than of the app, because the
columns it edits are the pane's own: the icon that opens it is pinned to the right
edge of the header and appears on hover, `Alt+E` toggles the active pane's mode
from the keyboard, and a right-click anywhere on the header bar is the pointer's
other door — the bar is the editor's own surface, so a press on it is asking for
what it edits, wherever on the bar it lands. `Escape` leaves it, ahead of the
background work it would otherwise take back, because it is the visible state the
key just made.

The icon is pinned rather than left in the columns' row on purpose. A pane's
header keeps the gutter the rows keep for the scrollbar (`pane-header-gutter`), so
a control in the flow past the last column would reserve its own width *inside*
that row and push the columns out of line with the rows below — a header that no
longer meets its own cells, and dead space at the right. Absolutely positioned, it
lives in the gutter instead: the columns line up, and the ordinary header is
nothing but the columns whether or not the icon is showing.

While the mode is on, each column becomes one *capsule*: the grip, the picker of
the column's type — the `<select>` carries the label the header drew as static
text, so a column is read and changed in the same place — and the remove button,
closed inside a single bordered, rounded control with hairline dividers between the
three. Grouping them is what makes a column read as one thing: left loose, they
were three controls plus the add buttons, with nothing to say which belonged to
which. The add button stays *outside* the capsule, in every gap, before each column
and after the last, so adding is visibly a move on the gap rather than on the
column. The grip is the drag: a reader header is one whole button and can be
grabbed anywhere, but an editor holds a picker and buttons, and a drag started on
the picker would make the picker unopenable. The grip makes the editor's drag a
gesture of its own, and the *column's wrapper* is what carries `data-column`, so
the gap a drop lands in is still read from the columns — the shared
`onHeaderDragOver` / `moveColumn` need nothing changed for the mode, and a column
can be re-ordered while it is being built. The name column is the one column that
is never dropped (its remove button is disabled): a listing without the entry's
own name is not a listing.

Both the rest of the gestures come from one model: a column *is* its type, and the
types are unique among the columns, so the picker greys out a type another column
already shows, and an add inserts the first type not already on screen and opens
its picker (`showPicker` on the next tick — the add is a real click, so the user
activation is still there). That uniqueness is also why `columnOrder` can go on
being a plain list of `SortKey`s: with no duplicates there is exactly one answer
per column, and the keyed `v-for` works unchanged. Adding a column does not touch
the sort; changing a column's type hands it the sort when the column was the
sorted one, and dropping that column falls the sort back to the first one left,
ascending — the direction belonged to the column that left, not to the place it
held.

The editor's controls are the header's chrome, so they hand the keyboard back the
way the headers do (`releaseHeaderFocus`). The picker stops its own `mousedown`
from reaching the pane, though: the pane's handler runs `focusPanes`, whose
command-line focus would steal the event before the list could open, and the whole
point of the picker is the list it puts on screen.

That list is the platform's *customizable* select — `appearance: base-select`, its
picker styled as `::picker(select)` — rather than the popup a stock `<select>`
opens. A popup is a window of its own, and its first frame is the platform's white
before its own paint arrives: it flashed light for a moment as it opened under a
dark page, and nothing in the page could style it or time that frame. With
`base-select` the list is part of the page — the app's menu in surface, hairline,
the tooltip's lift and 24px rows, the current type carrying the platform's
checkmark, a type another column already shows greyed, and its left border on the
capsule's own rather than on the select's (the grip's 16px and the capsule's 1px
border are pulled back) — and it is still a real `<select>`, so the keyboard, a
screen reader and type-ahead remain the platform's.
The one thing it asks of the app is its keys: because the list is in the page they
reach the app's capture handlers, so `onKeydown` in App.vue steps aside for a key
aimed at an `:open` `.column-select` — the editor's arrows would otherwise move
between columns behind an open list, and Enter would open the picker it is already
in. An editor is sized by its own controls (`editorClass`) rather than to the
cells below it, since a grip, a picker and a button need room a `w-16` cell does
not have — the rows' cells keep their widths throughout, so the listing itself
never moves while the columns are being edited.

The picker's list keeps its width while the pointer is on it, which costs one
rule: the platform reserves its own 15px scrollbar while the picker is first open
and drops it when the pointer enters the list, so the whole list narrowed by a
scrollbar's width the moment the pointer arrived. The list is the seven column
types, at most `7 × 24px + 6px`, which fits every window the app opens in, so
`scrollbar-width: none` takes the bar and its gutter away; a window too short for
the list still scrolls it with the wheel.

The mode is the keyboard's as much as the mouse's, and that is what the pane's
`columnFocus` is for: it is the column the keys act on, drawn as a highlighted
capsule so the keys and the eye agree. Commands and navigation share the keys the
listing already uses — arrows to move, Home/End to the ends — which is why they
are claimed in App.vue's pane handler only while `columnEdit` is on: with the mode
off the arrows still seek the clip and move the cursor. `Enter` opens the focused
column's picker (the pane's own `openColumnPicker`, since only it holds the
`<select>` and the user activation to call `showPicker`), `Insert` adds a column
after the focused one and opens it, `Delete` drops the focused one (never the
name), and Alt+Left/Right re-order it in whole steps from its own index, so the
focus follows the column and the next press moves it again from where it now is.
A click on a capsule puts the same focus there, so the pointer is just another way
of saying which column is "this one"; a search box, whose input owns the caret,
keeps its keys.

## View modes

### A pane's rows can be a wall of thumbnails

The detail listing answers "what is in this folder" with names, sizes and dates,
which is the right answer for code, archives and text. For a folder of pictures,
clips, pages and models it is the wrong one: there the file *is* its picture, and
a name says almost nothing about it. So a pane has a view mode — `details` or
`thumbnails`, cycled by `Alt+T` — and the wall draws the same rows each as a tile,
from the entry's own thumbnail where one can be read and from its type icon where
none can.

It is a property of the pane, like its sort and its columns, and it is the *same
rows*: `state.entries`, with the same cursor, marks, filter, order and watcher.
That is the whole design — nothing about the cursor moves, the transfers, the
search or the row menu changes with the mode, because the mode changes only how
the rows are drawn. The listing's fixed row height is the one thing that cannot
carry over: a wall is a variable number of cells across, so `ThumbnailGrid` does
its own windowing, page arithmetic and scroll-into-view on a cell pitch, and the
pane's `cellsPerRow` (measured by the view) is what lets `App.vue` move the cursor
a whole row on the up and down arrows. In the wall the left and right arrows move
a cell rather than seeking the previewed clip, because a horizontal arrow that
could not reach the cell beside it would be the one key the grid could not answer.
The header — and so the column editor, the header sort and the drag — belongs to
the detail listing and is hidden with the wall; `Alt+E` in the wall brings the
listing back, because where the editor is, the columns are.

The mode deliberately does not persist: it is per pane, per session, like the
sort. A remembered default is a small addition if it is wanted.

The tiles can be sized, `Ctrl+=` and `Ctrl+-` walking a ladder of factors
(`THUMB_SCALE_STEPS` in `shared/viewMode.ts`) with `Ctrl+0` back to the middle
rung. It is a *step* rather than a free scale, as a PDF display's magnifications
are, and the rung is the pane's own state (`thumbStep`); the grid reads it and
animates its own `scale` toward it, a frame at a time, re-measuring as it goes —
so the columns that fit and the pitch the rows are placed at follow the size, and
the cursor's tile is revealed each frame so whatever is being looked at stays put.
Nothing has to tell the model wall: it measures each tile's box every frame, so
the turning models grow and shrink inside the boxes they are drawn in. That is
also why the zoom is not a view morph like the mode switch: a morph shows
snapshots, which would freeze the models where they stood while the boxes grew
around them. The same zoom reaches the pointer: the pane title bar's view button
answers a wheel over it while the wall is up — up to grow the tiles as `Ctrl+=`
does, down to shrink them as `Ctrl+-` — and swallows the event, so the title's
wheel does not scroll the rows it sits above.

A switch between the modes is a *morph*. Each visible entry carries a
`view-transition-name` in both layouts (`entryName` in `FilePanel.vue`, assigned
rather than derived — the names must be unique in the document, so they are
numbered per pane and prefixed with its side), and `withViewTransition`
(`lib/viewTransition.ts`) runs the state change inside the View Transitions API's
`startViewTransition`: the browser snapshots the page before and after and flies
every named entry from the box it had as a row to the box it has as a tile —
moving and resizing it — while the unnamed chrome cross-fades underneath. The
callback awaits a tick *inside* itself, because the "after" snapshot has to be of
the layout Vue has built by then. Two consequences of the same timing: the grid
measures itself synchronously on mount (a wall still laid out at one column would
be captured, and flown to, at the wrong shape), and the hide mode's row copies
drop the name (`lib/hideAnimation.ts`) so a copy and its live row cannot share one
and have the transition skipped.

The switch's own button takes part too, and not by dissolving two drawings into
each other at one spot: the icon is drawn as four pieces, the pieces are exactly the
listing's three bars and the wall's four squares (`view-icon-0`..`view-icon-3` in
`styles/view.css`), and the morph carries each bar to the square it becomes — moved
and resized — while the wall's fourth, already in its place and only unpainted in the
listing, fades in where it stands: growing it out of a point, or shrinking it away
into one, reads as an object being conjured or destroyed, which is more than a piece
of an icon should say. Each piece's two snapshots are stretched to the box its group
is animating (`height: 100%` in `view.css`), because the browser sizes them
`width: 100%; height: auto` — an image keeps its own aspect and is as wide as the
box, so a bar would stay a bar while its box became a square and only a cross-fade
would be seen. Those groups ease in and out rather than taking the app's
front-loaded curve: the pieces are moving a couple of pixels and changing shape, not
crossing the window, and at that distance the usual curve would be over in a few
frames. An element with a `view-transition-name` joins *every* transition, though,
and a transfer parked as a title-bar pill must leave the icon alone — so the names
hang on a class the document element wears for the length of the mode's own flight
(`withViewTransition`'s `flightClass`), and only the active pane's icon answers
them, the names having to be unique and the other pane's icon not changing at all.

The wall's magnifier arrives and leaves with the wall, and it does so by *growing*:
the group stands in the title bar always — a box that opens from no width
(`max-width: 0` → `10rem`, `overflow: hidden`, its segments hung on the edge that
meets the view switch) whose buttons are `inert` while it is closed, and whose own
`gap-2` is swallowed by a negative margin while closed — the listing's title leaves
the occupancy chip one ordinary gap from the view switch, not two around nothing — so
the occupancy chip beside it is pushed along rather than switched places with it. Because
it exists on both sides of the transition, the mode's own flight can animate that
box too: named for the flight (`view-magnifier`, only the active pane's, so the name
is unique), it is grown by the browser and faded in with it, its snapshots pinned to
the box's height (`height: 100%`) so the group changes in width only — the browser
sizes a snapshot `width: 100%; height: auto`, which would shrink it vertically as the
box narrowed. Everything the growth pushes is named for the same flight, so each
slides from where it stood to where the opened box leaves it rather than jumping:
the occupancy chip (`view-usage`), the git chip, the commit list's exit and find's
stop and close. The box's own transition pushes them the same way on the doors that
are not a mode switch (quick cd, or a column edit bringing the listing back). The
title bar's controls transition their *background* only, never their
colour: that colour is the pane's own — the whole bar takes it when the pane becomes
the active one — and a tab switch must not fade the magnifier's border or the view
switch's drawing from one pane's colour to the other's.

The flight is also why the panes hold their expensive work back while it runs
(`morphing` in `lib/viewTransition.ts`). The content is not on screen for those
frames — a view transition shows snapshots — so a thumbnail decoded or a model
parsed into a fresh WebGL context is work on something nobody can see, on the same
main thread the flight needs to stay smooth. The grid defers its reads and the
model wall defers taking its context and parsing until `morphing` is false again,
so the wall appears once the entries have settled into their places rather than
competing with the animation. The same holds on the way out: a mode morph unmounts
the wall at the very start of its flight — the leave animation — so giving the
context back and disposing every geometry is held until the flight lands too. Work
already in flight when the switch began (a tile read that lands, a file about to
be parsed) waits on `whenNotMorphing()` rather than running in the flight's frames.

Leaving the wall has one more cost, and a visible one. Its canvas is not inside any
named tile — it lies *over* them — so a live one is both copied whole into the
morph and left behind in the root snapshot: the models float in place while the
named boxes fly out from under them. So the pane hides the canvas before the old
state is captured (`ThumbnailGrid.hideModels`, called from `FilePanel.toggleView`)
and the tiles travel as the boxes they are. Nothing has to be shown again, the pane
being on its way out of the wall.

Where an engine has no view transition, the switch falls back to the entries
rising in a step behind one another (`styles/view.css`, the `VIEW_ENTER_*` numbers
both the pane and the grid read from `shared/viewMode.ts`), gated by a flag the
pane raises for the length of the gesture so a row the viewport reveals later, by
a scroll or a resize, is simply there. A model tile is animated like any other;
its model is drawn by the wall's canvas once it has loaded, and the canvas is part
of the snapshot for the length of the flight.

A tile carries the row's git dot as well: the mark a row shows is a property of
the entry and the status, not of how the row is drawn, so `rowMarkFor` and
`dotStyle` moved to `lib/gitMark.ts` and both the listing and the wall read them
from there — one reader, one dot, whichever way the row is laid out. In the wall
the dot sits in the picture box's bottom-right corner, over the model wall's
canvas: a model is framed inside a sphere with margin (`buildModel`), so its
silhouette never reaches the corner, and the canvas is transparent there — the dot
reads whether the tile is a picture, a type icon or a turning model.

A tile's picture is read from main, not the renderer — a file has no URL — but *as
a tile*, not as the file: the status-bar preview hands a small file over whole,
which is right for one 64px box and ruinous for a wall of sixty, so `fs:thumbnail`
always decodes and shrinks to a fixed longest side (`nativeImage` does the resize,
off the fs thread pool). Images travel this way, PDFs through the same
`fs:pdf-page` the display uses at a tile's width, and a clip as one frame cut by
ffmpeg — gated by the same probe that decides whether the clip is previewable at
all, so no ffmpeg means the clip keeps its icon.

A 3D model is the exception that shaped the rest, and the reason the wall has a
renderer at all. One WebGL context per tile would exhaust what a browser allows in
a single screenful — the limit `ModelViewer` is built around — so `ModelWall`
draws *every* model with one context: a transparent canvas over the grid, into
which each model is painted through a scissor box the size and place of its tile,
so all of them turn at once rather than only the one under the pointer. The
canvas is `pointer-events-none` and only ever paints inside a tile's box, so the
tiles beneath keep their own clicks, hover and tooltips. The models are fetched
(`fs:read-model`, so a CAD document is meshed by main first) and parsed there, in
an async chunk of its own — three.js is loaded only where the folder could hold a
model, never for a folder of pictures. A tile whose model will not read or parse
falls back to its type icon. Only the local machine answers `fs:thumbnail`: a
relay has no resize step, so a remote pane's pictures and clips draw their icons.
A model is different: its bytes are fetched through the target's own API
(`remotePreview.ts`), so a folder of models on a host turns in the same shared
renderer as a local one.

In the wall the footer keeps no preview of the cursor's *model* — the tile is the
preview already, and a footer viewer would mount a second WebGL context and read
and parse the file again on every step between two models, which is exactly the
per-step work the wall's own rotation stutters on. What is not lost with it is the
reveal: a display grows out of the cursor's tile rather than the footer's box, so
`Enter` still enlarges the picture *out of the picture* (`ThumbnailGrid.cellRect`,
which `previewRect`/`previewBarRect` reach for in the wall — and the transport
grows out from under the tile the same way).

The tiles are read for the cells the window covers, four at a time, and the list
of what still wants reading is *rebuilt* from the window on every scroll rather
than appended to — so a fast flick down a folder of thousands drops the cells it
has left behind instead of queueing a decode for every one of them. The key is the
file's content (path, size, mtime), so a rewrite is a different tile, and the
renderer's own map is cleared on navigation, with reads that land after it dropped
by an epoch — the same shape the size walks use.

The band of hidden rows above and below the window is a pair of spacer *items*
spanning every grid column, not padding on the grid. Padding was the obvious
choice, and it is wrong for exactly the folders this windowing exists for: a
listing of thousands, scrolled past its middle, needs a padding taller than the
grid's own box, and a flex item whose padding exceeds its box does not stretch —
Chrome gives it a zero-height content box and its padding becomes its height. The
grid then reports that padding as its height, `measure` reads it as the viewport,
and the window expands to cover the whole listing: the very blow-up the spacer
avoids, since a row-spanning item adds to the scroll height without touching the
grid's own height.

## The pane title bar

### A control that arrives or leaves the title grows in and out

The pane title bar is a run of controls on either side of its name, and which of
them are there follows what the pane is showing: the working tree's chip while
there is a repository to report, the occupancy chip outside quick cd, the view
switch wherever a listing is drawn, find's stop and exit and the commit list's
exit only in their modes, the quick cd star where the mode can be entered, and the
hide eye where the folder has a `.mchide` list. The pane's host chip is on the
title's other side, inside its text group, and follows the same rule: it is the
chip the modes that name themselves in place of a place take away. Their arrival
is not a decoration — the mode changed and the title has to say so — but a
control switched into a flex row moves every chip beside it in one frame, which
reads as the row flickering rather than as one thing arriving.

So each is a `<Transition name="title-slot">` around the element that is
`v-if`'d, and `width` is the animation: the control grows out of no width into
its own box, and the chips beside it are pushed along for as long as it grows —
the same rule the wall's magnifier follows (`view.css`). Its own frame closes with
it: a border-box width of zero still draws the padding and the side hairlines, so
a chip with `px-1.5` and a border would shrink to a 14px empty pill instead of to
nothing, and those are given up in the same transition. The title bar carries
`interpolate-size: allow-keywords`, inherited by the controls and set nowhere
else, because two of them (the git chip, the occupancy chip) are sized by their
content rather than by a fixed box; the 20px buttons travel to their own width,
those two to `auto`. While a control is closed it swallows the gap on its left,
which makes it layout-neutral: the gap it would have cost the row is the one it
took, so its two neighbours keep exactly one ordinary gap, and a last control —
which has no gap on its right — needs nothing more. The closed state has three
shapes, because the space a control occupies is not always the row's gap. The git
chip already pays its gaps itself (`-mx-1`), so its closed width takes no further
margin (`title-slot-flush`); the host chip stands in the text group, where there
is no gap at all and the room after it is its own `mr-2`, so its closed state
gives that margin up (`title-slot-leading`) and its growth includes it. The hide
eye is the one control whose arrival can also mean something else — a flash visit
in a folder that lists nothing — and that visit keeps `hide-badge`'s hold
(`styles/hide.css`).

The title's *words* are not part of this: find, quick cd and the commit list each
name themselves in place of the path, which is a mode replacing another mode's
title rather than a chip arriving.

## Quick cd

A quick cd directory is a folder the user has bookmarked, and `Alt+C` puts the
list of them in the pane in place of its own listing. A bookmark is a path on one
machine as one user sees it, so the list belongs to the **target**, keyed by
`Target.id` (`quickCdDirsFor` in `composables/useQuickCd`), and is stored with
that target: the local list in `userData/quick-cd.json` (`main/quickCd.ts`,
`quickcd:get`/`quickcd:set`), a relay target's in `~/.config/monda/quick-cd.json`
on that host through the relay's `quickcd:get`/`quickcd:set`, so it follows the
user@host and never mixes a local `/home/...` with a remote one. Both panes on
one target read the same cached list, so a folder added from one pane's menu is
there in the other; a pane's `~` labels shorten against that target's own home.
A pane reads its target's list and home alongside its first directory in `init`
(`loadQuickCdFor`), and the local list is preloaded through `loadPaneState` for
the file dialog's pane as before.

It is a mode of the *pane* (`quickCd` in `useDirectory`) and it swaps the rows
rather than the place: while it is on, `state.allRows`/`entries`/`cursor` describe
the bookmarks, so every existing cursor move, page jump, scroll and row lookup
works on the list unchanged, while `state.path` — the directory behind it, with
its watcher, its title and the shell sync — is left alone. The listing the pane
was showing is kept aside (`browseListing`), so `Escape` gives it back as it was
rather than re-reading it, and Enter on a row simply navigates: `navigateTo` is
what leaves the mode, which is also what keeps a `cd` typed at the prompt from
landing under a list that is no longer the one being shown.

A bookmark is built as an ordinary `PaneEntry` of kind `directory` — its name is
the path with the home directory shown as `~` (`quickCdLabel`), since the path is
what tells two folders of one name apart — so the row machinery needs nothing new
for it. What a bookmark does not have is size, date or mode, so the pane shows only
the name column in this mode and hides the header with the other columns. The
incremental search the listing already carries is opened with the mode — entering
sets `searchActive`, and the same `applyFilter` runs over the bookmarks — so the
list is typed into the moment it appears: the arrows and the page/end keys move
what the filter leaves, Left/Right and the printable keys edit the query, and the
rest are the gestures a list of places can answer — Enter to go, Escape to leave,
Tab, Alt+Up/Alt+Down to move the row, and the menu.

The order is the user's and is never sorted: an add appends, and `reorderQuickCd`
swaps a row with its neighbour. A row can also be dragged to another place, which
is the jump those one-step moves are the small version of: the gesture names a
*gap* between two rows — drawn as an insertion line on their boundary, with none
shown for the two gaps beside the dragged row itself — and `moveQuickCdTo` takes
the place it names. The gap is measured on the rows on screen, so with a filter
up a bookmark lands beside the row it was dropped at and keeps its place relative
to the bookmarks the filter is hiding. The menu is how the list is edited — on a folder
row it offers `Add to quick cd` (or the pane's own folder from any other row), and
on a row *of the list* it offers `Move up`/`Move down` and `Remove from quick cd`
— and an empty list is not a blank pane: the notice says so, because where the
folders to put there come from is not something the pane otherwise makes visible.

The mode's switch is offered by pointer as well as by `Alt+C`: a star button in the
pane *title bar* rather than in the header, because the header is hidden with the
listing the mode replaces, so a control there would vanish exactly when "leave" is
needed, while the title bar stays and is where a mode's state already lives (the
hide eye, the git chip). It is a state as much as a switch — a filled star for the
mode on, an outline one for off — and it keeps the title's own color rather than
the gold a mark takes, so nothing up there competes with a selection further down.
Building the list stays the row menu's, which the button does not duplicate: putting
a folder on the list is a decision about that folder, not a mode to switch.

The rest of the title's tail stands down in this mode, because it would describe
something the list is not. The occupancy chip meters `state.path`, which quick cd
deliberately leaves where it was, so its reading is about the folder behind the
bookmarks rather than the list in front of the user; the view switch has no wall
to reach, a bookmark being a path with no picture. The mode refuses that switch
outright — the title bar does not draw it and `Alt+T` does nothing there — so the
key cannot set a view that would only land on screen once the list is left. Both
controls leave and come back by growing, like every other control in the tail,
and the star is the one thing the title still offers beside the mode's name.

## The hide mode (`.mchide`)

### A `.mchide` file puts a directory in hide mode

It is a list of names, one entry per line; main's `listDirectory` reads it and
reports those names in `DirListing.hiddenNames`, and the *pane* is what leaves
them out. Main does not filter: the mode can be switched off and on in the
interface, so the filter has to be re-appliable without reading the folder again —
`useDirectory` keeps the whole listing in `state.allEntries` and rebuilds
`state.allRows` from it (`buildRows`), which is also why `toRows` takes entries
and a parent rather than a `DirListing`. Blank lines are skipped and each line
trimmed, so a Windows line ending or a stray space still matches.

The reading and the writing of that format are one function each, next to each
other in `main/ipc/fs.ts` (`parseHiddenNames`, which both go through), because a
rule that lived in the reader and not the writer would show up as a name that
hides nothing. The writing is `fs:hide-add` — the pane menu's
`Hide (add to .mchide)`, so a list can be curated without the file being opened in
the editor. It *appends*, leaves a name that is already listed alone (the request
is "hide this", not "list this twice"), and adds a newline first when the file
does not end in one, since otherwise the new name would join the last line and
hide whatever that line spelled; a name that is empty or spans lines is refused,
because it cannot be spelled in this format at all. The request carries a *list* of
names rather than one, because the menu's item takes the pane's marks when there are
any: a marked set is hidden as one gesture, the file is read and appended to once,
and a remote pane pays one round trip rather than one per name — the relay's half
of the op takes the same list, which is why the protocol version moved with it. A
name the format cannot spell is reported back as refused while the rest go in, so
one pathological name in a marked set does not leave the others unhidden. The row
the menu was opened on is the fallback when nothing is marked. The mode is switched
*on* with the write, since the file only says what to leave out and the mode is what
leaves it out: a name written into a list nothing is applying would look like the
item had done nothing.

Its other half is `fs:hide-remove` — the menu's `Remove from .mchide`, offered for
a row the folder *does* list. Such a row is on screen only while the mode is off
(the title bar's dim icon is what says so), and that is exactly where the gesture
is wanted: the mode is what made the item disappear, so taking the name off the
list is how the user says it should not have. It takes the marked set the way the
add does — the same list of names, one read and one write — and a marked set can
hold names on both sides of the list at once, so one
selection offers the add and the remove together — each for the names that are its
half. It drops only the lines that spell
the names and rewrites the rest of the file as it was read, so a hand-written list
keeps its blank lines, its comments and the order it was given; names the file
does not list leave the file untouched rather than rewriting what is already
right, and the file is never created, since a name taken out of a list that does
not exist has already been taken out. The mode is left exactly as it is: it is off,
and switching it on over a name that has just stopped being covered would hide
every *other* covered row instead of leaving the user where they were. Nothing on
screen changes either way — the row was visible before and after — so the gesture's
answer is the menu itself, which offers the add again, and the title bar's eye,
which goes with the last name of the list.

Both gestures re-list the folder, with every pane showing it told the change is the
app's own before the listing is re-read, so the row that was asked about does not
sweep as though something had happened behind the app's back; the names come from
the listing rather than from a read of the file, which is why the folder is listed
again at all. The file is filtered like any other entry — naming itself
in it hides it too — which is safe because Alt+. is always there to reveal what
the mode is covering, and the title bar's icon still stands for the folder having
a list. A *folder* called `.mchide` is not the file (the write is refused with
`EISDIR`, which the pane reports), and an unreadable one lists nothing. A name
that matches nothing is simply a name: nothing is said about it.

### The hide mode is one state for the whole app, and it is remembered

Alt+. flips it (`toggleHideMode` in `composables/useHideMode.ts`), which is a
module-level ref — not per-pane state — so a toggle re-filters every pane,
including the tabs that are not on screen, and `useDirectory` watches it to
rebuild its rows and park the cursor on the entry it was on wherever that entry
survives. A mark for an entry the mode now covers is dropped (`pruneSelection`),
because a mark is a promise about what F5/F6/F8 act on and an invisible one would
make the footer's count disagree with those keys. The choice is written through
`hide:get`/`hide:set` to `userData/hide-mode.json` (`src/main/hideMode.ts`) and
read once on mount before the first listing, so it outlives the window and a
`.mchide` folder opens the way it was left rather than flashing its contents
first. The key is claimed *after* the expanded-terminal check on purpose: in a
real terminal Alt+. is readline's yank-last-arg, and the shell keeps it. The icon
in the pane title bar is the mode's state — one eye, its slash drawing itself
across while the mode is on and retracting while it is off (`styles/hide.css`),
each state with its own tooltip naming the file and the key — and it appears
wherever a folder has a list, so turning the mode off leaves a place to see and
undo that, and it is a button as well as a state — clicking it toggles the same
app-wide mode Alt+. does, the way the star beside it toggles quick cd. Where a
folder has no list there is nothing to hang the
icon on, and Alt+. would switch the app-wide mode in silence — so a toggle lets
the icon in for a visit there instead: it slides in from the title bar's right
edge showing the mode's new state, stays a moment after the *last* press (each
press restarts the wait, so a run of them is one visit), and slides back out
(`hideToggleTick` in `composables/useHideMode.ts`, `hideFlash` and
`hideFlashLeaving` in FilePanel, `styles/hide.css`). Only a visit animates — the
transition is named for the flash alone — so an icon that is there for good
appears and leaves with no motion, and walking through folders never makes it
flit about. A fresh icon has no slash of its own to transition from, so
`@starting-style` gives it the undrawn line and the same transition draws it in;
every later toggle is an ordinary change of the class, so a mode flipped twice in
a row retracts as readily as it draws. What the panes watch is that count rather
than the mode itself, because the remembered mode arrives after the panes are
mounted and a launch must not flash anything. The eye and its slash are drawn
in the title text's own color (`text-fg-bright` on the active pane, `text-fg-dim`
on the other), not the gold the marks and the cursor take, so it reads as a note
about the pane rather than a second selection. The name, the key and both tooltips live
in `src/shared/hide.ts` so the file and the gesture are spelled one way.

### A row the mode covers leaves by collapsing where it stood

Alt+. flipping the mode, or a name written into a `.mchide` and picked up by a
refresh, changes which rows are in the listing — and a row that blinks out of a
list reads as a glitch while one that leaves reads as a decision. So the rows the
mode has covered are squeezed out where they stood, fading as they go, and
everything below them closes the gap by sliding up; a row the mode has uncovered
slides back down into the room it opens, and the rows below it slide down too.
The work is `lib/hideAnimation.ts` and `styles/hide.css`.

What makes it cheap is that an entry's geometry is known without measuring:
both drawings of one listing are windowed and place every entry by index — a row
at `index * ROW_HEIGHT`, a wall tile at its grid cell — so how far a surviving
entry travels is just the difference between the box it had and the box it now
has. The module is handed that placement as a function, which is the one place
the two drawings differ; everything else, the sliding and the fading copies, is
shared. The animation lets the new layout stand and nudges the live entries with a
transform from their old place to the new one, so nothing is measured and nothing
else in the pane moves. The entries that have been covered, though, are already
out of the document by the time the new layout is there — so the view copies them
out first. That is why the animating lives in the views (`watch` on `state.entries`,
pre-flush, in both `FilePanel` and `ThumbnailGrid`) and only the moving lives in
the module: the copies have to be taken while the entries are still standing, and
the moving has to wait a tick for the new arrangement to exist to move within. The
copies are appended to the `<ul>` itself as `.hide-ghost` — absolutely positioned
at the box their index names, out of the flow and off the pointer, painted over the
entries sliding underneath them — which is why the scroller carries `relative` it
did not need before. A row squeezes vertically on its way out; a wall tile, being
roughly square, shrinks whole and travels to its new cell in both directions.

Only a change the mode makes animates. `state.hideTick` is the signal: a count
`useDirectory` bumps when the mode is toggled and when a refresh finds the folder's
hidden-name set actually different, and FilePanel compares it to the tick its last
rows were drawn for. Everything else that changes the listing — a navigation, a
sort, a search, an ordinary refresh — leaves the tick alone, so those rows appear
and disappear the way they always have (the refresh's own `flash-row` sweep, for
the ones it found). The copy is a picture of the row as it stood, so it can still
carry the mark or the cursor band the mode has just taken away; that is what the
row looked like a moment ago, and it is gone again when the copy is.

## Marks, the right button, and the context menu

### A mark is a gold band across the row

A marked row takes `bg-marked` (`main.css`) — a dark gold, `#625018`, the mark's
own hue (`--color-selected`, 45deg) hand-picked rather than mixed, because a
`color-mix` of that yellow into the row background walks to the background in a
straight line and reads olive at every stop below the bright end. It is a band
rather than a highlight, which is what lets every color on the row go on reading
as itself: the name keeps the color its kind gives it, including the green of
something runnable, the size and the date keep the plain `text-fg` a filename has,
and only the symlink target beside them stays its own color — the dim gray of a
target that resolves, red when it does not. The band yields to the cursor's blue
when the two coincide, and the mark is then added to that band rather than
replacing it: the row takes the cursor's ordinary band (active or inactive) *plus*
`row-mark`, which weaves the mark's gold through the band on a diagonal and frames
the row in it. So the background goes on saying where the keyboard is, the weave
and the frame say this is one of the rows F5/F6/F8 act on, and every color on the
row — the runnable green among them — goes on reading as itself. That is what
keeps "the row I am on" and "the row I marked" tellable apart when the two
coincide.

### The row that is both marked and under the cursor

`styles/mark.css`, through the `row-mark` class `rowClass` adds: gold woven
through the cursor's band on a `\` diagonal, 3px of the mark's gold at 135deg, and
a gold frame around the row's whole box in the mark's own bright hue at 70%
(`--color-selected`, the yellow that names the mode elsewhere in the app). Two
things about that file are deliberate. The band inside the pattern is
`transparent` rather than the band's own color, so the row's background-color
shows through and the weave lands on the *inactive* pane's grey instead of
painting the blue that means "focused". And the weave is withheld while a row is
hot (`.row-mark:not(.flash-row)`) rather than outranked, because `background-image`
is one property and a refresh sweep and a weave cannot both be on it — the refresh
notice is the one that has to be seen, and a question of which stylesheet was
imported last is not something to leave a silent rule to. The frame is a
`box-shadow`, so it is the one part that stays through the sweep.

### A mark is spent by the operation it asked for

Once F5 or F6 has acted on the marks, the pane clears them: a mark is the promise
about what the *next* transfer acts on, not a record of what the last one did, so
rows left gold after a copy read as though the copy were still pending. A move
drops them anyway — the entries leave the directory, and `refresh` prunes whatever
the new listing does not hold — but a copy leaves its sources exactly where they
were, so `copyEntries` has to apply the same rule by hand. It does it per target
rather than as one `clearSelection`, leaving a source that *failed* still marked so
a retry after a collision still knows what the user meant. That is the same rule
delete already follows, whose removed rows take their marks with them while the
failures keep theirs; only copy had nothing to prune it, because only copy leaves
the entries behind.

### A group is marked by a mask

`+` and `-` are the commander's pair: each opens a dialog whose field is a shell
pattern, and `+` marks every name it matches while `-` takes those marks away.
The matching is a small glob of its own (`src/shared/selectMask.ts`), not the shell and
not the search box's substring: `*` is any run of characters, `?` one, a
`[...]` set is a set, and every other character is itself — so `*.tar.gz` means
a name ending in a literal `.tar.gz`, and a pattern the regex engine refuses (a
reversed range) falls back to its own text rather than failing the gesture. It
is matched against the entry's *name*, never its path, since a name is the only
thing the field promises and a name holds no separator anyway. The pane compiles
the mask once and runs that over `allRows`, the same source `toggleSelectAll`
and `selectionTargets` read: a search filter can hide a row from the eye but not
from the group, so a mark can never become invisible to the transfer that acts
on it. The hide mode is the other way round — a covered row is not in `allRows`
at all, so a mask cannot mark what the folder is hiding.

Two checkboxes are the two questions a commander asks, with this app's answers.
**Files only** starts on, because `*` reads files the same way: a folder is not
something a key should sweep into whatever transfer follows, and it is marked by
hand when it is wanted — with the box off, a group is the one gesture that marks
folders by a pattern. **Case sensitive** starts on because a Linux filesystem's
names are, so `*.JPG` and `*.jpg` are different questions until the user says
otherwise. The mask and both answers are remembered for the session, since `+`
and `-` are one question asked twice (mark these, unmark those) and making the
second start over from `*` would make the user type the first answer again.
Marking a group does not move the cursor: this is a sweep over a listing, not a
walk down it, and `Insert` remains the per-row gesture that advances. The pane's
row menu offers both as *Select group…* and *Unselect group…*, carrying their
keys, because the menu is where a gesture without a pointer is found.

### The right button: click, drag, hold

A right *click* toggles the row's mark on the release; a right *drag* paints one
across the rows it sweeps over; a right press *held* on a row opens that row's
menu. One button, told apart by what the pointer does rather than by a modifier,
and none of the three moves the cursor: the right button marks a row and the left
one is where the cursor goes, so a mark is not also a jump. The press itself
therefore settles nothing but *which* row the gesture is about, taken by path
because a held button gives the pane time to re-list: travelling past
`HOLD_SLOP_PX` makes it the sweep, staying put for `HOLD_MENU_MS` makes it the
menu, and the button coming up first makes it the click — whose mark is applied on
the release, which is exactly what leaves the hold free to be the menu instead. So
*nothing* is marked while the press is pending, and the ending that turns out to be
the menu has nothing to take back: the mark belongs to the gesture that means it.
The mark the click would set is decided from the row as it was pressed — the value
that row was *not*, so a marked row unmarks — and that one answer is what a sweep
paints too: a paint rather than a per-row toggle, so crossing a row twice, or
coming back over it, leaves it as the gesture first set it.

Holding is shown rather than guessed at — 150ms in (`HOLD_HINT_MS`) a ring appears
where the button went down and fills over the rest of the hold (`HoldRing.vue`,
`styles/hold.css`), so a plain click never flashes one — and `HOLD_MENU_MS` is
450ms rather than the second Total Commander uses for exactly this collision (a
marking right button meeting a context menu) because the ring makes the wait
visible where that one gives nothing to look at until the menu is up. The ring is
an element rather than a `cursor:` image because a cursor image cannot animate,
and what *decides* the gesture is the JS timer: the animation is decoration, so a
throttled or disabled one costs the ring and not the menu.

The sweep is a *region*, not the rows the pointer was reported over
(`paintSweepTo`): pointer events arrive at their own rate, so a flick crosses a
dozen rows between two of them, and the rows it crossed are what the gesture was
drawing a line through — each one paints forward from the last row it painted,
which is also what makes a fast flick correct rather than merely less wrong, since
the row it started painting from is the row the button went down on. The row
entered during a fast flick is painted in the same pass that starts the sweep,
because `mouseenter` is reported *before* `mousemove` for one pointer move: a
swipe that crossed a row inside the slop would otherwise start painting from the
wrong place. `Ctrl+right-click` asks for the menu outright, and a hold is
abandoned rather than resolved when the window loses focus with the button still
down — no release is coming that the pane will hear.

### The menu is the app's; the pane only asks for it

`FilePanel` emits `context-menu` with the row's *path* — a held button gives the
pane time to re-list, so an index taken at the press can name a different row by
the time it is read — and the app owns the menu (`PaneContextMenu.vue`,
`lib/paneMenu.ts`), since the items are the keys' own operations and those are the
app's. Opening it puts the cursor on that row: `F5`, `F8` and `F3` act on the
cursor, or on the marks, so the row the menu is *about* has to be the row they
would act on, or the menu is a trap rather than a shortcut. And it is the menu that
has to do it, since the right press that asks for it moves the cursor nowhere (see
the right button above): this is the one thing that brings both routes to the same
place — the pointer's, which marks rather than moves, and the keyboard's
`F2`, which has no press behind it at all. The row is captured as the menu
opens, exactly as the delete and copy dialogs capture their targets, so a refresh
under it cannot change which row the items are about; the set-taking items ask the
pane for its marks, so what they say and do is the marks they will really act on.

**Opening the row is deliberately not an item**: `Enter` and a double-click are the
row's own gesture, and a menu that repeats what the pointer has just done is a
longer way to the same place — so what the menu carries is what the listing cannot
say with one click, which is View/Edit for a file, the full-screen mode for media,
the transfers, Rename, Delete, the mark, the two hide-list items (`Hide (add to
.mchide)` and `Remove from .mchide`, written up with the file they write — see the
hide mode above) and the quick cd bookmark. **Each item carries the key that runs
it**, and the menu shows it in its right-hand column, since being where those are
found is half of what the menu is for: the gesture's own key where it has one
(`F5`, `Shift+F6`, `Alt+Up`), and a letter the menu assigns where the keyboard has
no other door at all (the hide list's `H` and `U`, the quick cd bookmarks' `A` and
`R`). Those keys are live while the
menu is up — pressing one picks its item, exactly as clicking it would, on the row
the menu was opened on — so the column is a shortcut list rather than a caption to
read and then hunt for behind the menu. The separators are put *between* the groups
that came out with something in them rather than written into the list: what a row
can offer depends on what it is — a folder has no view, edit or full-screen — and a
divider with nothing on one side of it is a line the menu has nothing to say. There
are four sections — what is read, what is done, what is marked, and what the menu
*remembers* about the folder (its `.mchide` list and its quick cd bookmark) — the
last of them holding together because the two are the folder's notes rather than
anything the selection is for.

**An item that takes a set takes the marks.** Copy, Move, Delete and the hide-list
items are the pane's `selectionTargets` — the marked rows when any are set, the row
the menu was opened on otherwise, which is the answer `F5`/`F6`/`F8` give — and each
names its count (`Copy 3 items to the other pane…`) so the menu says what it will
take before it is picked. The items that are about the row itself (View, Edit, the
full-screen mode, Rename, the mark) keep acting on that row, because there is no
set for them to mean: rename is one name, and the viewer shows one file. The header
still names the row the menu was opened on; the counts are what tell the two apart.

`F2` and the keyboard's own `Menu` key ask for it on the cursor row, anchored
from the same index-against-`ROW_HEIGHT` arithmetic the windowed listing is built
on (`cursorMenuAnchor`), because a scrolled-out row has no element to measure.
`F2` is claimed after the expanded-terminal check, with the panes' own keys,
since what it is about is a row of a listing an expanded terminal has left no room
for. It is `F2` rather than the orthodox `Shift+F10` because `F10` alone is what
the programs running in the terminal use (`mc`'s quit, `vim`'s menu), and `F2` is
free of the terminal programs' own keys. The full-screen
presentation is the one it leaves alone: the panes are covered by the display, so a
menu about a cursor nobody can see is not a thing to offer — while a display *in a
pane* leaves the asking pane's own listing where it was, and its menu is that
pane's business like any other.

While it is up the menu holds the keyboard by holding the *focus*: its own handler
moves the highlight with the arrows and picks with Enter, Escape (claimed by the
app, which closes it) is the way out, and `restoreFocus` leaves it alone. The keys
it writes beside its items are its own keys as well, and the app reads them before
it decides to drop anything (`shortcutMatches` over `paneMenuItems`): a key that
names an item picks that item and closes the menu, which is the whole point of the
column — `F5` behind a menu is the same copy the listing's `F5` is, on the row the
menu was opened on, and the hide list's `H` is the only way it has from the
keyboard. A key that names nothing is dropped, since the row the menu is about is
still that row.

**A hidden element cannot be focused**, which is the one thing that has to be got
right about the focus: the menu is drawn `invisible` for the single frame its own
size is being measured in, and `focus()` on it while it is still hidden is silently
ignored — the arrows then drive the shell's line editor behind the menu, which
reads as the menu ignoring the keyboard entirely. So the focus waits for the
placement to reach the DOM. As a second line of defence the app also *drops* any
key that is neither the menu's own nor one of its items' (`ownsKey(event.target)`),
so a key that arrives while the focus is somewhere else cannot reach the panes or
the shell behind a menu that is meant to be the only thing listening.

Its backdrop is the whole window, which is what makes a click anywhere else, or a
wheel, a dismissal. The backdrop carries `@contextmenu.prevent` for the release that
ends a hold: the button is still down when the menu appears, so that release lands
on the backdrop, and a platform that fires `contextmenu` on the way *up* would
otherwise find an element with no handler for it. That release is deliberately not
a click on anything — a menu opened under a held button must not pick the item under
the pointer when the button comes up. Two places have no menu on purpose: the `..`
row, and the empty space below the listing.

## Files

### A file the user can run is named in green

The rule is `isRunnable` in `lib/executable.ts`, and it needs both halves: an exec
bit on a regular file, *and* a name the icon table has not already recognized as
data. So a screenshot that happens to be `+x`, a `.deb`, and every directory (all
directories are executable) keep their ordinary color, while a compiled binary
with no extension and a `libfoo.so.2` are named in green — the latter because the
test is on the extension the icon table would use, and its last dotted part names
nothing. A script is the one kind whose exec bit overrules the table: `.mjs` and
`.py` are known there as source code, but an executable one with a shebang is a
program, and `SCRIPT_EXTENSIONS` names the interpreted languages that answer that
way — while a `+x` `.c`, `.html` or `.json` stays a file of its own kind. The
color is `text-runnable` (`main.css`, `--color-runnable`), and it
goes on the row's *name span* by way of `nameClass`, not on the row: the icon
keeps the color its own type gives it, the size and date beside the name take the
plain `text-fg` rather than a dim of it, and a marked row keeps the green too —
the mark's band is a tint, so the name goes on reading in its own color there. The
exception is the cursor standing on a marked row: its gold takes the name as it
takes the rest of the row's text (`text-selected` overrides `text-runnable` in
`nameClass`), and the green comes back with the cursor leaving.

### A broken symlink's target is red

The `→ target` beside a symlink's name is the dim gray (`text-fg-dim`) that keeps
it secondary to the name, and `text-danger` when the link does not resolve. Nothing
has to test for that: `kind` is `symlink` only when `stat` through the link failed —
a loop, a permission, and by far the most often a target that is not there, which
is what `~/.steampath` is. Only the target takes the color; the name goes on
reading as the name, and the span is its own under the cursor and on a marked row
too (`symlinkTargetClass` in `FilePanel.vue`).

### A symlink is retargeted, never written through

`Shift+F4` puts an input on the row's `→ target` span, seeded with the raw
`readlink` text, and Enter replaces the link. It is offered for anything with
`isSymlink` rather than for a `file` row: a link to a folder is a `directory` row
and a dangling link is a `symlink` row, and those are exactly the rows F3/F4
cannot reach. F4 keeps its usual meaning — edit the file behind the link — because
a link to a config file is normally edited *through* it; the menu says so, naming
its View/Edit items "View target"/"Edit target" on such a row, and puts "Edit
link…" beside them. The row menu cannot shadow the chord: Shift+F4 is claimed by
the pane before its item list is read, because Shift is otherwise allowed to be
ignored there (`Shift+F5` is still the copy) and the loose rule would let the
plain F4 edit answer first. Over a row that is not a link the gesture is still the
link one, and says so in the pane's notice rather than editing the file.

The text is the link, not a path resolved at the gesture: a relative target means
the link's own folder, and a dangling one may be intended, so nothing is trimmed,
made absolute or checked for existence. The listing's own red `→ target` is what
says whether the new value resolves.

The write must not go through `fs:write`: a write follows the link and would edit
the target file, which is the one destructive mistake this gesture exists to avoid.
`fs:relink` makes a temporary symlink in the link's own directory and renames it
over the link, which is the atomic replacement — a failure before the rename leaves
the old link in place, and there is never a moment with no link at all. Clearing
the old path with `unlink` first would give up both. Ownership and times become the
process's, exactly as `ln -sfn` takes them. The entry does not move, so the pane
re-lists itself in place (a self-change, so the row does not flash) and the re-read
`symlinkTarget` is what the span shows.

### A file the user can run is run on Enter, in the shell the panes already have

`shouldExecute` (`lib/executable.ts`) is the green rule less a `.desktop` — that
one *describes* a program, and the system is what launches those — and the pane
hands the entry to its workspace, which types the quoted path into the shell's own
line and submits it (`runInShell` in `useWorkspace.ts`), so it echoes and reaches
the history like a real command line. The program's stdout and stderr *are* the
terminal's: it is the shell's foreground process rather than something spawned
behind its back, so there is nothing to pipe anywhere. When it is over is the same
signal the panes already keep for a submitted command: `shell.idle`, the one that
re-lists the panes at the shell's directory and releases the `await`. A busy
shell takes no second command, so Enter on an executable while one runs is refused
with the pane's own notice rather than fed to whatever is running. The panes' own
view is left where it was for all of it: the terminal taking room and giving it
back is the pane's box changing rather than the listing moving, which is a resize
`onListResize` has no cursor to reveal for (see the footer's own note).

### A command that holds the shell holds the terminal

Whichever door started it — Enter on a runnable row, or a line typed at the prompt
— a program keeps the terminal up while it runs, and the panes come back when it
ends. The rule is one place (`useWorkspace.ts`), because it is one question: the
panes are in the way of what the shell is doing, and they are what the user wants
back when it has stopped.

The two doors differ only in when. A row's program is the user's whole intent, so
the run raises the terminal at once (`raiseTerminalForCommand`). A typed line is as
often a `cd` as a `find /`, and a command that is over before the eye settles must
not take the panes away and return them in a blink — so the prompt's door rides the
command settle (`COMMAND_SETTLE_MS`, 150ms): the one read that already asks "is
this command over?" raises the terminal when the answer is no, and finishes the
command when it is. One read, one timer, and the panes are out of the way about as
soon as the shell is known to be busy. Both remember that the terminal is
theirs to give back (`raisedForCommand`) and give the panes back at the same
signal everything else hangs on: `finishCommand`, which is `shell.idle` arriving.

Ctrl+O is the user's answer while it runs, and it wins: any change to the terminal
that the app did not make itself (`terminalTaken`, told apart by the synchronous
watcher around our own two writes) means the terminal is where the user put it, so
the end of the command leaves it alone — a Ctrl+O that put the panes back stays
put, and so does one that opened the terminal for a look. The flags are per
command, and a submission is what starts one: a Ctrl+O made *between* commands was
about what came before it, so the next long command is given the screen as usual,
while a Ctrl+O made while the command runs keeps it where the user left it.

### Opening a file on a host is a copy here, opened here

A relay has no desktop of ours to open a file on: it can reach the host's own
`xdg-open`, but an ssh session usually has no display, and even one that does
would put the window on the machine the user is *not* sitting at. So the app
fetches the file over the same connection the panes and the shell already use and
hands a local copy to the system's default application (`src/main/openRemote.ts`).
`Shift+Enter` reaches for it on every remote file; `Enter` uses it wherever the app
has no preview of its own — an office document, an unknown type, or a clip that
needs an encode ffmpeg cannot run over the link.

The copy is a copy and is not pretended otherwise. It is **read-only** (`0400`, in
a `0700` directory, so another local user cannot read what came off a host) and
session-local: the tree lives under the app's temp root and is wiped on startup
and on quit. Editing a remote file stays F4, which saves through the relay, and
keeping one stays F5. The gesture has a ceiling — 64 MiB — because a keystroke
must not quietly pull gigabytes over a wan link; over it the notice says to copy
the file here first. A program is refused rather than handed to the local
association, by mode or by the shared name list in `shared/program.ts`: browsing a
host must not be one keystroke away from running a binary that arrived with the
click.

`fs:stat` gained `follow` for this (`Lstat` is still what a transfer asks for, so
a link is recreated as a link): a listing follows a symlink for `kind` and `size`,
so a link to a regular file opens by its target's bytes, while a FIFO or device is
recognised before a read could block on it. The copy itself is `fs:readStream`:
one request, and the host pushes a BLOB frame **per read syscall** — a 32 KiB
buffer, the ordinary `io.Copy` size, so a frame header is nine bytes of it. The
app is told about its bytes at a readable rate rather than once per frame (a
50 ms report); the fill creeps between those reports. `fs:readChunk` would have
been a request and a response per chunk — large chunks amortised the link's
latency but made the bar step by them — so a per-file copy got a stream of its
own. A slow write here blocks the frame pump and therefore the socket, so the
host is not asked to buffer the file. The relay version moved with the op.

While it runs, the entry being fetched draws the same bottom hairline the playing
row draws (`FilePanel.vue`; the wall's tile too, `ThumbnailGrid.vue`), in the same
colours, from the bytes reported over `open:progress`. It is up from the first
moment and outlives a copy that finishes in a blink by a moment, so the gesture's
answer is visible even on a fast link; a local open — which resolves at once —
draws none at all. The row the user made the gesture on is where the answer
belongs; the pane's notice is left for the failure. A PDF or a model copied for a
*preview* is the same per-file transfer, and draws the same hairline from
`preview:progress` (`remotePreview.ts`), so a slow preview says how far it has come
instead of only spinning.

### `F7` creates a directory, and the dialog takes a name rather than a path field

Making a folder is the sibling of `F5`/`F6`/`F8`, so it is the same shape: a key
stages a modal the app owns (`ConfirmMkdir.vue`, `mkdirOpen` in `App.vue`) and the
dialog's confirm is what acts. The field is a *name*, not a destination: the pane
the gesture was made on is where the folder goes (`activePane`), and the name is
what to call it — while a path typed there still works, resolved by main the way
the transfer dialogs resolve their destination (absolute as given, relative
against the pane). A dialog's path field has its leading `~` expanded against the
acting target's home before that resolution — this machine's for a local pane, the
host's for a remote one — so `notes`, `/tmp/notes` and `~/work/notes` all land
where they read, while `~user` is left as typed because a target answers only for
the running user's home.
`fs:mkdir` is deliberately *not* recursive: the gesture is "make this directory",
so a name that is already there is an `EEXIST` the pane reports through its notice
rather than a success that changed nothing, and a missing parent is a real error
rather than a chain of folders nobody asked for. (The transfers *are* recursive,
because there a folder destination is a place to put things, not the thing asked
for.) The resolved directory comes back, so the pane re-lists with its cursor on
the new folder, exactly as an in-place rename lands on the renamed entry, and
every pane showing that directory is muted around the operation (`beginSelfChange`)
so the folder it just made does not sweep as though a program had written it —
the same reason `mkdir foo` at the prompt is muted.

### Find file is a host-side walk, and its results are the pane

`Alt+?` is mc's Find file: a start directory, a name (a shell pattern or a plain
substring), optional text a file must contain, whether to descend, and whether the
comparison is case-sensitive. The dialog asks only that question and closes. The
matches take the **active pane** — mc's results panel — because a found row is an
entry to act on, not a message: the cursor, marks, sorting, `F3`/`F4`, `F5`/`F6`,
`F8`, `Space`'s size walks, the footer preview and the row menu all work on the
matches exactly as they do on a listing.

**The dialog's options are mnemonics, in mc's idiom**: an underlined letter pressed
with Alt, so a checkbox is reached without tabbing. The letters name what the
option does — **p**atterns, **C**ase, **R**ecursively — while Find and Close need
none: Enter and Escape are already what they do, and a second key for either would
be a key to learn for nothing. No control needs Tab either: the up/down arrows
step through all of them — the three fields, the three checkboxes, then Close and
Find — wrapping at the ends, without taking a letter away from an option. That is
also what keeps `Alt+C` for Case rather than for the pane's quick cd while the
dialog is up.

**The walk runs where the tree is.** A local search is `fs:find` in main
(`src/main/find.ts`); a remote one is `find:run` in the relay (`relay/find.go`).
The request carries a search id, the matches stream back as `find:hit` batches
while the host is still walking, and `find:cancel` stops the walk by that id. One
request and a host-side walk replace a listing per directory over the link, and
the walk deliberately does **not** go through `fs:list`: a search needs neither
the work-tree status nor the disk meter, and on a remote host those are a `git
status` and a `statfs` per directory. The measured difference on a 48 ms link is
the reason for the design: 1,063 directories and 35,002 files took 15.1 s through
`fs:list` at four in flight against 0.22–0.30 s host-side; a 2,000-file content
search took 25.1 s against 0.23 s; a 2,000-file repository walk took 5.0 s against
0.069 s, because every remote listing was also running git. Raising the old
client walk's concurrency to 16 only reached 4.4 s and 6.7 s, still latency-bound.

Both backends walk the same way. Entries are read by the listing's own reader
(`src/main/entry.ts` for main, `readEntry` in the relay): a symlink follows its
target for kind, size and mode, while the link itself stays marked. A symlinked
directory is matched but never descended — following one could walk back into the
tree it came from. A content search reads a regular file with the viewer's own
ceilings (8 MiB, binary refusal) and compares the text; files that match only the
name find and files that match its content find are the same set of rules. The
hide mode is deliberately not applied: a search asks what exists, not what a
listing leaves out. `FIND_RESULT_LIMIT` (5,000) stops a search whose answer is
"everything"; the pane's title says it stopped there. The mask is the pane's
`compileMask`, moved to `src/shared/selectMask.ts` so main can compile it too, and
`relay/find.go` ports its rules (`*`, `?`, a `[...]` class with `!` or `^`, an
unterminated class as a literal) so `*.txt` means the same on either side.

**The pane is the results panel, and its title carries the question.** `Find:`
draws the mask, the content when there is one, the three choices (`patterns` or
`substring`, `recursive` or `here`, `case` or `ignore case`) and the root it
started in, then how the search stands; a narrow pane gives up the root first,
and the chip's hover text has the whole question either way. The root carries the
pane's host when the files are not on this machine — `in laci@monda:/home/laci` —
because find mode hides the title's host chip: the title is the question, not a
place, and the path alone would not say which machine answered it. `state.find` is a
mode of the pane beside quick cd: the listing is held aside, the pane's `path`,
watcher and shell sync go on meaning the directory the search started in, and
leaving the results is a restore rather than a re-read. The two modes share one held listing, so a search
started over a quick cd list first gives the listing back, and quick cd over
results does the same. Results arrive in batches and are appended to `allRows` in
the order the walk found them: a search starts unsorted (`FindState.ordered` is
false), so the list reads as the walk's own trail instead of being re-ordered
under the cursor with every batch, and no header claims an order it is not using.
The first header click is what sorts the results — ascending, never a toggle of
whatever the listing behind the mode was sorted by — and from then on each batch
is folded in by that column, so a sort by size or modified keeps its promise while
the walk is still finding rows. The listing's own sort is stashed with its rows
(`browseListing`), so a sort chosen over the results does not follow the listing
back when the mode is left. A found row carries two extra fields: `findParent`,
the listing it was read from, and `findDir`, where it sits relative to the root
(the dim folder drawn after the name). Enter reveals — a file's folder with the
file under the cursor, a matched directory itself — and `navigateTo` is what leaves
the mode, so a reveal is one navigation and never a path rebuilt by cutting a
string. `Ctrl+R` re-runs the same search; Escape stops a running walk and keeps
what it found, and the next Escape gives the listing back. A delete or a move
drops the rows it took away (`dropFindRows`), falling the cursor the way a re-list
does; a copy leaves its sources where they are.

**A running search says where it is, not how far it has got.** A tree is walked,
not counted first, so there is no total a bar could fill against — a determinate
progress bar would be a lie with a percentage on it. What the host can honestly
say is what it has done and where it is doing it: `find:progress` carries the
directories listed, the files looked at, the matches found and the folder the walk
is in (`FIND_PROGRESS_MS` in main, `findProgressMS` in the relay, both 16ms — about
one report a frame keeps the counters and the folder being walked moving as
smoothly as anything else on screen), and the search's start time is kept in
`FindState` for the elapsed reading. That
is drawn as one status row above the listing: a spinner, `Scanning`, the match
count, the folder being walked, the directory/file counters and the elapsed time,
with a band travelling along the row's bottom edge (`styles/find-progress.css`) so
the wait reads as movement rather than a number that happens to be rising. The
title says nothing while the walk runs — repeating the count there would be the
same number twice — and carries the final count again once it ends, which is when
the banner goes.

An archive is the one place the results cannot go: the backends walk a real
filesystem, so the dialog says searching inside an archive is not supported yet
rather than pretending. The relay's `relayVersion` and the app's `RELAY_VERSION`
move together for the new operation, and the bundled relay is rebuilt with them.

### A transfer shows its progress, and can be parked in the title bar

The classic transfer dialog closed the moment it was confirmed, which left a large
copy running with nothing on screen to say so. So the confirmation is not the end
of the dialog: confirming a copy, a move or a delete starts a *task*
(`useTransfers`) and swaps the form for the same dialog showing how far it has got.
The task is the app's, not the pane's or the tab's, because a copy of a disk image
runs for minutes and must survive navigating both panes away, switching tabs, or
being parked.

The dialog is up for the operation itself and not a moment longer: it appears the
instant it is confirmed and is gone the instant the operation is over, with nothing
lingering — a delete that takes no time shows a dialog for no time. The one thing
that waits is a failure, which stays until it is dismissed.

**A `*` in the destination names each entry.** The field has always meant one of
two things — a folder to copy into, or, for a single entry, its new name — and a
mask is the third: a `*` in the last component stands for the source entry's own
name, so `*.backup` copies `report.pdf` to `report.pdf.backup`. It is the mask
Midnight Commander and Double Commander put in the same field, and it is the one
way a single `F5`/`F6` renames a whole marked set: every entry lands in the folder
the mask sits in, under its own name with the mask applied. Only the last component
is read (`../backups/*.old` is a folder and a mask; a `*` in a parent directory
stays a literal character), and a destination that ends in a separator still asks
for a folder by name, so nothing in it is a mask. The rule lives once for the app
(`shared/destination.ts`) and once for a host (`relay/fs.go`), since each side
resolves its own destinations; `RELAY_VERSION` moved for it, because it changes
what `fs:copy` and `fs:move` *take*. A packed tree is rooted at the name the mask
gives it, so a patterned copy into or out of a host keeps the stream rather than
falling back to the walked copy a plain rename needs.

**The bytes come from main, because `fs.cp` cannot report them.** `fs:copy` used
to hand the whole tree to `fs.cp`; it now walks it itself (`copyTree`), recreating
a link, streaming a file and counting the bytes off its `data`, and making a
folder, filling it and only then giving it the source's mode (so a read-only
folder does not refuse its own contents). A delete is the mirror (`deleteTree`):
it empties a folder child by child and removes it, unlinking a file at once, so a
long delete is watchable and stoppable where `fs.rm` reported nothing. Both weigh
the sources first (`measureCopy`, which counts the regular files as well as their
bytes) so the bar is determinate from the first chunk rather than a guess,
reporting as `fs:transfer-progress` against the id the task carries — the same id
a stop is routed by. A report says the bytes written, the files finished out of the
whole, and the entry in flight: that last is named by its path under the one being
handled (`copyCurrent`), so a folder shows `photos/img_0421.jpg` rather than only
`photos`. The reports are throttled to the display's frame (`TRANSFER_REPORT_MS`,
one per 1/60 s), as a size walk's are: a chunk can arrive faster than a paint, and
a report per chunk would re-render the dialog more than it can show. A move is two
passes: every rename is tried first and the entries a rename cannot cross a
filesystem for (`EXDEV`) are collected and weighed as a group before any of them
is copied — so the bar is determinate from the first file and the per-file entries
work, exactly as a copy's, rather than the total being discovered a file at a time. A
move within one filesystem is only renames and has nothing to report. A relay
answers its transfer in one piece, so a remote one is indeterminate and offers no
Cancel at all (`TransferTask.cancellable`) rather than a button that would do
nothing.

**It draws the job first, then the files the job is made of.** A copy of a tree is
two readings at once — how far the whole job has got, and which files the job is
made of — so the dialog puts the `Total` bar at the top and the stream of files
under it. The pair is the orthodox one — Midnight Commander's file operations
dialog "uses up to two progress bars", Double Commander's "two progress bars (for
the currently processed file and the general)" — but the file's bar is now one row
of a stream rather than a lone strip: a single `File` strip could only name
whatever was in flight when a report went out, one file out of hundreds of
thousands, while the stream shows the job as the sequence it really is.

The `Total` bar is a *readout*, not a bare strip: its count at one end and its
bytes at the other (`12 of 340 files` … `1.2 GB of 4.0 GB`), kept apart rather
than run into one line, and its percentage outside. The count is what makes a
transfer of many small files read as progress rather than as whatever single file
is in flight. The **ETA is folded into this bar** rather than given a `Time` bar of
its own: the time left belongs with what is left to copy, so it sits under the
percentage (`ETA 0:43`), labelled — a share of an estimate says little, and a bare
duration is not self-evident. Until the source has been weighed there is no total
to draw at all, since a `Total` of zero would read as a job with nothing in it. The
weighing phase takes the row's place, and it is the ghost: the files the walk has
found so far as rows — real paths and sizes, with no fill claimed, since none is
copied yet — under how many it has found. The numbers come
from main's `fs:measure-progress` (`measureCopy` fills a tally, `measureReporter`
throttles the event; a relayed source is weighed in one request and reports none),
and the rows are that tally's last few finds (`MEASURE_RECENT_MAX`). Before the
first file — or for a relayed source — the rows are pulsing shapes only. The caption
and the rows are real facts about the walk rather than decoration, which is what
keeps a long weighing from looking like a hang.

The phase wears the `Total` row's shape: a `Found` label, a readout bar carrying the
files found at one end and their bytes at the other, and the walk's pace at its
right (`107,056` over `files/s`) — the measuring counterpart of the copy's
percentage and ETA. A fraction cannot exist before the walk ends, so the band
travelling inside that bar takes the measuring orange, vivid at `warning/70` rather
than the copy's blue, and the pace is the reading. The header's top right names the
two steps — `1 Measure` and `2 Copy` (the mode's verb) — as separate chips with a
neutral arrow between them; one highlight pill hugs the active chip's measured width,
so it resizes as it slides beneath the arrow from one chip to the other, its colour
turning from the measuring orange to the writing blue (left, width and fill share a
400 ms ease-out transition). A
known total is what moves it from one to two, so a failure during measuring leaves
the first step current. The rows beneath are an
accumulating log — `MeasureProgress.found` carries the files found since the last
report (`MEASURE_FOUND_MAX` a batch), appended like the copy log's rows and kept in
the same `max-h-52` scroll container that follows the newest — rather than a fixed
window, so the walk's speed is visible file by file. The chips sit on a faint
`warning/10` tint, intentionally quieter than the band.

The ghost's row presentation is being compared in the running app: `Ctrl+Shift+M`
steps it through `chips` (shipped: soft `surface-2` rows), `outline` (outlined rows,
no track), `rail` (a plain list with the newest railed in the measuring orange) and
`filled` (the first design's thick empty bars, whose `bg-alt` track read as black
slabs on the dialog's surface). The chord is
claimed once in `App.vue` while a transfer dialog is in front, and the dialog flashes
the choice.

Under it, a container stacks one entry per file: each the row itself as a thick
bar, its fill running the whole width under the path and size, on a near-invisible
track with a quiet blue history and a brighter in-flight row — the copy bars settled
on this `quiet` shade rather than the original full-accent pair on a black track.
The rows are appended as the files start and scrolled to the
newest. Reports are throttled, so a fast walk starts several files between two of
them; the report
therefore carries the ones that started since the last (`TransferProgress.started`)
as well as the ones in flight now (`inFlight` — one for a walk, up to
`CROSS_CONCURRENCY` for a copy between two hosts), and `useTransfers` appends a row
per started file and finishes every row the report no longer names. So the log is
the stream rather than a sample of it, which the throttled `current` name alone
could not be. A row whose size the reporter never had (a compression entry) slides
while it is in flight; a finished row is whole whatever its size was — the next
file starting is what finished it. Rows above `TRANSFER_ROW_LIMIT` go, because a
tree can name hundreds of thousands of files and the container is a window onto
the stream, not a record of it. A reader who scrolls back keeps their place; an
append follows the newest only while the view was already at the bottom. The
container is left out when the job is one file — its row would be the Total bar
twice — and for a delete, where each unlink is a single step, as before. The bars
are squared off (`rounded-xs`) rather than pills, except the entries' hairline
bars, which are round.

**The fills move between reports.** Main reports bytes when a chunk has been read,
so the total drawn straight from the last report would step. `useProgressFill`
writes the total's fill as a CSS custom property every animation frame instead: it
creeps toward the last report at the rate the transfer has shown, held a short lead
past it and never claiming the end before the bytes are there. A frame of motion
re-renders nothing; the dialog's total and the pane's row/tile copy bar all read
the same kind of variable. A row's own fill is small and short-lived, so it steps
with the reports behind a short linear transition instead — there are as many rows
as files, and a composable per row would cost more than it could show. The
readings inside the total still show the real bytes.

**The dialog is the job's clock too.** The estimate is a reading of the Total row,
not a bar of its own: the time left sits under its percentage, and below the bar one
line carries the other two readings (`Elapsed 0:12 · 4.2 MB/s`). The rate is read
over a window that grows with the job — five seconds at the start, then a third of
the copy's elapsed time, capped at a minute — because a fixed short window never
settles on a tree of mixed files while a lifetime average stops noticing a real
slowdown. The window opens at the first byte, so the weighing does not dilute it, and
the copy-only average is the fallback until the window spans 1.5 s. The displayed ETA
is quantized (5 s steps under a minute, 15 s under ten, a whole minute above), so the
second-level noise of an estimate is not shown as a jumping number; the half-second
tick keeps the clock moving between progress reports, and
`TransferTask.startedAt`/`finishedAt` is the span it reads.

**A name collision is a question, not a failure.** The app never clobbered
silently, and still does not — but where it once reported `EEXIST` into the pane's
notice and left the entry, it now stops and asks. `copyTree`/`moveEntry` hold the
transfer on `askConflict`, which sends the renderer the two paths (and their sizes
and mtimes) and waits; `ConflictDialog.vue` draws that over the progress dialog —
`z-[60]`, the one thing the darkened backdrop must not hide — and the buttons are
the set Midnight Commander, Total Commander and Double Commander share:
**Overwrite / Overwrite All / Skip / Skip All / Cancel**, with a *folder* collision
saying **Merge** for Overwrite (the one that is there stays, and the source is
filled into it). The `…All` forms are remembered per kind in
`TransferControl.decisions`, so the same choice is not asked again for the rest of
the transfer; `cancel` stops it exactly as the stop key does. The arrows move
between the buttons (wrapping, `Home`/`End` to the ends), and `Skip` holds the
focus to begin with so a stray `Enter` replaces nothing. A copy skips rather than
clobbers when there is no window to ask. The mirror question is asked of a
move too — a rename would clobber silently on POSIX, so `moveEntry` checks the
target first, and a folder moved onto a folder merges by moving its children in one
at a time.

**What was skipped or failed is said in the dialog.** A collision answered Skip
leaves the entry where it is, so the outcome counts them (`CopyOutcome.skipped`)
and the dialog prints `N skipped` / `N failed` with the first failure's message
under the bars — the old pane notice sat behind the backdrop where nothing behind a
modal could read it. (A relay answers a transfer in one piece and cannot be asked
mid-copy, so a collision on a remote target still fails its entry, as before.)

**A stop takes the half-written entry back — or, for a delete, stops where it
is — and says so at once.** `fs:transfer-cancel` sets the task's cancelled flag and
aborts the file's stream (`AbortController`); main removes the entry a copy was
part way through, so a cancel leaves no partial copy the next attempt would refuse
as existing, and answers `EABORTED`. A delete has nothing to take back — what it
removed is gone — so it simply stops, leaving the tree half removed where it
stood. The pane does not paint a stop as its own notice — a stop is not an error,
and the dialog that asked for it says so itself. The dialog shows
`Cancelling…` and disables the `Cancel` button the moment the stop is asked for
(`stopRequested`, set synchronously), rather than waiting for main's answer: the
abort is a round trip through the copy and, for a large partial entry, a recursive
remove, and a dialog that sat still until then would read as a key that had not
registered. Entries already copied stay.

**Parking is a morph, and the buttons have keys.** `Background` — and `Ctrl+B`,
the key spelled once in `shared/transfer.ts` and shown as a chip on the button, so
the key and the button cannot disagree — swaps the dialog for a pill beside the
window buttons. `Escape` is the close of every dialog in the app, and this one is
no exception: a transfer that has already finished it simply dismisses, as one key
dismisses any other dialog, and a running one it stops — a job whose dialog is
gone has nowhere left to be shown, so closing it and leaving it running would be a
job nobody could see or cancel. A transfer that cannot be interrupted (a relay
answers its copy in one piece) is parked instead, since there is nothing to stop.
The `Cancel` button carries that stop, `Esc` (`TRANSFER_CLOSE_KEY`), and it takes
the half-written entry back. The dialog's card and the pill carry the same
`view-transition-name`, and the swap runs inside
`withViewTransition`, so the browser flies the one box to the other while the rest
of the window holds still; the pill lands in the `TitleBar`'s `tasks` slot,
leftward of the window buttons.
A pill is an icon, the entry's own name (or `N items` for a set) while the job
runs, the percent and a small meter: a percent with nothing to attach it to says
only that something is moving. Its tooltip is where the whole subject is readable
(`transferTooltip`): the phrase, then `From:` and `To:` — the entry's own path for
a single one and the pane it was taken from when there are many, and the resolved
destination once main has answered (the named one until then). Clicking a pill
restores the dialog the same way — and so does the keyboard, because a pill nobody
can reach without a pointer is a pill half the app
has lost: `Ctrl+B` (`TRANSFER_PILLS_KEY`) jumps to them (the first takes focus),
the arrows move between them and `Enter` restores the focused one, exactly as a
click would, with `Escape` coming back to the panes. It is claimed with the panes'
keys rather than above an expanded terminal, so a real shell keeps its `Ctrl+B`
(readline's backward-char). A transfer that finishes takes its dialog — or its
pill — away at once, whether it was in front or parked; one that *failed* waits,
because a failure is the one outcome the user has to answer.

### `Space` on a folder walks it, and the row says how much is in there

A listing can answer a file's size from its own metadata and cannot answer a
folder's at all: what a folder holds is the whole tree under it, which is a walk
rather than a stat. So the size column stays blank for a folder until the user
asks — `Space` on the row — and `fs:dir-size` answers with the total in bytes
(`directorySize` in `main/ipc/fs.ts`). The walk is deliberately *not* a `du`
clone: it never follows a symlink, because a link back up its own tree would make
it endless and because the question is about the folder itself, so a link is
counted as the link it is, exactly as `du` counts one. An entry it cannot read is
skipped rather than failing the answer, so a folder with one protected
subdirectory still reports the rest.

The answer is kept by path in the pane (`state.dirSizes`), not written back into
the entry: a `DirEntry` is the listing's own metadata and a walk is a separate
question with a separate lifetime. It is asked in the background and the cursor
steps to the next row immediately — the gesture is "size this one and move on",
so holding `Space` walks a column of folders while the rows fill in behind the
cursor. The `..` row is that gesture's widest form: `Space` there starts a walk
for every folder in the listing and leaves the cursor alone, because the row is
not a way down into anything and there is no "next" it could mean. `Shift+Space`
there asks the same question and orders the answer: the listing is sorted by size,
largest first, so the folders taking up the room come to the top while their
totals land. That order is the gesture's rather than the pane's — `sortBySizeDescending`
sets aside the sort it found and `navigateTo` puts it back on the way into the next
directory, so a size ordering of one folder's children is never inherited by
another. A header click after the gesture is the user's own order, and the saved
one is then dropped rather than put back. The rows then fill in independently,
each with its own bar if its own walk outlasts the delay.
The row does not sit at `…` until the end: main sends the running total
back as `fs:dir-size-progress`, throttled to one report per frame — about sixty a
second, so the row counts up as smoothly as the display can draw it — rather than
one per entry, and the pane writes each report into the same map the final
answer lands in. So the number counts up while subdirectories are being
traversed, and `…` is only what a walk shows before its first file is counted.
Report carries the folder's path, and the pane takes only those for folders it is
still sizing — that is what keeps another pane's walk, or one for a folder this
pane has already left, out of its rows. A size belongs to the listing it was
asked from: `navigateTo` clears the map and bumps a run counter, so a walk
started for the folder the pane just left cannot land in the new listing's rows,
exactly as marks and the filter do not cross directories. `refresh` leaves the
map alone — a write in the pane's own directory says nothing about the contents
of a folder below it.

A walked total is what the size column *sorts* by as well. `sizeFor` in
`useDirectory` reads `state.dirSizes` for a folder and falls back to the entry's
own metadata size for one that was never asked about, so a size sort orders a
folder by the number its row actually shows. The fallback is the point of the
whole thing: the blank is "not asked", not zero, and ordering an unasked folder as
an empty file would be a claim the column never made — so an unsized folder keeps
the place its metadata earns, and a walk is what moves it.

And the order keeps up with the walk while it runs. A size sort is re-run as the
running totals land, not only when the walk ends, because watching a folder's
total climb while the listing holds its old place is the one thing a live total
makes look wrong. It is pinned to the animation frame: every report that lands
between two paints is folded into one sort drawn before the next, so the order
follows the count-up at the display's rate — about sixty re-orders a second during
a steady stream — without ever sorting more than once per frame. Each re-order
keeps the cursor on the entry it was on (`applyFilter`), so the rows move around
the cursor instead of under it, and the one-pass `Space` gesture survives the
reordering it causes.

The work is shaped for the fs thread pool, not for fan-out. A walk keeps a batch
of `SIZE_STAT_BATCH` (12) `lstat`s in flight per directory, so a folder's stats
are not a chain of one-syscall waits; that is what actually reduces wall time,
because a stat is mostly latency. Fanning out every folder at once would add no
parallelism past the pool's four threads — it would only queue, multiply the
per-walk `readdir` arrays and progress messages, scatter a mechanical disk's
seeks across many trees, and make every row crawl instead of finishing in order.
So the pane allows `SIZE_WALK_LIMIT` (2) walks at a time and queues the rest
(`queueSizeWalk` in `useDirectory.ts`): two walks with a batch each already keep
the pool full, the rows fill in the order they were asked, and a queued folder is
marked `sizing` from the ask (so Space cannot ask twice) while its bar's timer
starts only when its slot is reached — a wait in a queue is not progress. A folder
that already had a total keeps showing it while it waits, but dimmed
(`sizeStale`): the number is the previous answer, not this walk's, and the dim is
what says so until the walk starts and the running total takes the column. That is
the difference between "this is what I found before" and "this is what I am
finding now", drawn in the one place both would otherwise look identical.

Escape takes the walks back, because they are the only thing the app still does
in the background. `stopAllSizeWalks` drops the queue by bumping a shared epoch,
tells main with `fs:dir-size-cancel` (a flag per walk, checked between stat
batches — a `readdir` already in flight cannot be un-read), and calls each pane's
`stopSizing`. Each pane bumps its own run so an answer still on its way is
ignored, clears `sizing`/`sizeSlow`, and restores the size the row showed before
the walk started (`sizePrior`), or blanks it if it had none: a partial sum that
stops with Escape must not be left looking like the folder's total. The gesture is
global on purpose — walks belong to panes of workspaces that may not even be on
screen, and one Escape meaning "stop that" is simpler than a per-pane rule nobody
can see.

A long walk says it is still going with a bar, because a walk is indeterminate:
the total is precisely what is not known yet. It is a 2px bar sliding along the
bottom edge of the size cell (`styles/size.css`), clipped to the cell, so it
never widens the cell and no part of it ever shows beside it — the number keeps
its place and the date column does not move, the same promise the git dot makes.
The bar is not shown from the first moment: it appears only once a walk has run
for about a third of a second (`SIZE_BAR_DELAY_MS`), because a folder of a few
files is walked faster than the eye catches and a bar that blinked for it would
say nothing useful. So the rule is: a quick walk shows only its answer, and only a
walk long enough to wonder about earns the bar. The bar's own `sizeSlow` set is
separate from `sizing` — the walk itself — so the delay is a display matter and
not a second guess at when the walk started.

`Space` reaches this only after the clip call has declined: a display or a footer
preview under the cursor keeps `Space` as play/pause, and a file, an empty folder
or a listing with no folder in it leaves it to the shell, so no key that already
meant something lost it.

### The size column reads as a heat, above a megabyte

The number in the size column is drawn in a colour read from the number itself
(`sizeColor` in `lib/format.ts`): plain `text-fg` up to a megabyte, then a ramp
from amber through orange to red as the size grows toward a terabyte. It answers
the question a file manager is asked most — *what is taking up the room* — with
the eye's own scan down the column instead of a sort. The ramp is over the
*logarithm* of the size, not the size, because files span orders of magnitude and
every doubling of a big file should move the colour the same distance; a linear
ramp would leave everything below a gigabyte indistinguishable and spend its whole
range on the handful of files above it. It is a colour chosen per entry rather
than a class, for the same reason `lib/gitMark.ts` keeps its palette in code.

The floor is deliberate: a listing's ordinary rows are small files, and colouring
all of them would make the column noisy while saying nothing, so the heat is
reserved for what is worth spotting at a glance. A folder's column is walked, not
known, so it takes the heat only once a total exists — and while a recalculation
is still queued the row keeps the plain dim (`sizeStale`), so an old answer is
never dressed as a fresh one. The footer's own size, under the cursor, is the same
number and takes the same colour. The colour rides an inline `color` on the size
span, so it goes on reading as itself on a marked or cursored row's band, the same
promise the runnable green makes.

### The date columns read as a freshness heat

The modified, accessed and changed columns colour their text by recency
(`dateColor` in `lib/format.ts`), in bands that line up with the relative date's
own words: green for the first minute, lime for the rest of the hour, amber for
the rest of the day, orange for the week, orange-red for the month, and the
column's plain colour after that. It is the size column's heat turned around in
time: the freshest entries stand out with a glance down the column, the colour
cools as the entry ages, and nothing shouts about a file that has been sitting
there for months. The footer's modified time is the same timestamp under the
cursor and takes the same colour.

Anything under a minute reads as one constant word (the formatter's `now`),
never `3 seconds ago` counting upward. A file being written has its mtime
advance on every refresh, and a fresh row whose date ticks second by second
reads as though the column itself were unstable; the age is still one hover
away in the exact timestamp, seconds included.

### The status bar says whose the row is

The footer's right group reads the row the way `ls -l` does — permissions, then
`user:group`, then size and date — because "what is this, who owns it, how big is
it, when did it change" is one question asked in one glance at a file. Ownership
is the half a listing cannot answer by itself: stat gives the numeric ids, and a
name is a lookup. It is resolved in main (`src/main/identity.ts`), where
`/etc/passwd` and `/etc/group` are read once and kept, so a directory of ten
thousand files pays for a handful of map gets instead of a lookup per row.

An id nothing names shows as its own number. That is not a hole to fill with a
`getent` call: a name can live in a directory service those files know nothing
about, and spawning a process per id would sit on the listing's hot path to learn
it. The number is what the metadata really has, and showing it never delays a
listing. For the same reason a **remote** target's ownership is resolved on the
far side, by the relay, rather than shipped as ids for the app to look up here:
a uid means what *that* host says it means, and its `/etc/passwd` is the only
place that answers.

It is also a column type — **User** and **Group**, separately — but not one a pane
starts with. The footer already describes the cursor's row whole, so ownership is
there for the asking without costing a column's width; the columns are for the
directory where ownership *is* the question, and there one column per question is
what makes them useful, since "who wrote it" and "what a group shares" are asked
apart and sort apart. They lead their width like the name does, because a name
reads from its start while a number reads from its end, and a name too long for
the column is cut with the hover holding the rest — the same bargain the size and
mode columns strike with their own widths. Both order through the listing's
collator rather than by id, so `alice` comes before `bob`; a row with no name to
offer — an entry inside an archive — sorts as the empty string, as it draws, and
collects at the top. Entries with no identity at all still draw nothing in the
footer's span, because an archive's entries are not files of any filesystem and a
quick cd bookmark is a path rather than a row.

### The status bar wraps instead of overlapping

The strip's words are two groups — the listing's count and whatever player is up,
and the cursor row's description — and they share one wrapping line. A pane too
narrow for both drops the description onto a second line, and the strip takes the
height that line needs: its height is a minimum rather than a fixed size, so the
preview's 24→72 growth still animates while a wrapped bar sits a little taller
than either. What breaks the line is the pane's own width, never the window's —
which is why the mode, the owner and the date are always drawn. A breakpoint
measuring the window hides them in a narrow pane of a wide window, precisely
where the status bar is the only place they show at all; wrapping answers the
space the pane really has, and the two groups never draw over each other.

## Git status

### Git is asked, not reimplemented

The panes read a repository's status by running `git status --porcelain=v2`
(`src/main/ipc/git.ts`), the same way a clip Chromium cannot play is transcoded by
running ffmpeg: an external binary this app can do without, gated behind a probe
(`MC_GIT` names one that is not on `PATH`), and answered with nothing drawn when it
is not there. A library was the obvious alternative and was measured before being
turned down. `isomorphic-git`'s `statusMatrix` takes 23ms on this repository's 70
files and 380ms on a 9,409-file work tree, where the binary takes 1.2ms and 10ms
for the same answer — and forking git at all costs 0.7ms, which is not where a
status read spends its time. Status is index-parse, tree-walk and `lstat` work that
git does in C with index v4, `core.untrackedCache` and `core.fsmonitor` behind it,
and the JavaScript one redoes all of it with none of those caches, so the gap
widens on exactly the repositories where it would matter. `nodegit` is worse: a
native module would need `electron-rebuild` and a libgit2 in the package, which is
the thing node-pty is praised here for *not* needing. The binary is also the more
truthful reader — it detects renames (the library reports a staged rename as a
delete plus an untracked add, so the `R` a file manager most wants is simply
absent), it has a vocabulary for unmerged paths, it understands worktrees and
submodules, and every one of those stays right as the user's git version,
gitattributes and configuration change. The fear a library would answer is forks
per file, and there is no such thing: porcelain answers for the whole work tree in
one call, so it is one fork per repository per refresh.

Two flags matter more than they look. `--no-optional-locks` (with
`GIT_OPTIONAL_LOCKS=0` in the environment) stops the read from refreshing the index
in place: without it, asking git a question rewrites the index, races the user's own
git and every editor open on the same work tree, and fires our own watcher for a
notification about nothing. `-z` is what lets a path hold a space or a newline
without being quoted, and it is what makes a rename's origin an unambiguous field.
`maxBuffer` is raised well past `execFile`'s 1 MiB, because the status of a large
work tree is precisely the output that outgrows it.

### A row's mark is a dot on its own icon

A row git has something to say about carries a small dot on the corner of its icon,
in the colour the status carries: amber for a modification, green for an addition or
an untracked path, red for a deletion or a conflict, blue for a rename. It is filled
when the entry itself is what changed and a ring when the folder merely holds what
did, so "this file" and "inside here" are told apart without reading anything beside
them.

The colour is the whole of the mark, which is what makes it free: a dot costs no
width, so the listing's columns never move and no row has to reserve space for a
character it might not have. It also cannot live on the *name* — green there already
means runnable and gold means marked, and a broken symlink's target is red, so a
fourth meaning in the same place would be a collision rather than a feature. The
palette lives in `lib/gitMark.ts` beside `fileIcon.ts`'s for the reason it does
there: it is chosen per entry, from what git said about it, so it cannot be a class.

What a colour cannot say, the title and the footer do — words are what a dot has no
room for, and both of those places have room. Git's two status characters are still
what all of it is *read* from, the pair being what tells one modification from two;
they are simply not drawn, because a row's width is worth more to the listing than a
repetition of what the dot already says.

### A folder shows the best of what is inside it

The pane does not ask per row. `buildGitView` turns one status into a `Map` of
changed absolute paths and another of every folder holding one — rolled up in main's
own terms at build time, so a row's mark is a `Map.get` and the window's thirty rows
cost nothing. A folder's mark is the most interesting thing beneath it — a conflict
before a staged change, a staged change before a deletion — with the count in the
title. A deletion's own row is there while the deletion is uncommitted (see the
next note), but the roll-up is still what speaks for it from the folder that holds
it, and the only thing that can say anything at all about a deletion further down.

One case needed care: git reports a *wholly* untracked directory as a single
`/`-suffixed record rather than listing the files in it, which is cheaper and is
what the folder's own row wants — but a pane standing *inside* that directory then
has nothing of its own to go on, while everything there is untracked. So those
directories are remembered as a set (`GitView.untracked`) and a row walks its path
up to the work tree's root to find one, one lookup per level. A pane inside a
brand-new project therefore says `??` about everything, which is exactly what is
true of it.

The mark is read off the same window as the rows (`visibleRows`), so a status read
landing re-renders exactly the rows it could mark, and the pane holds it raw
(`markRaw`) because it is replaced whole and never edited — there is no reactive
path inside it worth paying for.

### A deletion keeps its row until it is committed

A listing is the directory, which is exactly why a deleted file used to vanish the
moment F8 removed it: there was no entry left to draw, and the folder's roll-up was
the only trace a deletion had. That is a poor answer for the one status a file
manager is most likely to produce — the user asked for the delete, and the pane
should say what became of it — so the status also supplies rows now.

`deletedPaths` turns git's records into the rows a listing lacks: every tracked
path under the pane's directory that the directory no longer holds, and one row
for the shallowest missing ancestor, because a deleted folder has no record of its
own and would otherwise leave nothing at the parent but a roll-up ring. The row is
the listing's own `PaneEntry` marked `absent` — the flag the commit list already
used for a changed path with no metadata — so every reader that asks a row about
its bytes (the preview, the tile, the size, the columns, the footer) answers
nothing without being told again. What is new is the drawing: the name struck
through and dimmed, in the listing and the wall, and the same strike in the commit
list, which had kept its deletions all along without saying so.

The rows are derived, never stored. `buildRows` merges them into the sort, so the
cursor, the filter, the wall and the commit gesture's scope treat them as rows;
`syncGhostRows` rebuilds the listing when a status read changes which paths are
deleted, and only then — a status read that merely says a file was edited must not
rebuild a ten-thousand-row listing. A mode holding the listing still (quick cd,
find, the commit list) cannot take that rebuild, so `ghostsStale` carries the news
and `restoreListing` re-derives the rows on the way out; a commit of a deletion
therefore leaves no ghost behind.

They are rows, not files, and every gesture that expects bytes refuses them by
name (`refuseDeleted`): Enter, the three openers and rename take the cursor, while
a transfer takes the marks when there are any — and a marked set holding a deleted
row is refused whole rather than quietly losing that row from the copy, because a
mark is a promise about what F5/F6/F8 act on and the footer counts it.

Being markable is the point, in fact: a mark on a deleted row is how `Ctrl+G` is
narrowed to that one deletion, so the row is marked by hand (`Insert`, the right
press) and kept marked across a re-list. In a listing the sweeps keep their own
meaning — `*` and `+` are a picking of things to transfer, so they leave a
deletion out when they mark — while in the commit list a deletion is a target like
any other; both do take marks away, so a set made for the commit is never stuck.
The row's menu carries the two things it can do: commit it (the commit list,
narrowed by whatever else is marked) and restore it.

Restore is as much the point as the strike is: a mistaken F8 in a repository is
undoable until it is committed. `git restore` is not one command for the case,
because the content to put back depends on which side still holds it — the index
when it has the path (a modification staged and then deleted comes back with the
staged content, not HEAD's), HEAD on both sides when the index already says
deleted. Main reads the status once and splits the records that way, which is also
what lets one folder row restore a mixed tree. An unmerged path is refused rather
than resolved, and a remote pane cannot restore at all — the relay has no such op,
exactly as it has no commit — so there the row is the visibility and the terminal
is the work.

There is deliberately no checkbox on the delete dialog. F8 in a work tree already
*is* a git deletion, and `Ctrl+G` stages and commits it with `git add -A`, so a
checkbox could only pre-stage the same thing; `git rm` itself is a second
semantics (it refuses a modified file without `-f`) inside a dialog that already
asks one question. What the dialog does say, when its pane is in a work tree, is
what the row will do: a tracked entry stays, struck through, and can come back
until it is committed — while an untracked one is gone.

### The status bar says in words what a row's dot says in colour

The footer's right group already describes the row under the cursor — its mode, its
size, its date — so that row's git mark belongs there too: a dot carrying the
status's colour, and the status itself to the right of it. A dot on a 22px row has
no room for words, so this is where they go, and the row's own full label is in the
footer's title for where even these run out. The dot is drawn the way the row's is
— filled when the entry is the thing that changed, a ring when the folder only
holds what did — so "this file" and "inside here" read the same way in both places.

`markSummary` says it in as few words as a status bar has room for, which is a
second form of the mark rather than the same one clipped: a rename's origin and the
difference between one modification and two are the title's business, not the
footer's, and a folder's dot says the kind so its words need only count. A row git
has nothing to say about shows nothing at all, which is what keeps a clean
directory's footer as quiet as its rows.

### The work tree's HEAD is the pane's, not the app's

The title bar carries the branch — or `detached@<short sha>` — with how far HEAD has
drifted from its upstream. Per pane, because the two panes can be in different
repositories, and in the title's own colour rather than the gold the marks take, so
nothing up there competes with a selection further down. It is what makes a
repository visible in a *clean* directory, where every mark is blank by design.

Beside it sits how dirty the tree is, as one count with a dot in the colour of the
highest thing in it. That count is the *repository's*, not the directory's and not
the cursor's: the branch name is already an answer about the whole work tree, and a
count answering about a corner of it would read as a contradiction with the name it
stands beside — which is the whole difference between this and the footer, whose dot
and words belong to the row under the cursor. It counts *entries*, not files, because
a wholly untracked directory is one record naming however many files are inside it,
and finding that number out would cost exactly the read the collapse exists to save.
The breakdown the count has no room for is in the chip's title, where the kinds are
counted so that no entry lands in two of them — "staged and changed again" is its
own kind rather than a member of both — and so they add up to the count beside them.
A clean tree adds nothing at all: the branch is then the whole of what there is to
say, and a repository with nothing to report should not have to be read twice to
learn it.

### Watching what git thinks, and the writes it does not see

A stage, a commit or a checkout moves nothing in the directory the pane is listing —
it moves `.git` — so the directory watch cannot see it and a second watcher does
(`git:watch`, refcounted per work tree like the directory watch, debounced the same
way because a `git switch` is a burst). It watches the git directory itself, which
is where `index` and `HEAD` live, and the shared `refs/heads`, because a branch ref
can be rewritten without either of those moving. A pane re-targets that watch only
when it moves to a *different* work tree, so walking between a repository's folders
does not close and reopen main's watchers at every step.

The other direction is the subtle one. A file written in a directory the app already
watches changes the repository's status too, and the pane that should hear about it
may be looking somewhere else entirely — so the directory watch calls back into the
git side (`noteDirectoryChanged`), which drops the repository's cached answer and
tells every pane watching that work tree. That, plus a short freshness window and
in-flight sharing so two panes refreshing together cost one status read, is what
keeps the two panes honest about each other's edits.

### Committing and pushing is a chord, not a function key

The app reads git state everywhere but wrote none of it until the commit gesture:
`Ctrl+G`, or a click on the pane title bar's git chip, stages the changed entries
the user marked on the pane, commits them, and pushes when the branch has an
upstream. The key is a chord rather than an F-key on purpose. F5–F8 are the orthodox
file-operation canon (copy, move, rename, mkdir, delete) and **F9 is the menu bar** in
every file manager of that family — Norton Commander, Midnight Commander, FAR, Double
Commander all put `PullDn` there and `Quit` on F10. Committing a repository is a
*command*, not a file operation, so the orthodox home for it is a menu; until this app
has one, the gesture takes a chord of its own (`Ctrl+G`, claimed below the
expanded-terminal check like `Ctrl+R`, so a real terminal keeps readline's own
`Ctrl+G`). F9 stays clean for the menu bar a later pass can build.

The gesture has two steps, both on the same key, because a commit needs something
to commit *and* a message, and the question "which changes?" is a selection rather
than a form. On a listing `Ctrl+G` puts the work tree's changed entries on the
active pane as a **commit list** — a mode of the pane like quick cd and find,
built from the pane's own `GitView` through `lib/commit.ts`, so it and the row dots
cannot disagree about what changed, and drawing on both halves of the view, `files`
*and* `untracked`, because git reports a wholly untracked directory as one
`/`-suffixed record that the listing's roll-up keeps out of `files`: a tree whose
only change is a new folder still counts as a change in the chip, so the list has to
name that folder or it would call the tree clean. Every entry arrives **marked**, so
the common case ("commit what changed") is one more keystroke while a partial commit
is a matter of unmarking rows with the listing's own marks (`Insert`, right-click,
`*`, `+`/`-`). A selection already on the pane **narrows the list to the changes it
holds**: a marked file is itself, a marked folder carries every change under it, so
marks made on the listing are the commit's scope rather than decoration. A selection
with no changed entry in it does not open an empty list — it is refused with the
pane's notice (`The selection contains no changes to commit`), which is the answer
to "commit these" when none of them changed. The pane's path, watcher and shell sync
go on meaning the directory behind the list; `Esc` gives that listing back exactly
as it was, marks included, because leaving a question is not answering it. A commit
that *lands*, though, spends its scope: the listing is given back and then its
marks are cleared (`leaveCommit`, then `clearSelection`), so a gold band cannot
linger over an entry whose question has just been answered — and a push that fails
after the commit does not put them back. The list keeps
**the pane's own columns** and sorts by them: each changed path's metadata is read
on entry through the listing's own reader (`fs:stat-entries`), in batches, so the
size, date, mode and owner columns mean what they mean everywhere — a path git
reports as deleted has none, its columns stay blank rather than showing zeros, and
its name is struck through as the listing's own deleted rows are. The row is
`unread` until that metadata read answers, so the strike appears when the path is
known gone rather than while the read is still out.
It keeps the pane's **view mode** as well: `Alt+T` turns the list into the wall of
thumbnails like any other set of rows, a changed image, clip or PDF drawn from its
own file where one can be read and a path that is gone drawn as its icon, and
`Alt+T` again gives the rows back.
Above the header sits an instruction bar saying *step 1 of 2*, that every entry is
marked and that unmarking is how to leave one out, with the commit and back doors
beside it as buttons carrying their keys: the mode is a selection rather than a
form, so what the next step is has to be on the pane, not in a tooltip.

The same key on the list (or a click on the title bar's git chip) asks for the
message of what is still marked. That dialog lists nothing: the entries are on the
pane behind it, where they were marked, and the form says only how many paths it
will take. Confirming stages exactly those paths (`git add -A -- <paths>`, so a
selected deletion and a selected new folder go the same way as a modification) and
commits the index. A deletion that is *already* staged is left out of the add: the
path matches no index entry and no file, so git would refuse the whole batch with
`pathspec ... did not match any files` — the case a retried commit hits after an
earlier attempt staged the deletion and then failed in its hooks. The commit still
takes that deletion from the index, which is where it already is. The marks are a
staging set only *while the list is up*, which is
what keeps the old objection to reusing them intact: on a listing a mark still means
"this is what F5/F6/F8 acts on", and in the commit list the file operations are
refused rather than given that second meaning — the row menu offers Commit, Mark and
View there instead. The pane's preview strip keeps working in the list too — only a
row whose path is gone (a deletion) has nothing to show — so a changed image, clip,
PDF or model previews while the selection is made, exactly as it does on a listing.
A path outside the work tree is refused rather than dropped, and a list with no
entry marked asks for no commit rather than silently taking the cursor row.

The message field itself starts with a derived default (`defaultCommitMessage`)
built from the *marked paths*, never the calendar — a lone added entry is named, a
directory as its contents glob (`2026-11/* added`, since a bare `2026-11 added`
could as well be a file) and a file as itself, while anything mixed is counted by
kind with zero kinds left out and led by the folder all the changes share when there
is one (`2026-11/ 3 added, 1 modified`) — and it opens *selected*, so typing replaces
the guess whole while a click or an arrow keeps it to edit. Enter starts a line and
Shift+Enter commits — a plain textarea's keys with the commit on the chord, since
composing is the usual intent and firing is deliberate; a bare Enter while the whole
prefilled message is still selected appends *after* it rather than wiping it, and
Enter on a focused button is left to that button, so Enter on Cancel still cancels.
The message travels as a single `git commit -m` argument rather than on stdin: a
multi-line string is one argv element, git takes its first line as the subject, and
nothing has to be quoted. A commit that landed closes the list with the dialog, and
a partial one leaves the rest of the work tree for a second `Ctrl+G`; a failed
commit keeps the dialog open with the message intact.

It is a *local* write. The relay carries `git:status` and `git:fileBase` so a remote
repository is browsed and marked like a local one, but it has no commit or push op,
so `remoteGit` answers `ENOTSUP` and the gesture is offered only for a local pane —
the notice says where a remote repository is actually written to (the terminal the
relay runs). The push runs with `GIT_TERMINAL_PROMPT=0`, the same setting a status
read uses, so a credential that is not already cached (a credential helper, a loaded
key) fails fast with git's own message rather than hanging on a prompt nobody can
answer; that message lands in the dialog, and a push that fails *after* a commit
succeeded lands in the pane's notice, since the commit is done and only the push is
left to retry. A commit that failed keeps the dialog open, its message intact.

Both writes tell the panes the same way a directory write does (`noteRepoWritten`:
drop the cached status, notify every watcher), so the chip's count and drift and the
rows' dots refresh without the renderer doing anything — though the `.git` watcher
would usually have caught it anyway.

The dialog is not a still form while it writes. Main reports the gesture's phase as
it runs (`git:progress`), and the footer says what it is doing — `Staging 312 of
1,200 · 0:12`, `Committing · 0:19`, `Pushing 45% · 0:23` — while a 2px line along
the card's bottom edge carries the bar. The line fills only where there is a
number behind it. Staging counts the paths whose `git add` batch has landed; a
`done` of zero is the first batch still in flight, and the line sweeps rather than
sitting at nothing, so a selection of fewer than a batch is never a contradiction
on screen. The commit itself has nothing to divide by — its hooks may run for as
long as the user's own scripts like — so the line sweeps. A push is the one phase
git will quantify for itself: `git push --progress` writes the percentages to
stderr as the remote takes the objects, main reads that stream and reports the last
`Writing objects: N%` as the line's fill, and the phases before it (enumerating,
counting, compressing) stay motion. The clock beside the phase counts the seconds,
so a silent hook still reads as working rather than as a hang. The events go only
to the window whose dialog asked, and only the local machine writes repository
history, so a remote target never emits one.

## The preview footer

### Images

The footer grows to fit a thumbnail read through `fs:read-image`, which is the only
way to show a file the renderer has no URL for: the extension->MIME map lives in
`src/shared/image.ts` so both sides agree on what is previewable, main returns a
`data:` URL (the renderer CSP allows `img-src data:` but not `file:`), and
`FilePanel` reserves the space from the moment the cursor lands on media — the
extension says it is, before anything has been read — so stepping between clips
never collapses the footer and pushes the list back up.

The strip itself moves between its two heights — the 24px status bar and the 72px
one carrying a preview box, both of them minimums, since a bar whose words have
wrapped takes the second line's room — and only its *growth* is animated, because
only that can be: a strip shrinking sweeps down over the very rows it is
uncovering, so a cursor landing there would sit behind it for the length of the
animation, and keeping the row clear of it instead would leave the listing
scrolled up past where the cursor's own move put it — a scroll nothing would ever
take back. So the strip snaps smaller, and the move that measures the listing's
room (`scrollRowIntoView`) is the one the instant resize decided.

Growing sweeps the same way, but the room it takes is room the cursor row needs
anyway, so there the reveal is the answer: the listing's own change of size is what
keeps the row clear of the strip as it arrives (`onListResize`), which is what makes
a move onto media near the bottom land with the row visible however much the strip
takes — and it is deliberately one-way, since a listing that has just *gained* room
must not be scrolled up for room it is regaining. That reveal is the *strip's*
alone, and `onListResize` tells the two causes of a resize apart by the footer's
own height: the pane's box changing — the terminal taking room for a program and
giving it back — must leave the view alone, since nothing in the listing moved and
the reveal would scroll the view down into the shrunken pane with nothing to bring
it back.

What the strip may not do either way is move the rows: its height is the listing's
height, so as it gives its room back the view's bottom edge moves, and the browser
keeps the view where it is rather than show blank below the content, which would
drag the rows down with it. The listing therefore carries a band at its end
(`listSlack`), measured by the move that is about to change the strip from the room
the listing has or is about to have — whichever is more, since a strip on its way
out has not given anything back yet — and only ever as wide as the scroll past the
listing's end is, so a listing that is not sitting at its end has none and the band
is never more than the strip's own growth (`FOOTER_GROWTH`).

Inside that space the box is held at the shape of the row just left until the new
one is known, so it neither blinks between rows nor is ever drawn at a shape it is
about to leave; only the first media row of a run, whose shape has never been
known, shows a bare spinner in the reserved space instead. The box is then drawn at
the picture's own shape: `fs:image-size` reads only the header
(`src/main/imageSize.ts`, no decode), so the box is the right ratio with a spinner
in it before the image arrives, and nothing jumps when it does. That probe is
issued on the cursor move itself, while the read waits out the settle delay, and
the box is held back until it answers: deferring the probe with the read left the
ratio-less default frame on screen for the whole settle delay, flashing a wide box
on the way to every preview, and a header read is cheap enough to run for each row
a key repeat passes over. The probe is also the reason a rotated photo is framed
correctly: it folds in the JPEG's EXIF orientation, which is what the browser will
apply when it paints. A format the header cannot be measured from (AVIF) leaves the
box at its cap and the image's own ratio is adopted once it renders.

The read itself waits for the cursor to settle (`PREVIEW_SETTLE_MS`, re-armed by
every cursor change): reading each row a held arrow key passes over stalls the
renderer on a large data URL — and main on a large decode — and the input being
handled is what pays for it, which is exactly the choppy cursor movement that
produces. The read is keyed by path *and* size/mtime and token-guarded, so an
external rewrite reloads while a slow read for a row the user has left cannot land
on the newer one, and main keeps the last few previews (bounded by bytes and by
count) so scrolling back over a folder does not pay for the same image twice. A
mapped extension that still fails to decode (a truncated PNG) clears the preview
through the `<img>` error handler and releases the space — the bar shows nothing
rather than a broken frame. Size is handled in main rather than refused: a file up
to 16 MiB travels as its own bytes — so an animated GIF stays animated, an SVG
stays vector and a JPEG keeps its EXIF orientation — and anything larger is decoded
with `nativeImage` and downscaled to 512px, so the payload stays small however
large the source is. That decode is synchronous and blocks main for the length of
one image, which is exactly why the small-file path skips it. Only a file that is
both past 64 MiB and undecodable by the platform is refused, and its reserved space
is given back.

The display does not use that downscaled read: `fs:readImage` is sized for the
160px strip, so a 20 MiB photo would reach an enlarged pane as a 512px thumbnail.
A non-archive image is instead served through `mc-media` as its original file
(on a relay target, chunk by chunk through the connection), and the `<img>` lets
Chromium scale the original into the pane. Only an archive entry, which has no
file to stream, still travels as a `data:` URL from `fs:readImage`.

### Video

A video cannot be read whole the way an image can — one frame's worth is a hundred
megabytes here — so main serves it as a ranged byte stream on its own `mc-media`
scheme (`src/main/media.ts`) and the footer mounts a `<video>` on it. The element
is muted — it is the *display*, not the thumbnail, that makes a sound when a clip
is enlarged — and it plays once rather than looping: a looping 4K clip decodes for
as long as the cursor happens to rest on the row, measured at over half a core. Its
box shows a spinner for as long as the box is up without a frame in it — which for
a clip main has to encode before any of it can play is the whole of that wait.

Beside the thumbnail the footer shows where the clip is: its position, a bar for
how far through it that is, and its length: what the element reports for a clip
Chromium plays itself, and `fs:video-duration` for one main has to encode — that
clip is a live stream, which reports only what is left of the clip rather than the
clip, so ffprobe is asked for the file's own. The bar is absent while there is
neither a length to show nor a position yet.

The scheme is declared before the app is ready, `media-src` carries it in the CSP,
and only previewable extensions are served, so it cannot become a reader for
anything the bar would not have offered anyway. A `.mov` is served as `video/mp4`:
Chromium demuxes the H.264 or HEVC inside an ISOBMFF container but will not accept
the QuickTime type, and `videoMimeFor` is the only place that mapping lives. A
clip on a relay target is served from the same scheme: the URL names the target,
and `serveRemoteRange` turns each byte range the element asks for into relay chunk
reads, so the clip is watched as it arrives rather than copied first. One that
needs an encode is the exception — ffmpeg wants a seekable local file — so the
pane opens that one here instead (see "Opening a file on a host is a copy here").
Its shape comes from the element's own metadata — there is no header parser for
video *dimensions*, as there is for images — so the element is mounted, and
therefore starts fetching, only once the cursor settles: like the image read, a
burst over a folder of clips must not start a fetch per row. (What stream to mount
at all is a header read of its own — see the codec sniff below. That read is local;
a remote `.mp4` it cannot sniff is served as it stands.)

Finally the window disables the hardware video decoder (in `src/main/index.ts`):
its frames reach the compositor as DMA-BUFs that a Linux session without a working
GBM path cannot import, which takes the GPU process down with the decode and
disturbs the window's rendering over a preview nobody asked to watch.

### Audio

Audio has no picture, so it is the one preview kind that does not use the display
at all: it plays in the pane's own status bar, beside the row it belongs to. The
extension->MIME map lives in `src/shared/audio.ts` and lists only containers
Chromium's audio stack decodes; main serves those as ranged bytes over the same
`mc-media` scheme a video uses, so a long file is read only as far as it is played.
A clip on a relay target is served from that scheme too, one range at a time over
the connection, so it plays here as a local one does. A format Chromium cannot
decode is not audio here at all, exactly as an untranscodable video is not: Enter
opens it with the system's own player.

The player is a plain `<audio>` element, hidden, plus the strip's own controls: a
play/pause button, the position, a seek track and the length. The element is
mounted with the row, not after the settle delay — it reads only metadata, and a
cursor resting on a file should not have to wait to press play. Enter, Space and a
double-click on the row start and stop it; the arrows seek it as they seek a clip.
Its position is read from the element's own clock every frame the display offers,
not from the element's coarse `timeupdate`, so the bar slides with the sound
rather than stepping a few times a second. The clock's own readings are carried
forward by the wall clock between them — a media clock reports in the audio
device's period, about a tenth of a second, so a bar drawn straight from it would
advance in those jumps — and each new reading re-anchors the position. The footer
deliberately stays at its 24px height: there is no box to grow into, so
`footerTall` and `previewVisible` both stand down for the audio kind. A display
never opens for it either — `stageTarget` refuses audio — so there is no second
element decoding the same file behind the player.

The row the sound belongs to carries the same answer in its own right. A 2px
hairline runs along its bottom edge, filled to the played fraction in white over a
faint track, so the row the eye is already on shows how far the clip has got
without a glance down at the strip. It is a child of the row rather than a change
to the row's background: the row's band is already saying where the keyboard is
(`bg-accent` when active, the inactive grey when not) and already carries the
marked band's weave and the refresh's flash, so a third thing painting the same
background would be the third claimant to it. The line is scaled with `scaleX`
rather than resized, so a frame of playback never re-lays the row out — and it is
drawn only from the moment playback has begun, so an audio row the cursor merely
passes over stays as plain as its neighbours. The strip's own track stays as the
pointer's scrubber: the row's line is ambient, not a control.

The wall of thumbnails draws the same hairline on the playing tile's picture box,
so the answer belongs to the entry and not to the drawing — the row list and the
wall are two drawings of one listing, and a user who switched to tiles must not
lose the one cue that says where the sound has got to. It sits on the box's bottom
edge, inside the rounded border, rather than under the name where it would read as
an underline; it is scaled the same way, so a frame of playback never re-lays the
tile out either.

While the clip plays, the file icon becomes a play triangle — the same one the
footer's button draws — in the row and in the tile alike, so the entry reads as the
player's without a glance down at the strip. The triangle stands in for the icon
rather than sitting beside it: a second mark would compete with the git dot and the
mark's band, and the row already says "here" by its own name. A paused clip goes
back to its file icon and keeps its hairline, so the two answer different questions
— the triangle says the sound is playing, the hairline says how far it has got.

A clip that plays to its end is put back as `Escape` puts it back: the bar and the
triangle go and the readout returns to zero, so the plain bar is what remains and
the next play starts from the beginning. `Escape` itself stops the sound and puts
the row back as it was before playback began — a "stop", not a "pause", so the plain
bar returns. That is a "stop" rather than a "pause" because a pause leaves the row
marked and Escape is the gesture that takes a mark back. It is offered in either
pane, not only the active one, because a clip keeps playing while the keyboard moves
to the other pane; the key walks both and stops whichever is playing.

### PDFs

A PDF is a document rather than a picture, and the one thing a pane shows of it is
a *page* — so a PDF is rendered a page at a time and then behaves like any other
media file: `Enter` hands it to the display, `Ctrl+Enter` fills the window, `Esc`
leaves, and the transport under the picture says where in it the box is. Chromium
can display a PDF through its built-in viewer, and that would be less code; it is
turned down for three reasons. The viewer is a plugin, and the renderer's CSP
forbids `<object>`/`<embed>` outright (`object-src 'none'`). It is a full chrome of
its own, a toolbar and a scrollbar rather than a picture the panes' reveal, blur
and full-screen could drive. And most of all it would not be *media*: the cursor in
the pane that asked keeps the keyboard, while the document is in the other pane, so
the page has to be something the app turns — not a plugin that turns it for itself
when it happens to be focused.

So main rasterizes a page at a time and the renderer stacks them into a document.
`src/main/pdf.ts` runs poppler's `pdftocairo` (`MC_PDFTOCAIRO`) with `-f`/`-l` at the
page asked for and `-scale-to-x` at the width the box needs, writing one PNG to
standard output (`-` with `-singlefile`) so no temporary file ever touches the disk;
`pdfinfo` (`MC_PDFINFO`) answers the page count and every page's shape, with each
page's rotation folded in so a ratio is the orientation the page is drawn in. Both
are probed once — a missing poppler means a PDF is not media at all, and `Enter`
opens it with the system's own viewer — and both are cached in main by the file's
size and mtime as well as the page and the width, so scrolling back over a document
is a lookup rather than a render. The footer asks for a page 320px wide to make its
thumbnail; a display lays the pages out from the header's shapes — stacked
vertically at the pane's width — and renders the page or two near its viewport (at
`devicePixelRatio`, capped at 2400), windowed like the listing, so a thousand-page
document is never all in the DOM or on the bridge at once. That is the same trade
the image reader makes when it hands a small file over whole and downscales a large
one: a page is rasterized at the size it will sit in.

A display is where a PDF is *read*, so it is a scroll box rather than a fitted
picture: the wheel scrolls the stack natively, the pages flow into one another as a
document's do, and the transport and the arrows turn a page by scrolling to it
rather than swapping a raster. The one exception is a wheel that asks to magnify
rather than to move — `Ctrl` held, or the right button held while the wheel turns,
the gesture a clip uses for its coarser step — which steps the same ladder as
`Alt+=`/`Alt+-` and holds the page's ink under the pointer while it does, so a line
can be chased without hunting for it again after every notch. The page in view —
the last page whose top has reached the top of the box — is what the footer's
counter and the transport's thumb read. That answer is shared state
(`lib/pdf.ts`), not something a pane hands to a display, and it is the one place a
PDF is deliberately unlike a clip. A clip is
handed across because it can only play in one element at a time — decoding it twice
to draw the same thing is the cost the hand-off exists to avoid — and because its
position is something the *element* knows. A page has neither property: rendering it
twice is two cached lookups, and its position is the app's own number, not the
element's clock. So `lib/pdf.ts` keeps one page per file, keyed by the same identity
a preview is, and the footer's thumbnail and the display both read it; a scroll in
the display moves the same answer, and a display being dismissed finds the footer
already on the page that was last in view. A PDF claims no `Space`: it has no
playhead to pause, so the key falls through to the folder walk or the shell as it
would on a still image.

How the document is *sized* in that box is a choice, because a page and a pane
rarely agree on an aspect: filling the box's width makes the text as large as the
pane allows and leaves the page to be scrolled, while fitting the whole page in the
box shrinks it until its height — not just its width — is in view, which is what a
page of layout is read at. So the transport carries both, a button at its right end
for each and `Alt+W`/`Alt+P` with them, and a *magnification* beside them: `-`/`+`
stepping a fixed ladder (`shared/pdf.ts`), the step's percentage shown between them
and `Alt+=`/`Alt+-` as its keys.

The percentage's reference point is the **box's own width**, not the page's size in
inches: that is the thing on screen a reader can point at, and it is what makes
fitting the width *exactly* 100% — the fit-width button says so in its tooltip. So a
fit-page percentage is simply how much of the width a page takes when its height is
what was fitted, and anything above 100% is a page wider than the box, which then
scrolls sideways (`overflow-x` is `auto`). It is a deliberate choice over the
absolute reference a reader might bring from Acrobat, where 100% is the page at its
own size: a CSS pixel is not a fixed physical length, so that 100% is only as real
as the display's scale factor, while the box's width is exactly what is on screen —
and the label's own tooltip states it, so the number never has to be guessed at.

The viewer can also turn the pages a quarter turn at a time (`Alt+R`, with
`Alt+Shift+R` turning back, and a button at the transport's right end), and that
rotation is part of the same remembered view state. The turn is done in the
renderer over each page's whole content box — raster, text layer and highlight
together — rather than by asking poppler to rasterize it again: a sideways page
swaps its slot's aspect, and its raster is still requested at the width the page
occupies *before* the turn (the box's height rather than its width), while the
pointer-to-word mapping for paragraph drags is inverted through the same turn so a
selection stays on the glyphs.

The fit and the magnification are one state rather than two (`pdfView.mode` and
`pdfView.scale`): they are two answers to the same question, and having both would
leave a stale magnification waiting behind a fit. `+`/`-` step from the percentage
that is *shown* — a page fitted at 80% steps to 100%, not to 80% of a rung — and so
leave the fit behind for a magnification of the box's own width, which is the same
fraction however the pane is resized. A fitted page, by contrast, is a rule rather
than a number: resizing the pane refits it and the percentage follows.

That sizing is one remembered answer for the whole app (`userData/pdf-view.json`),
as the hide mode is: it is a reader's preference rather than a property of a file, so
a second document opens the way the first was left rather than making the reader say
it again. Fit-page is worked out from the *first* page's aspect — the layout is
stacked at one column width, so a per-page width would reflow the whole document as
it scrolled — which is what makes it stable on a mixed document, the taller pages
simply scrolling. Fit-page also measures the box's *border-box* height rather than
its content height: a magnified page wider than the box raises a horizontal
scrollbar, and dividing by a height that scrollbar had just taken would make the two
chase each other as the page grew and shrank.

A rasterized page carries no text of its own, so selecting from one needs a second
layer over it: what is *seen* is the picture, and what is *selected* is an
invisible copy of the page's words laid on top. Main gets them from poppler's
`pdftotext -bbox-layout`, which writes each word's box in the page's own points
with the origin at its top-left — the coordinate space a text layer is drawn in —
and `fs:pdf-text` answers one page at a time, cached and fetched alongside the raster
as the page comes into view. The pane puts each word in a transparent `span` at its
box, scaled by the one factor that maps the page's width to the width it is drawn
at, so a zoom keeps the selection on the glyphs without asking for the text again.
The spans are clipped to their boxes and the font is not the PDF's own, so a word
the substitute draws wider is trimmed rather than spilled; what matters is that a
drag over a line selects the words under it, and that the copied text is exact
whatever the font draws.

**The highlight is the pane's, not the browser's.** None of that span geometry is
seen — the spans are transparent — but the browser's selection highlight *is* drawn
from it, and its idea of a word is the substitute font's: a band as tall as that
font's line box (about a sixth taller than the ink it covers, and sitting low) and
as wide as that font drew the word, which is neither the word's own width nor
anything the page shows. The selection looked, in short, like a rendering of the
text rather than a highlight *of* it — the glyphs it was supposed to be pointing at
were the raster's, a few pixels away. So the native highlight is turned off
(`[data-pdf-text] ::selection` is transparent, `styles/pdf.css`) and the pane draws
it instead (`pdfHighlightRects`): one translucent band per *run* of selected words on
a line, from the first word's left edge to the last one's right, at the line's own
band rather than a word's ink — a word's box is its ink, which is shorter for a word
with no descender in it, and a band that changed height word by word would read as a
fault. Which words are selected is read from the selection's own endpoints and their
offsets (the selection is what a drag, a triple-click and the paragraph drag all
leave behind, and `Ctrl+C` copies), so the drawn highlight and the copied text can
never disagree. What the selection *is* is unchanged; only what it looks like moved. The space between words is *in the markup as an
expression* (`word.text + ' '`) rather than as template text: Vue's template
whitespace condensing drops a trailing space written after an interpolation and
before the close tag, which would run every word of the copy together — the one
thing a text layer exists to avoid. `white-space: pre` is what then keeps that
space through the browser's own selection serialization, which otherwise drops a
line's trailing spaces.

The copy is the app's, not the browser's. A selection here lives inside a
`select-none` document, and the browser's own copy is a default action the app
cannot see the result of; doing it explicitly — `Ctrl+C` reads the selection's text
and puts it on the clipboard — is what makes it certain that the *text* is copied
rather than the row's name. The read is also *remembered as it is made*
(`selectionchange` keeps the last PDF selection's text, dropped when a press lands
outside a text layer, when a key is handed to the shell, and when the display is
left or moves to another file), because two things can take the live selection away
before the key arrives: a focus change — any focus change folds a document selection
away, which is the whole reason the focus model has to stand down here — and the
display being *reloaded*, which the panes used to cause on every re-list, since
`previewTargetFor` builds a fresh target object each time and the stage watcher
treated a new object as a new thing to show. The second is fixed at its source: a
request naming the same media (same kind, same `encode`, same
`previewKeyFor` — `sameMedia`) is the same display, so the pages are not torn down
and rebuilt under the reader's selection. (`documentSelection` is the scoped read: a
non-collapsed document selection that is not the terminal's own, which xterm's DOM
renderer mirrors into the document selection; the terminal is excluded rather than
the text layer required, so a selection whose spans were re-rendered under it is
still recognised.) The panes' own copy therefore stands aside for the selection, and a
PDF display gives up its double-click-to-enlarge for the same reason — a
double-click on a page is a word selection, as it is in any text. A word span is a
block of its own, which makes the browser's idea of a paragraph one word, so the
paragraph is drawn from poppler instead: the `<block>` each word sits in is kept
with it, and a triple-click selects that whole block as one range — the browser's
own third-press selection being called off, since the only thing it would add is
the word again. The button that made it can then be *held and dragged*, and the
selection grows a paragraph at a time, which is the gesture a triple-click promises
and the browser cannot give once its own paragraph is a word: the drag
(`paragraphDrag`) keeps the paragraph it began on and adds whole blocks toward the
pointer, the word nearest it — worked out from the word boxes, since the gaps
between the boxes are the layer's background and hit-testing them would name
nothing — telling it which end grows, and the pages' own order telling it which way
is forward.

The app's focus model needs the same care, and it
is the subtle half: a pane normally keeps the command line focused by listening for
a focus drop and putting the keyboard back, and *putting it back is a focus change
that folds the document selection away* — which is exactly what made a word flash
into highlight and vanish. So the scroll box is focusable (`tabindex="-1"`) and a
press inside it leaves the keyboard there rather than dropping it to `<body>`, and
`restoreFocus` stands down while a drag is in flight (`selectingText`, a window-wide
pointerdown/up watch) or a selection stands. Typing is not interrupted by any of it:
a key the panes did not claim, with the keyboard on the document, is handed back to
the command line. `TerminalPane.forwardKey` re-dispatches it to xterm — a synthetic
key is enough, since xterm's listener is an ordinary one on its textarea and the
fields it reads (`keyCode` among them) are set by the `KeyboardEvent` constructor
the way a real key sets them — so readline's keys, Backspace and Enter arrive
exactly as if typed there, and the keyboard moves to the command line with them. A
bare modifier or lock key is the exception (`MODIFIER_KEYS`): xterm sends nothing
for one, and taking the keyboard for it would be pure harm — a `Ctrl` pressed on
the way to `Ctrl+C` is the *first half of the copy gesture*, and focusing the
command line with it folds away the selection the copy is about, which is exactly
how a selection came to vanish the instant a reader reached for the copy key. A
copy with a selection up never reaches that path: it is claimed earlier and its text
is put on the clipboard. (The synthetic event would also reach the app's own capture
listener, which is why a `forwardingToShell` guard sits at the top of it.)

A page is only offered where poppler is, and poppler reads a real file. A remote
PDF is therefore copied into the session's temp tree once (`remotePreview.ts`),
by content identity, and the local reader is pointed at the copy — the same
answer as a model's bytes and a page's text layer, which also need a file on this
machine. It is left out of an archive for the same reason: there is no real path
for poppler to open either way.

### A document is typeset in the renderer, not handed to a program

Markdown and mermaid are the two written formats a file manager meets often enough
to owe a decent view of, and both are *text*: unlike a PDF page or a clip frame
there is nothing to render outside the app, no binary to find, and no system
viewer to fall back on when the binary is missing. So the viewer is native in the
strict sense — the file is read as text and typeset in the renderer — and that is
also why it can be offered where the other media cannot be: an entry inside an
archive is a text read away, and a remote target's `fs:read` crosses the relay as
readily as a local one.
The `doc` preview kind is therefore answered *before* the archive refusal in
`previewKindFor`, the way an image is: the refusal is about streams and rasters,
not about files.

It is shown in the **display** rather than the F3 editor overlay because it is
media rather than source: F3 is Monaco, a cursor and a save, and rendering a
document there would either take editing away from a file the user may well want
to edit or make one overlay two things. The display already has the gestures a
reader wants — `Enter` to enlarge, `Ctrl+Enter` for the whole window, `Escape` to
leave, the arrows still browsing the folder — and a PDF shows it was the right
home for a page of prose. F3 still opens the raw markdown, which is the right
answer for someone about to change it.

The footer is deliberately not given a thumbnail. Every other preview's box is a
*look* at what is in the file; a page of prose at 160×64 is a grey smear, and
drawing it would mean typesetting the whole document on every cursor step, with
mermaid's measuring pass in the bill. The footer therefore keeps its compact
size for the kind, nothing is read on the cursor move, and the reveal in the wall
still grows out of the tile — the one place a doc has a thumbnail-sized picture
already.

The reading surface is the display's own, and for a document it is painted
opaque. Every other media covers itself — a picture is a picture, and a PDF page
is a white raster — so the display can sit over the blurred listing with nothing
of its own to paint. Prose does not cover itself: the margin of a page, the space
between two lines and the gap after the last line are all the background, and
letting the blurred folder show through them is the difference between reading a
document and reading it through another picture. So the display takes `bg-bg` for
the kind, which is also the colour a full-screen display's backdrop already is,
and the page is a page rather than a window.

A mermaid drawing is the one part of a document that cannot simply flow with the
prose: a flowchart is often wider and taller than the column, and shrinking it to
the column is what makes its labels unreadable. So each drawing gets its own
*viewport* — a scroll container of its own, inside the document's — and its own
tiny bar. A diagram inside prose is fitted to the column when it appears, so it
does not knock the page out of shape; a standalone `.mmd` opens at the drawing's
own size, because there the diagram *is* the document and its labels are meant to
be read. The bar zooms from there in the same rungs the PDF display uses;
`Ctrl+wheel` zooms about the pointer so a label can be chased without hunting for
the button, and a drawing bigger than its box is dragged like a map. Everything
is sized from the SVG's viewBox rather than from the `width`/`height`/`max-width`
mermaid writes, which is what makes a percentage in the bar mean the drawing's
own size. The viewport scrolls instead of the page growing, so zooming a diagram
in a long document does not shove the paragraphs after it miles down; a drawing
left at its fit follows a resized pane, and one the reader has zoomed keeps the
size they chose.

The standalone page is *pinned* to the display's height rather than merely at
least as tall — `height: 100%` on the page, `min-height: 0` on the flex chain
down to the viewport — and that is load-bearing rather than tidy. With only a
`min-height`, a drawing taller than the box stretched its viewport down with it,
leaving the *outer* document box as the thing that scrolled vertically; a drag
pans the viewport, so it panned sideways and not down. The bounded viewport is
what gives the drag two edges to move against.

The diagrams are also drawn **flat**: mermaid's dark theme hangs a white-ish
`drop-shadow` behind every node and strokes its shapes with a light-to-dark
gradient, which on the app's flat reading surface read as glare around each
rectangle rather than as depth. So `themeVariables.dropShadow` is `'none'` and
`useGradient` is `false`, and the node fill, border and edge-label background are
pinned to the app's own `surface-2`, `border` and `bg` rather than left at
mermaid's `#1f2020` fill and `#ccc` border. The unused `<filter>` definitions
mermaid still emits are not referenced by anything.

The rendering pipeline is deliberately three libraries rather than one. `marked`
turns markdown into HTML; DOMPurify then decides which of that HTML may be put on
screen, because a document is untrusted input like any other file and raw HTML,
`onerror=` handlers and links are all part of the format. Mermaid is separate
again because it is large and most documents have no diagram: it is imported only
when one is actually drawn, and `securityLevel: 'strict'` makes it sanitize its
own labels and ignore the click handlers a diagram can carry. A diagram that will
not parse is a syntax error in the reader's own source, so it is shown as that
source with a note — a document is not made unreadable by one broken fence.

A **code fence** gets the same highlighter the editor does. Marked leaves
`pre > code.language-x` exactly as the author wrote it, which renders as one flat
colour — bad in a viewer that colours the same language properly two keystrokes
away. `colourFences` asks `highlightCode` (`lib/shiki.ts`) for the fence's
language, and the block keeps the card the markdown styles already give it because
Shiki is asked for `structure: 'inline'` — inline colours, no wrapper `<pre>` of its
own, no background. A fence nothing knows (```nonsense) stays plain rather than
borrowing a neighbour's colours, and the grammar arrives as a lazy chunk exactly as
it does for a file. The HTML is generated from the fence's *escaped* text, so it
goes in as markup the way `drawFences` mounts a diagram, not as document content
DOMPurify was there to judge.

A markdown document's **front matter** is the one part of the file that is not
prose, and treating it as prose is exactly what the format punishes: an opening
`---` is also a setext heading underline, so a blog post's `date:` and `title:`
became one heading (and the rest a paragraph) across the top of the page. So the
block is split off before marked sees anything (`splitFrontMatter` in
`shared/doc.ts`, fenced by `---` or `+++` and required to close) and shown as a
card of key/value rows above the body. YAML is parsed with js-yaml's **failsafe**
schema, which keeps every scalar the string it was written as — the standard
schema turns `2013-01-26` into a `Date`, and printing that would show a locale and
a timezone the file never had. Lists are joined, nested maps flattened to
`key: value` pairs, and a block the app cannot parse (TOML, broken YAML) is shown
as its source rather than dropped or turned into broken prose. The card is built
from parsed data with `textContent`, not from HTML, so it is not a second place a
document could inject markup.

The viewer is a `defineAsyncComponent` for the same reason `ModelViewer` is: a
folder of ordinary files must not download a markdown parser, a sanitizer and a
diagram engine. It reports `ready` only after every diagram has been measured and
drawn, which is what keeps the reveal honest — the display must not grow into a
box whose content is still arriving — and it is also what lets the pane treat the
document like any other media for the flight.

References inside a document are the document's own, not the pane's: a relative
`shot.png` belongs beside the markdown file, in an archive entry as much as on
disk, which is what `resolveDocRef` in `shared/doc.ts` answers for both shapes of
path. An image is read through the target's `fs:read-image` (so it travels the
same road as any other picture) and swapped in as a `data:` URL. A picture
addressed by URL (`![shot](https://…)`) is not handed to the `<img>` as it stands,
because the renderer's CSP is the app's and a document should not be able to widen
it — but main is not under that policy, so `fs:doc-image` (`src/main/docImage.ts`)
fetches it there: `http:` and `https:` only, timed, capped at 16 MiB and shrunk
past 2 MiB, cached by URL so a live document's keystrokes do not re-download a
screenshot. The display does not wait for one — a reveal must not be held hostage
by someone else's server — so the box shows its alt text until the picture lands.
Headings get GitHub-style slugs so a
table of contents written as `#anchors` works; a page link goes to the system's
browser through `fs:open-external`, which accepts only `http`, `https` and
`mailto` — a document must not be able to make the app launch an arbitrary local
handler — and a relative link is followed *in the app*: the display is driven by
the asking pane's cursor, so the link is answered by moving that cursor to the
linked file (`doc-link` → `App.vue` → `navigateTo`), and a link between two
documents reads as following a link rather than as leaving the program.

Every link also carries its target as a tooltip, so a hover answers where the
click will go before it is made. The chip is drawn by the app rather than left to
the platform's native `title`: the platform draws its own in the desktop's
colours, at its own delay, and cannot place it against the document, while this
one reads in the app's face and takes the shape everything else the app says on a
hover does (see "A hover text is the app's own chip"). It is fixed to the window,
so the document's scroll box cannot clip it, and it takes no pointer, so it cannot
swallow the click it describes; a scroll hides it, because it is placed against the
link's place on screen. A title the document wrote itself is kept as the chip's
leading line, above the URL, since the author's description and the destination
are both worth having.

Finally, the text is real text, unlike a PDF's invisible layer over a raster, so
the browser's own selection is correct and no highlight has to be drawn. What it
does need is the same focus discipline: the box is focusable and marked
`data-doc-scroll`, the typeset body is marked `data-doc-text`, and `App.vue`
treats both document kinds alike — the press stands `restoreFocus` down so the
selection survives it, `Ctrl+C` copies the selection rather than the row's name,
and the wheel is the browser's so the page scrolls like a page.

### Editing a document is the pane and its neighbour

Editing a document wants the two things a side-by-side preview has — the source
and the rendered page — and the app already *has* both, one per pane: the panes
are a pair, with a display mode that shows one pane's subject in the other. So F4
on a markdown or mermaid file does not open the viewer overlay, which covers the
very half of the screen a preview would need; it reads the file exactly as the
overlay would (baseline and all) and hands it to a `DocEditSession`. The pane
that asked renders `FileViewer` in place over its own listing, and the *other*
pane becomes the display through the machinery a display already uses. `stageSide`
is that other pane, `stageTarget` is the session's document instead of the
cursor's (there is no cursor to follow — an editor covers it), and the stage
request carries the buffer as its text.

That `text` is the whole live-preview design. A display normally reads a document
from its target; a session's display never does, because the text it should show
may not exist on disk yet. The target's identity stays put — the session is the
same document however it is typed into — so the display is not reloaded. Only its
text moves, and `FilePanel` treats a changed text on the same target as a
re-typeset in place. Remounting instead would tear down `MarkdownViewer` for
every keystroke's worth of change, losing its scroll, its diagram zooms and its
loaded images along with the caret's place on the page.

The hand-over is throttled twice, for two different reasons: the editor sends the
buffer at most every 180ms (typesetting is much more expensive than painting
Monaco's gutter, and a trailing send carries the latest text), and the viewer
waits a further short moment so two sends in a row become one render. A live
re-render then restores the reading box's scroll position and reuses what the
previous render already knew — the `data:` URLs of the document's own images,
mermaid's markup for a fence whose source did not change, and each diagram's
zoom. Without those, typing in the first paragraph of a long document would jump
the preview to the top, and editing prose around a diagram would silently undo
the reader's zoom in it.

The session is as modal as the overlay, for the same reason: an unsaved buffer is
the user's work. `Escape` leaves through `isDirty()` and the same `ConfirmDiscard`
the overlay uses, `Ctrl+S` saves wherever the keyboard is (the preview as readily
as the buffer), and the display's own leave gestures — a right-click on the
preview — ask the same question rather than closing half of it. Every other key is
Monaco's, save `Ctrl+U`: the editor and its preview *are* the two panes, so the
panes' exchange is the gesture that puts the editor on the other side, and it is
the same card shuffle as anywhere else. The ghost is a clone of the whole pane, so
the editor overlay and the rendered page are what travel; a clone is inert and
gone in 260ms, and the real panes keep their state. A workspace change is refused
while the buffer is dirty, because the editor is rendered *inside* the pane:
switching tabs would unmount it and take the unsaved text with it. A clean session
steps aside and lets the tab change happen, which is the least surprising
behaviour for a change that cannot lose work.

### CSV is a spreadsheet, edited in the preview pane

A CSV file is text, so F3's Monaco overlay could always show it, but text is the
wrong shape for the thing a CSV usually is: a table. A `.csv`/`.tsv` is therefore
its own preview kind (`sheet`), and the preview pane is its editor as well as its
viewer. The grid lives in the display pane, and its toolbar names Save, undo/redo
and the structural edits, so an edit is one gesture from the cursor rather than a
different mode. The asking pane stays the cursor's pane, exactly as it is for a
document display, and `F4`'s edit gesture simply asks the grid to take focus (or
opens the display first if `Enter` has not already done so).

The file belongs to the preview component and is saved through the asking pane's
API, so a local file and a remote one go through the same `fs:write`, and a save
does not leave the display. That makes the edit session unusual for this app: the
editor is the *other* pane and the asking pane's cursor can still move. `App.vue`
therefore pins the displayed target in `sheetHold` from the first dirty report
until a save or a discard; while it is held, cursor movement cannot replace the
grid and `FilePanel` treats the same path as the same sheet even when the mtime
changes under its own save. Markdown's in-pane editor gets the same guarantee by
covering the listing; a preview grid has no cover, so it gets one from the hold.

The parser is written to be invisible in the file. A CSV exported by another
program may use CRLF, a BOM, semicolons, quoted fields with embedded newlines or
quotes, and inconsistent quoting; rewriting the whole file on one cell edit would
create a huge diff for no reason. Each field keeps its raw token and quoting
style, each row keeps its terminator, and serialization re-encodes only the cells
that changed (quoting a modified value if its style was quoted or its content now
requires it). Delimiter sniffing ignores separators inside quotes. The result is
a small, testable pure module (`src/shared/sheet.ts`) rather than a dependency on
a spreadsheet library the app would only use for this one grid.

### Models

A 3D file is shown as *media* like any other — it previews in the footer, `Enter`
hands it to the display, `Ctrl+Enter` fills the window — but it is two quite
different things behind that one shape, and the split is what keeps the app honest
about its dependencies.

A **mesh** format (STL, 3MF, OBJ, PLY, glTF) *is* its triangles, so nothing external
is needed: main reads the bytes (`fs:read-model`) and the renderer parses them
through three.js (`lib/model.ts`). Parsing runs **off the UI thread** in a small
worker pool (`lib/modelParse.worker.ts`): every loader parses synchronously for
most formats, and a large STL or GLB parsed on the main thread held up the next
cursor keystroke. The worker turns the scene into a transferable *blueprint*
(`lib/modelBlueprint.ts` — typed-array views into transferred buffers, transferred
ImageBitmaps and precomputed bounds); instantiating the three.js wrappers when a
viewer mounts is cheap and never walks vertices. ThreeMFLoader expects a DOM and
an Image loader, so the worker carries a small XML DOM shim and a
`createImageBitmap`-backed TextureLoader for its XML/textures. No system tool and
no new scheme — the library is pure JavaScript, and Vite bundles it into the
renderer on demand: the viewer is an async component, so three and its loaders sit
in their own chunk and are fetched when a row really is a model, exactly as Monaco
is kept out of the main chunk. A GLB’s embedded textures are turned into `blob:`
URLs by `GLTFLoader` and fetched by `ImageBitmapLoader`; the renderer’s CSP allows
`blob:` in `connect-src` (and `img-src` for the `<img>` fallback) so those embedded
maps actually load. A parsed blueprint is cached by target + path + size/mtime and
an in-flight load is shared between callers (footer and display); cancelling the
last interested caller aborts the worker parse and, for a CAD file, kills the
FreeCAD child in main (`fs:cancel-model-read`, tracked by request id), so a cursor
passing over a folder of models leaves no stale work behind. A **CAD** document
(STEP, IGES, FreeCAD's own `.fcstd`) is a boundary representation, and no mesh loader
can open one; the only thing that can is a CAD kernel. So main meshes it to STL
through FreeCAD first (`MC_FREECAD`, one conversion per file, cached by identity,
run in a scratch directory and killed on quit), exactly as a PDF page is rasterized
through poppler. That is also why such a file is **not a model at all** on a machine
without FreeCAD (`fs:can-render-model`, asked once like the transcoder and the PDF
renderer): rather than reserve a box for something that can never fill it, `Enter`
opens the file with the system, and the preview that can never render is never
promised. A mesh format needs no such answer — it is previewable wherever the
renderer runs.

The conversion is one generated Python script, and two details of it matter. The
first is that a STEP or IGES file is *not* a FreeCAD project, so it cannot go in
through `openDocument` — which reads only `.fcstd` — and goes in through
`Import.insert` instead; the script branches on the extension. The second is *what*
to export: the shapes that are **nobody's input** (`not o.InList`). A PartDesign
document lists a Body and, inside it, the Pad and the Pocket that built it; exporting
every object with a shape would stack all three on top of one another. Taking only
the top-level shapes — the Body, a boolean's result rather than its operands — gives
the solid the user actually sees, and a document of only nested shapes falls back to
every shape with one.

On the renderer side a model is drawn into a **canvas** rather than handed to a media
element, so a small component owns that canvas and its scene (`ModelViewer.vue`):
it instantiates the worker’s blueprint, centres the model on its own bounds, frames
the camera on it and lights it, and turns it slowly so a single still reads as a solid rather than a
silhouette — the thumbnail by turning the model itself, the enlarged view through
`OrbitControls.autoRotate`. The two are drawn at different rates on purpose: the
thumbnail is ambient, so it is throttled to a calm ~40fps, while the display is
watched and handled and is drawn at every frame the compositor offers — the
monitor's own rate — and only when the camera actually moved, hung on the controls'
`change` rather than on the tick's `update()` return: a wheel's dolly is applied by
the controls *inside their event*, so a render keyed to the tick would skip it and
show the accumulated zoom only when the next drag drew one — so a settled,
non-spinning display draws nothing. The display also hands the
pointer to `OrbitControls`,
which take the turning over the moment they are grabbed (`autoRotate` is switched
off on the controls' own `start` event), so from then on the drag turns the model
and the wheel zooms it, the **middle button panning** the model as the same drag
pans a PDF document (the focus is held within the model's own size, so a drag moves
it about without losing it; the middle press's default is called off, or a browser
would start its own autoscroll on that button). The controls' own default puts pan on
the *right* button, and that one is deliberately not theirs here: on the display the
right button is its own gesture — a quick right-click leaves the mode — so it is left
unbound. The wheel is left to
the controls rather than turned into a folder step, exactly as a PDF's is left to
the browser's scroll. A
WebGL context is a scarce resource — a folder of models is stepped through quickly —
so the component gives its context back on unmount (`dispose()` and
`forceContextLoss()`), not merely when the page goes away. While a display steps
from one model to the next, though, it keeps the same viewer/context mounted but
hides the old canvas immediately, shows the progress spinner while the new
blueprint loads, and swaps the scene object in place once it is ready — creating
and losing a context between every pair of models made a brief blank frame flash
in the preview pane.

What the display reveals off is the wrapper element around the canvas, not the canvas
itself: `stageMedia` is a `div`, so the reveal, the travel between presentations and
the wheel's hit test work on it as they do on a still's `<img>`. The one timing
detail is that the viewer announces `ready` only once it has a **non-zero box** — a
footer box that the strip has not yet grown to hold measures zero — and the display's
reveal grows out of that event, so it never measures the media before there is any to
measure.

### A clip Chromium cannot play is transcoded, when ffmpeg is there to do it

Chromium has no demuxer for AVI or ASF, and no decoder for the motion JPEG of an
old camcorder AVI or the WMV3/VC-1 of an ASF one — `canPlayType` answers no for
every one of them — so `src/shared/video.ts` keeps a second extension list of what
only ffmpeg can make playable, and main encodes those into H.264 for the same
`mc-media` stream (at most 720px wide, with its sound: a footer thumbnail is muted
by the element that plays it, but a display is heard). The encode is streamed out
**as it is produced** (`empty_moov` + `frag_keyframe`, a keyframe every thirty
frames, straight to the response with nothing written to disk): a plain mp4 has no
header until its encode has ended, so waiting for one would mean a black box for
the length of the whole clip, and a fragment is on screen a tenth of a second in
instead. There is no length limit and no finished file to wait for — a display is a
*player*, so a feature-length file is watched rather than prepared, and the encode
runs for as long as the clip is looked at (the element going away is what stops
it).

`from` is the whole of seeking, and is why the keys work on such a clip at all: a
live stream reports no range to move within, so moving about the clip means asking
for the stream again — `-ss` before the input — from the position wanted. The
element rebases whatever it is given to zero, so the pane that asked adds that
offset back to say where the clip is, and takes the length from the file itself
(`fs:video-duration`) rather than from a stream that only knows what is left of it.
However many elements ask for a clip — a footer playing it and a display showing
it — each has its own stream, and a seek on either is a position in the clip.

All of this is gated on ffmpeg existing: the renderer asks once (`fs:can-transcode`)
and, with no answer, those files are not media at all — `Enter` opens them in the
system player, exactly as before that list existed. That list is not the only way
in to this encode, either: a container Chromium demuxes but cannot decode reaches
it too (see the next note). `MC_FFMPEG` names the binary for a machine that keeps
it off the PATH.

### A container Chromium demuxes is not a stream Chromium decodes

Only the header can tell the two apart. An `.mp4` off a phone is HEVC as often as
it is H.264, and HEVC is the one codec Chromium reaches *only* through a platform
decoder — which on Linux is the hardware video decoder this app turns off (see
`src/main/index.ts`) — so such a file demuxes, plays its sound and draws nothing at
all. No extension can say which it is, so `src/main/videoCodec.ts` reads the codec
out of the file's own header: a box walk down `moov` → `trak` whose handler is
`vide` → `mdia` → `minf` → `stbl` → `stsd`, whose first sample entry's
four-character type *is* the codec. Only each box's own header is read, which is
what makes this a header read and not a file read: `moov` sits after the `mdat` of
anything written without fast-start, so a prefix of the file would not hold it, and
the walk seeks instead. `relay/videoCodec.go` is the same walk on a host, answered
by `fs:videoCodec`, so a remote `.mp4` is judged before it is streamed. Only the
ISOBMFF containers are read at all
(`videoCodecSniffable`: `mp4`, `m4v`, `mov`) — those are the ones that carry such a
stream, while the other containers Chromium demuxes hold the codecs its own parsers
were written for — and nothing that fails on the way (a header that will not parse,
no video track where it looks, a file that has gone) is an error: it answers null,
which is not an accusation, and the file is served as it stands. What counts as
decodable is `DECODABLE_VIDEO_CODECS` (`avc1`/`avc3`, `vp08`/`vp09`, `av01`), and
`codecNeedsTranscode` is the question both sides ask. It is deliberately *not*
asked of the media stack: `canPlayType` answers "probably" for HEVC on this machine
and then never produces a frame.

Both sides have to know, because a clip that needs an encode is a *stream*: `from`
is what seeks it and `fs:video-duration` is what can say how long it is, so
`PreviewTarget.encode` carries the answer for the URL, the clock and the seek
alike. The renderer fills it from `fs:video-codec`, asked by `probeVideoCodec` on
the cursor move itself — a header read in main (or in the relay, for a host),
memoized there by path/size/mtime, so the pane's question and the stream's own
request share one read — and held in a reactive map keyed by path *and*
size/mtime, so an answer that lands while the cursor is already on the row
re-derives the target through the same `previewTargetFor`: the element is
remounted on the other URL, or — a display already playing — carries on from where
it was. The flag travels with the `StageRequest`, so the pane showing a display is
told how to play it by the pane that asked. With no ffmpeg to encode it, such a
file is not media at all: `Enter` opens it in the system player, exactly as an AVI
with no ffmpeg is. A *remote* clip that needs an encode is opened here too — its
file is fetched and handed to the local player, since ffmpeg needs a local file to
seek in. That verdict only settles once the header has been read, so its footer
preview can collapse a moment after the row's extension claimed it — which is the
one price of asking the file instead of its name.

## Display and full-screen

### A display is a mode of the panes, not a third overlay

`Enter` on an image, a video or a PDF hands it to the *other* pane to show at full
size (`Enter` again takes it away, and `Escape` leaves the mode): the cursor stays where
it was, the pane that asked keeps the keyboard, and the display follows that cursor
from row to row — so the two panes are a browser and a screen rather than two
browsers. The listing the pane was showing stays in place and is blurred behind
the display — a `filter` on that content (`paneContent`), animated in over the
reveal and back out as it is dismissed, so the pane needs no background of its own
and the media sits on the folder it came from. That content is also clipped to its
own box (`clip-path: inset(0)`): a filter's output is not held inside the element
it is applied to, so the blur would otherwise spill over the border into the pane
next door. That blur belongs to the *mode*, not to whatever is being shown: on a
row there is nothing to display for, the display empties but the pane stays blurred
and covered — saying so, and how to leave (`Preview mode` / `Esc or right-click to
exit`, the two ways out) — and coming back to a media file fills it again.

The display itself carries no chrome, not even the file's name, so the media is all
there is to look at — except a video's play bar directly beneath it, exactly as
wide as the picture, with a play/pause button, its position and its length, or a
PDF's page transport in the same place (back and forward buttons, the page, a
track over the pages and the count) beneath the document's scroll box. The
whole row is the seek target, so it is grabbable with the mouse: clicking or
dragging scrubs the clip (a clip main must encode is re-asked from the dropped
position, rather than re-encoding per pixel). A left click on the picture itself
pauses or resumes it, as does `Space` while the command line is empty, while a
double left-click on the enlarged media — a clip or a still, the same gesture on
either — trades the pane and the whole window: the mouse's half of the `Ctrl+Enter`
full-screen toggle, where a clip's own pair of play/pause clicks cancel out.

What the screen shows is *derived* from the browser's cursor (`stageTarget` in
`App.vue`), not pushed to it, which is what makes navigating update it for free;
leaving media for an ordinary row empties the screen instead of freezing the last
picture. `Tab` is claimed while a display is up — it would move the keyboard, and
with it which cursor is being displayed, to the other pane — while `Ctrl+U` swaps
the panes and takes the display with them: a display belongs to a *pane*, not to a
column, so the exchange is not a reason to leave the mode — the pane that was
showing shows on from the other column, and the pane that asked stays the active
one, now in the other column itself. Nothing of the display is taken down for it:
the panes are reordered rather than rebuilt (see `swapPanels` in `useWorkspace.ts`),
so what is on screen is the same element, still wherever the clip had got to, and a
clip main has to encode goes on streaming instead of being asked for again at that
offset. Switching tabs or closing one leaves the mode too, since the panes it
belonged to are gone.

The mouse makes the same two gestures: a double-click on the footer thumbnail asks
for the display when one is not already up (`stage-on` → `showStage`) — as does a
double-click on the row of an image or a video, which is `Enter` on it without its
toggling back off (`activate` → `activateRow`) — while a single click on that
thumbnail is the clip's own play/pause, and a triple one escalates past the pane to
the whole window (`fullscreen` → `openFullscreen`), the same escalation a
triple-click on a row's name makes. The single and triple clicks reach the
thumbnail through one `click` handler that reads the browser's click count, and the
double sits on `dblclick` as on the enlarged display — where each of a
double-click's two clicks toggles play/pause, so the pair cancels out and only the
pane's display is left to open, leaving the clip as it was found — and a quick
right-click on the pane showing it leaves the mode (`stage-off` → `exitStage`) —
the mouse's `Enter` and `Escape`; a held right press, or one that wheel-scrubs the
clip, is not that click.

A display's media fills the pane however small the file is (`h-full w-full
object-contain`), upscaled as far as its own aspect allows, so a 320x240 camcorder
clip is not a postage stamp in the middle of it. The reveal is one animation of one
element: the media is laid out where it will sit, then transformed back onto the
footer thumbnail it grew out of (`translate` and `scale` together), and released.
It is the media's *own* rectangle that is moved, not the element's — the element is
the whole pane with the media letterboxed inside it, so `drawnRect` works out where
the picture actually is from the element's box and the media's intrinsic size, and
`handoffTransform` lays that onto the thumbnail (`previewRect()` on the source
pane). The model is the case that is not a letterbox: three.js fits it to the box's
*height* (the vertical field of view), so `drawnRect` reads a model as a centred
square of that height — the box's own width has nothing to do with how large it
looks, and a flight that scaled the box would start at the wrong size. The scale is
by width, so the flight is also *centred* on the target rather than pinned by a
corner: the two rarely share an aspect — a picture letterboxed in a pane, a wall
tile that is not the picture's shape, and above all a 3D model — and a
corner-pinned flight of those starts the media short of the middle and lands it
beside the thumbnail it belongs to. (The transport bar is the one that passes
`false`: it grows out from under the thumbnail, so its top edge is what has to sit
on the target.) It plays once per
*entry* into the mode, guarded by `stage.animation`, so
arrowing through a folder swaps the display in place rather than re-animating on
every row — and a row whose thumbnail is not up yet has nothing to grow from, so it
simply appears. The gesture is for entering the mode and leaving it, not for the
cursor crossing a row: a display that has nothing to show for a row empties at once
(no shrink onto a thumbnail that never held it), and coming back onto a media file
fills it again without the reveal — nothing grew out of that thumbnail either.
Leaving the mode plays the same gesture backwards and waits for it: the media
shrinks back onto the thumbnail it came from and is only taken off screen when it
has arrived, so `FilePanel` holds the request it is showing (`shownStage`) past the
prop that asked for it, and a display asked for again mid-dismissal calls the
shrink off instead of flickering.

A display is watched rather than glanced at, so an enlarged clip is the one thing
that makes a sound: its element stays muted until the reveal, then its volume is
ramped up over the reveal's own length, and ramped back down — ending muted — as it
shrinks away. The footer's own thumbnail stays silent throughout. It does not loop,
either: a clip that has run out stays on its last frame with the transport saying
`Play`, so the end of the clip is an end here too, and only a step back into it
plays on (`onStageEnded` clears `stagePlaying`, since an ended element fires no
`pause`). The ramp follows frame callbacks for smoothness but is bounded in time as
well, because those stop while the window is hidden and a dismissal waits on it.

The display *takes the clip over*: the pane that asked gives up its own copy rather
than playing it twice — no `<video>` is mounted in its footer, so a 4K clip is not
decoded to draw the same thing twice — while the space the thumbnail had is kept,
so nothing about the strip moves and the shrink still has somewhere to land. Its
play bar is drawn from the display instead: the displaying pane publishes the clock
it is playing (`stage-clock`, a `PlaybackClock`) and the pane that asked reads it,
asking the file itself for a length when the display can only say where it is (a
clip still being encoded). The position travels with the clip in *both* directions,
so enlarging one is the same clip changing place rather than starting over: the ask
carries where the footer's own preview had got to (`resumeAt`, taken before the
display exists, because the display is what takes that element away), and dismissing
hands it back the same way. Each element is created fresh for the hand, so the
position is applied as soon as the new one knows enough to be moved — and it is held
with the clip it belongs to, so it can never be carried onto a different one. A
preview that has played itself out hands nothing over: the display is where a clip
is *watched*, so it starts that one again rather than sitting on the last frame the
thumbnail stopped at. The bar spans the hand-off for the same reason it must not
flicker: it reads the display's clock while the display has the clip, the held
position while the clip is on its way back to an element that is still at 0:00, and
its own element otherwise — the clock is read from `loadeddata` rather than
`durationchange` for exactly that reason, since the earlier of the two fires before
the hand-back has been applied.

With the command line empty the arrow keys — and the coarser `Ctrl+J`/`Ctrl+L` (a
minute) and `Ctrl+H`/`Ctrl+;` (ten) steps — are a scrubber for what is showing
(`seekPreview` steps the footer's clip and, when a display is up, the same clip in
the other pane, so the two cannot drift apart): stepping back into a clip that had
played itself out plays on from there, and stepping past its end stops there — the
end of a clip is not quietly its beginning again. A PDF takes the same keys in a
different medium: the arrows and the coarser Ctrl steps turn it a page, `seekStage`
scrolling the document to that page rather than seeking an element, and the
transport's track is its seek target. The wheel is the one gesture that does not
turn a page — it scrolls the document itself, page boundaries and all — unless it
carries `Ctrl` or the right button is held under it, which magnifies the page under
the pointer instead (`Ctrl+wheel` is the gesture every viewer brings, and the held
right button is the same answer a clip's wheel already gives). The wheel over a clip is a
scrubber too (`wheelScrub` in `FilePanel`): a plain wheel steps it ten seconds, the
left button held a minute and the right button ten — wheel-up forward — and in a
footer it is bound to the media box rather than the whole pane, so the wheel over
the listing still scrolls the listing. In the *display* the media box is not the
element (`overStageMedia`): the wheel is measured against the picture's own
rectangle — an image's element is the whole stage with the picture letterboxed
inside it — and against the transport directly under it, so a wheel on a clip's
picture or on its bar seeks, while one over a *picture* — an image, which has
nothing to move within — is the folder's wheel like any other, as is one anywhere
else in the pane — the letterbox, the padding, an emptied display — which steps the
*folder being browsed* instead: one row a notch, up for the row above and down for
the one below, which a display follows on its own. That is a way of flicking
through what a display is showing without leaving the mode, and a wheel turned with
a button held is part of that press's gesture here too, so its release neither
leaves the mode nor counts as a click.

### An action on a clip is answered by a YouTube-style on-screen display

A pause, a resume or a seek flashes a glyph over the picture that holds for a
moment and fades on its own (`PlaybackOsd.vue`, `styles/osd.css`) — nothing is
permanently drawn over the video, and a repeat of the action restarts the flash
rather than being swallowed. It is a play/pause glyph in the middle, or a direction
chevron with how far the clip was stepped on the side it is moving toward — seconds
as `10`, and a coarser step as `1m`/`10m` (`formatSeekStep`), at the size of the box
it is over: the enlarged display's, or — when no display is up, so the footer's own
preview is the thing being driven — the small thumbnail's, compact. The overlay owns
only the *animation*: it reports the end of the flash back with a `done` event, so
no timer has to be kept in step with the CSS, and it never takes a click
(`pointer-events-none`). The footer and the display keep one display each, since the
two can be showing different clips. A seek is flashed in `seek()` itself, so the
keyboard, the wheel and the coarser Ctrl steps read the same, while a drag of the
transport does not — that is a scrub with the bar under the pointer rather than a
step.

### The full-screen mode is the display, presented over the whole window

It is not a third thing to maintain: `Ctrl+Enter` (and a triple-click on a media
file's name — or, in the wall, anywhere on its tile, since a tile *is* its name and
its picture — which is the same gesture with the mouse) opens the display the arrow
keys already drive and asks the pane showing it to lay it out over everything
instead of in its pane (`stageFullscreen` in `App.vue`, broadcast to both panes; the
overlay in `FilePanel` becomes `fixed inset-0 z-50` — the pane row is `isolate` and
its parent is positioned, so the fixed layer paints over the tab strip and the
terminal without anything being teleported or hidden). Everything else is untouched:
the pane that asked keeps the keyboard, so arrowing still browses the folder and the
media follows the cursor; seek, play/pause, the wheel, the transport and the sound
ramp are the same code. The display is the panes' business, so a pane
presentation's `Tab` and `Escape` are claimed with the panes' other keys — only
while the panes hold the keyboard — while the full-screen presentation, covering the
window, owns the two wherever the keyboard is, as the viewer owns its `Escape`: a
terminal nobody can see must not be the thing that answers them.

The run of clicks is *counted*, not asked of the browser, and it is taken on the
**scroller** rather than on a row. `event.detail === 3` looks like the whole
gesture, and `onListClick` used it at first — but the second click starts the pane
display, and the work that takes (a model read and parsed, a clip mounted) lands
between the second click and the third. A count the browser takes from how the
clicks are *handled* then runs out, and a quick triple-click stops at the
double-click that displayed the file: the third click reads as the first of a new
run. Taking it on the scroller is the other half. A press and the release that ends
it do not always come up on the same element — building the display can replace the
DOM under the pointer — and a `click` whose two ends share no row is dispatched to
their nearest common ancestor instead, so a handler on the row never hears it,
however it counts. Both scrollers feed the one place: the details `<ul>` by a `click`
binding of its own, the wall's by forwarding `list-click`. The entry comes from
`[data-path]`; a click that landed on no row at all *continues* the run on the
cursor's entry rather than starting one, since with no run behind it it is a click
on nothing. `countEntryClick` counts three on one entry within `TRIPLE_CLICK_MS`,
measured from the events' own `timeStamp`s — stamped as the clicks arrive, not when
the main thread gets round to them. The listing's gesture therefore covers a whole
row rather than its name alone, which is what the wall's tile already was.

The reveal still grows out of the footer thumbnail — the source pane is behind the
overlay, not unmounted, so its footer is still measurable — and the reverse still
shrinks back onto it. A display that is already up changes *presentation* rather
than being entered or left, and that travels the same way
(`switchStagePresentation`): the media is laid out in the other box and then put
back onto the rectangle it had in the one it left, so the picture glides between its
pane and the window rather than jumping between two sizes, the transport travelling
with it. The far end of that travel is *measured* after the layout has turned —
which keeps a clip honest, since its box is measured from the area it sits in, so
the new area is fed in before the media is — and both flushes are microtasks of one
task, so the media is never painted at its new size before the motion that brings it
there. For the length of that motion the display counts itself a `z-40` layer
(`stageTravelling`), because it hangs over the other pane on the way and the divider
between the panes is a `z-30` one: at the pane's own rank the divider would be drawn
across the picture, which is what the handle wants at rest (its grab band and
re-centre button reach into the panes) and exactly what must not happen mid-travel.
What the display sits on is its own always window-sized layer (`stageBackdrop`):
transparent in the pane, opaque over everything else, and *faded* rather than
switched, because on the way back into the pane it has to go on covering what the
media is still hanging over until the picture has landed. That is also why leaving
the mode holds the full-window layout until the dismissal has landed
(`fullscreenPresentation` latches past the `fullscreen` prop when the mode is being
*left* — a presentation change, by contrast, moves it at once): snapping the overlay
back to its pane under the shrinking picture would resize the media out from under
its own animation. The pane row is `isolate` *and* `relative z-10`: isolation
confines the panes' own z-ranks to the row, but it also confines the fixed overlay
that lives inside a pane, so the row must itself be a positioned stacking context —
a non-positioned row is painted before the terminal that follows it, and the overlay
then sits under the command line instead of over it.

## The viewer

### The viewer is a modal overlay over the panes and terminal

`App.vue` renders `FileViewer` absolutely inside a `relative` wrapper that holds
`main` and `TerminalPane`, so the title and status bars stay visible. While a file
is open the window capture handler consumes only `Escape` and returns for everything
else, so Monaco — not the panes or the shell — owns the keyboard. Escape closing is
*delegated* to the viewer only for the question of whether there is anything to lose
— it exposes `isDirty()` via a template ref, since only it knows whether an edit
(F4) has unsaved changes — while the app owns the answer: a dirty buffer stages the
same kind of in-app `ConfirmDiscard` dialog as the copy and delete confirmations
(`discardOpen` in `App.vue`) rather than an OS `window.confirm`, so every prompt in
the app looks and behaves alike. Its Cancel hands focus back to the editor via the
viewer's `focusEditor()`, and its Discard is what actually closes. `Escape` is
claimed at the window level rather than as a Monaco command so that even a viewer
with no editor — one whose Monaco would not load — still closes. Ctrl+S is a Monaco
command, which the capture handler deliberately lets through untouched. A *save*
failure sets `saveError` (a header strip) rather than `error`, because `error` swaps
the editor's container out of the DOM — using it would unmount the very buffer the
user is still editing. A file the read had to truncate is refused for editing
outright: saving it back would write only the first 8 MiB and silently destroy the
tail.

**A file nothing can be shown of never opens the viewer at all.** `openViewer`
reads the file first and hands the `FileContent` to the viewer as a prop, rather
than letting the viewer read it: main refuses a binary or a non-regular file, and
that refusal is the *pane's* notice to give (`state.error` in the footer, exactly
like a failed copy), so F3/F4 on a binary leaves the listing and the command line
where they were instead of covering the window with an overlay whose only content is
the message. That notice is worded for the user rather than quoted from main — `"x"
looks binary — cannot be opened for viewing` (or `for editing`, as F4 asked) — since
`EBINARY: "x" looks binary` says what the machine found and not what was wanted;
every other failure keeps the `code: message` the panes report elsewhere. Escape
puts the notice away, after the things it would otherwise leave (an open search box,
a typed command line, an expanded terminal). A read is async and the cursor can move
— or another F3/F4 start — while one is in flight, so a request token guards it, and
closing a viewer retires the pending read with it. The viewer therefore exists only
with something to show, and its own `error` is Monaco failing to load.

### Viewing (F3) has no cursor, because its keys are a viewer's and not an editor's

The arrows scroll the document a line at a time, the pages a screenful, and
`Home`/`End` jump to its ends, instead of walking an invisible caret that would keep
the view still until it had passed the bottom of the screen. The remap is
`editor.addAction(...)` — not `addCommand` — at the core commands' own `scroll*`
ids (`scrollLineUp`/`scrollLineDown`/`scrollPageUp`/`scrollPageDown`/
`scrollEditorTop`/`scrollEditorBottom`), gated on `'textInputFocus'` so it stays out
of the find box the way Monaco's core navigation does, and only in view mode — F4
keeps the caret. `addAction` is not a style preference: a standalone editor's
`addCommand` registers a *global* dynamic keybinding whose `when` clause carries no
editor scope and which nothing unregisters, and its weight (1000) beats Monaco's own
core bindings (0). Such a leaked binding outlives the viewer and swallows the arrow
keys of a later F4 editor — its handler triggering the scroll on a disposed editor,
so the caret never moves — which is exactly the bug this replaced. `addAction` scopes
the binding to the editor's own `editorId` and returns a disposable, so the remap
lives and dies with the view. The caret itself is hidden by `styles/viewer.css`
(`.viewer-no-cursor .cursors-layer { display: none }`, the host carrying that class
only when read-only), which leaves the selection highlight — a different layer — so
the mouse still selects and copies; the current-line highlight goes too, via
`renderLineHighlight: 'none'`, since with no caret there is nothing for it to point
out.

### The editor wraps its lines by default

A long line that runs off the edge is the common nuisance in a file manager's
editor: prose is written to a width, and a sentence that continues past the edge
is read by dragging the horizontal scrollbar. So the editor wraps by default.
Code is where the opposite is true — an unwrapped line is easier to scan as a unit
— so the gesture is a choice rather than a rule: `Alt+Z`, the chord every editor
that wraps uses, and the header's **Wrap** button turn it off and on again. The
key and the two tooltips are spelled once in `shared/editorWrap.ts`, so the
action, the button and the documentation cannot drift apart.

The preference is one for the whole app (`useEditorWrap`), shared by the overlay
and a pane's in-place editor, so switching it in one is the answer the next one
opens with. It is a session preference rather than a remembered one: the next
launch opens wrapped again, which is what "by default" means for a viewer used for
prose as often as for code.

### The changed-line gutter is diffed in the renderer

A file's changes against HEAD are hidden by default — opening a file to read it
must not arrive already marked up — and the header's **Diff** button (`Alt+D`)
turns them on and off. They can be shown two ways: **inline**, with both sides of
each change interleaved on screen — the buffer's lines as a faint tint and a
gutter bar (green for an addition, amber for a change), and HEAD's removed lines
drawn above the run they were replaced by, on the same removal tint, so a
modification reads as its old line then its new one and a removal reads as the old
line alone — or **side by side** (`Alt+S`, or the header's **Side by side**
button), with HEAD in a second read-only Monaco editor beside the working copy.
Both choices are session preferences like the wrap choice, and asking for a diff
of a clean file is what makes the viewer fetch its baseline for the first time.
A triangle is left in the gutter at each removal and a mark sits in the overview
ruler for every run. It is the same question the panes' dots answer, asked of the
file rather than the listing, and it is drawn in the same palette (`DIFF_COLORS`,
read from `gitMark.ts`, so the editor and the rows cannot drift apart). **The
baseline is HEAD and not the index** on purpose: a change already staged still
reads as changed from the last commit, which is what the pane's own dot says
about it, where a diff against the index would blank the view for a file the row
is still showing as modified.

**Side by side is the same comparison and the same decoration builder, split
across two models.** The baseline editor is read-only, in the same language and
theme, and its removed lines are tinted on the left while the buffer's added and
changed lines are tinted on the right, with the changed stretch still pointed
out within a paired line on both sides. Each change whose line counts differ leaves blank view zones on the
shorter side (`sideBySideSpacers` in `lib/diff.ts`), equal to the difference, so
identical lines below stay level on both halves; the two editors then share one
scroll position, copied between them under a guard. Wrapping is turned off while
side by side so a line is always one line height and the spacer arithmetic stays
exact; the wrap preference returns when the diff leaves that layout. The label
strip names the two sides HEAD and Working copy.

**One find widget searches removed lines and both halves of a side-by-side
diff** (`lib/diffFind.ts`). In the inline diff a removed line lives only in a
view zone, not in the buffer's model, so Monaco's find widget used to report "No
results" for a word that was on screen. In side by side the baseline is a
second editor with its own model, and the viewer had two separate searches
instead of one field over both halves. The bridge attaches to the primary find
controller's model when its widget opens, searches the secondary side — the
drawn removed lines inline, or the whole baseline model side by side — with the
same options as the buffer's search (case, regex, whole word and search scope),
merges those matches into the widget's ordered match list, and maps each one to
a distinct zero-width position in the primary model so Monaco's count,
next/previous navigation and reveal work with a real range. Side-by-side match
ordering and synthetic positions follow the aligned visual rows the spacers
produce, so matches on one row read left half then right half; the baseline
matches are decorated in the baseline editor and a baseline current match is
selected and revealed there as well. The inline current removed match is
highlighted in its row. The baseline editor has no find widget of its own: its
`Ctrl+F`, `F3`/`Shift+F3` and replace keys open or drive the primary editor's
unified find. Replace and replace-all still act only on the editable buffer,
since a removed line or the read-only baseline has nothing to rewrite.

**The exact changed stretch is pointed at on top of the line's faint tint.** A
run that sets an equal number of baseline and buffer lines against each other —
the ordinary modification — is paired line by line, and each pair's two common
ends are trimmed (`lineSpan`, `lib/diff.ts`), leaving the characters that actually
differ; those are drawn more strongly, as a Monaco inline decoration on the buffer
line and as a span inside the removed zone, so a one-character edit does not read
as a rewritten line and a swapped word stands out of the line it sits in. The trim
is at the character level rather than the word's: it is what makes ` key` versus
`-key` point at the space and the hyphen rather than at the whole word, and it
costs a single pass over the pair. A run that does not line up one to one — a
lopsided rewrite, an insertion, a removal — has no pair to compare and keeps the
whole-line tint alone, which is also all an addition has, having no baseline line
to differ from.

**The removed side is a view zone, not a decoration**, because there is no buffer
line for it to be a decoration *of* — the text it names is gone from the model.
Monaco's `IViewZone` is the mechanism the diff editor itself uses for this: a
`domNode` the viewer builds from the baseline's own lines (`removedLinesNode`),
each on the editor's line height so the interleaved old content lines up with the
buffer beneath it, placed after the line the run sat behind (or above the run's
first buffer line, for a change). A zone reserves a fixed `heightInLines`, so the
old lines are drawn as they were and clipped at the right rather than wrapped: how
many lines a wrapped one would need is not known before the zone is placed. A run
larger than `MAX_REMOVED_LINES` shows that many and counts the rest in a final row,
so a whole-file rewrite does not become a hundred thousand nodes. The zones are
rebuilt with the decorations on every repaint, from the same comparison, so what
HEAD held moves with the text exactly as the rest of the view does.

**The comparison is made in the renderer, and main only supplies the baseline.**
The user edits an unsaved buffer, so a diff taken once at open would drift under
the caret the moment a line was inserted above it; re-running it against the
buffer is what keeps the marks on the lines they belong to, and that can only
happen where the buffer lives. Monaco's own diff engine was the obvious choice and
was turned down: it is reachable only through a second diff editor or through an
untyped import into its internals, either of which is more than a longest-common-
subsequence over lines costs (`lib/diff.ts`). The common head and tail are trimmed
before anything quadratic runs, which is what keeps an ordinary edit — and even
most large ones — from ever reaching the matrix at all; a stretch that would
outgrow `MAX_CELLS` is shown as one change rather than guessed at, and the whole
thing is debounced so a keystroke does not re-run it for every character. Lines
are compared without their terminators, so a checkout that shifted line endings
under `core.autocrlf` does not read as a whole-file change.

**A baseline is read as soon as it is needed, and never before.** App.vue still
asks for it when the pane's own git view already marks the file as changed, so a
changed file's first diff toggle is immediate, though the diff stays hidden until
the toggle asks for it. Every other file has no baseline until the viewer needs
one: turning **Diff** on (even on a clean file, to show that it has no changes)
or editing the buffer while the diff is on makes the viewer fetch one. A file
that is only looked at with the diff off costs no `git show`, and a clean file
edited here still gets its diff as soon as it is shown. The answer, once given,
is settled: a path outside a repository, a symlink and an oversized blob each
leave the view plain with a short header notice and are not asked again.

Main answers `git:file-base` with `git show HEAD:<rel>`. A path HEAD has no blob
for is new content — a new, staged-add or untracked file — and comes back empty, so
every line reads as added, which is what is true of it; a path git *ignores* comes
back as no baseline instead, the same nothing the panes' dots say about it. A
`truncated` read is given no baseline, because the part the viewer could not show
would read as one enormous deletion against the whole blob; a symlink is given none
either, since its HEAD blob is the link's own text and the viewer was handed the
file it points at.

### Monaco is imported only when the viewer first opens

Its workers are answered by `MonacoEnvironment.getWorker` with Vite `?worker`
imports in `lib/monaco.ts`. Monaco 0.57 otherwise builds its workers from
`new URL('...worker.js', import.meta.url)` paths inside `node_modules`, which do not
survive the build; installing `getWorker` before the first `editor.create` is what
makes the base and language workers load (verified under both dev `http://` and the
`file://` production build). F3 stays closed to anything that is not a regular file
— opening a FIFO would block — and main's `fs:read`, which the opener runs before the
viewer exists, re-checks that with `O_RDONLY | O_NONBLOCK` plus a NUL-byte binary
test and an 8 MiB ceiling, so the viewer is only ever opened for text an editor can
show (or a `truncated` flag), and `fs:write` (the save) refuses a target that exists
but is not a regular file or symlink.

**The language is the file's name first and its shebang second** (`languageFor` in
`lib/monaco.ts`): an extension or a known filename is the deliberate signal and wins
(`foo.py` is python however it starts), but the fallback is no signal at all, and
the file it leaves grey is exactly the extensionless script (`manage`, `configure`)
whose first line names its interpreter — so `#!/usr/bin/env python3` is highlighted
as python. Only interpreters with a tokenizer that fits are mapped: Monaco has no
awk or expect, and `fish`/`csh` are close enough to the shell tokenizer only in
name, so those stay plaintext — a script in the wrong colours reads worse than none.
The first line costs nothing to read because the viewer is handed the text anyway.
A **curated filename table** (`FILENAME_LANGUAGES`) fills the names Monaco declares
no tokenizer for, because Monaco's shell claims `.sh`/`.bash` and no filename at
all, which left every rc file a shell reads (`~/.bashrc`, `~/.profile`, `~/.zshrc`)
grey. It holds only names whose language is certain — `.vimrc` and `.inputrc` are
not shell and Monaco has no tokenizer for them, so they stay plaintext rather than
borrow the shell's colours — and a name Monaco itself claims still wins.

**A curated key matches a basename in three shapes**, which is what lets one table
hold dotfiles, extensions and compound names at once (curatedNameMatches): the
whole name (`bashrc`), the dotted tail of a compound name (`.bashrc` claims
`bash.bashrc` — `/etc/bash.bashrc` is both a distribution's name for the file and a
compound one — and `.zsh` claims `run.zsh`, so a dotted key also stands in for an
extension Monaco does not declare), and the bare head of one (`dockerfile` claims
`Dockerfile.dev`, `containerfile` claims `Containerfile.prod`). Keys are tried
longest first, so `foo.zsh-theme` is `.zsh-theme` and not the `.zsh` inside it. Each
rc name is listed twice on purpose: the dot is how a home directory writes it and
its absence how a distribution ships it (`/etc/profile`, `/etc/zsh/zshrc`), and
which name belongs to which shell is read from GitHub's Linguist, the reference
list for it. The shebang side follows `/usr/bin/env` past its own options and the
`VAR=value` assignments it accepts, so `#!/usr/bin/env VAR=x python3` is python too.

### Shiki is the highlighter

**The grammar set is Shiki's, not Monaco's.** Monaco ships 81 hand-written Monarch
grammars — no TOML, no Makefile, no CMake, no Nix, no Vue, no Haskell — and its own
TextMate-based colouring lives in the extensions of VS Code, which Monaco does not
have. Shiki runs those TextMate grammars (the ones VS Code itself uses) over ~200
languages, and its `languages.setTokensProvider` integration point is the same one
Monarch uses, so it *replaces* Monaco's tokenizer for a language rather than sitting
beside it. `lib/shiki.ts` is the only module that knows Shiki exists.

**The name tables above decide the language id, and Shiki colours it.** A file's
name still resolves through Monaco's registry and the curated table, and
`installShiki` adds the formats Monaco has never had (TOML, Makefile, CMake, Nix,
Vue, Svelte, Zig, Haskell, Erlang, Groovy, vimrc, nginx.conf, `.env`, Jinja, …) with
their extensions and filenames, so `languageFor` needs no second resolver. Seven
Monaco ids Shiki spells differently are mapped (`dockerfile` → `docker`, `shell` →
its `shellscript`, `proto` → `protobuf`, `msdax` → `dax`, `sol`, `mysql`/`pgsql`/
`redshift` → `sql`, `restructuredtext` → `rst`, `systemverilog` →
`system-verilog`); a Monaco id Shiki has no grammar for (`cameligo`, `qsharp`,
`redis`, `st` and a dozen esoteric others) loads nothing and keeps Monaco's own
tokenizer.

**The JavaScript regex engine, not Oniguruma.** TextMate grammars are written for
Oniguruma, which Shiki can run as WebAssembly — but compiling wasm needs
`wasm-unsafe-eval` in `script-src`, and the renderer's CSP is deliberately
`'self'`. Shiki's JavaScript engine transpiles the same grammars to native
`RegExp` at load instead: no wasm, no CSP change, and every built-in grammar is
supported on it. Speed is not the argument in either direction — measured on a
193-line file, Shiki's JS engine tokenized in 0.6 ms and Oniguruma in 1.1 ms, and
Monarch is in the same range.

**The themes are `dark-plus` and `light-plus` — VS Code's own — inherited over
`vs-dark` and `vs`.** The mapping is `@shikijs/monaco`'s
`textmateThemeToMonacoTheme`, with one change: `inherit: true`. Without it Monaco
drops the base for good, and every language left on Monarch's tokenizer goes grey;
with it, the two palettes coexist because they *are* the same VS Code family, and
`dark-plus` is exactly what `vs-dark` approximates, so nothing about the editor's
dark look moves. Both are loaded up front, because the appearance can change while
an editor is open: a switch is a *re-registration* — the same grammar's provider
built again from the other palette's colour map and handed to Monaco, which
re-tokenizes the open models — rather than a reload. `installShiki` defines the
base stand-ins for both theme ids before its first await, so an editor can never
ask for a theme that does not exist.

**Colours cross the bridge as scopes.** Shiki hands back a token's *colour index*,
which Monaco cannot take; the provider maps each colour and font style back to the
theme rule that carries it (first rule wins) and gives Monaco that scope name. The
round trip is colour-exact by construction but scope-lossy — a TOML string comes
back as `markup.deleted`, because Dark+ gives both the same colour — which is
irrelevant to a viewer that only paints, and is what `@shikijs/monaco`'s
`shikiToMonaco` does too. That package's function is not called as-is: it registers
a provider for *every* loaded language on every call and patches
`monaco.editor.create`/`setTheme` to install itself, which is wrong for a page that
loads grammars as files arrive (and cannot carry the Monaco/Shiki id mismatch), so
`lib/shiki.ts` writes the provider out — thirty lines, with the package's mapping
helpers.

**One grammar chunk per language, fetched on demand.** `lib/shikiLanguages.ts` is a
generated table of 360 dynamic imports (Shiki ships a module for every name its
grammars answer to: `js` beside `javascript`, `py`, `sh`, `yml`, `dockerfile`,
`makefile`), so the bundler emits a chunk each and nothing is fetched until a file
or a fence asks for it. A module carries the grammars its language embeds and
itself last (`vue` brings HTML, CSS, JSON and TypeScript), and the id Shiki
registers under is that last grammar's name — which is how `dockerfile` loads
`docker`. Shiki itself is imported dynamically inside `loadShiki`, so the module's
own chunk is a thin wrapper and the engine, core and theme land beside Monaco's
chunk rather than in the renderer's startup chunk.

**A failure to start is a degraded viewer, not a broken one.** Every entry point is
caught: a grammar that will not import leaves that language on Monarch's tokenizer,
an editor whose themes were never upgraded gets the base stand-in, and a fence
nothing knows stays plain.

## The terminal

### The mono font is bundled, not hoped for

`--font-mono` starts with `'JetBrainsMono Nerd Font Mono'`, an `@font-face` in
`main.css` over the two TTFs in `src/renderer/src/assets/fonts/` (Nerd Fonts
v3.5.1, the *Mono* cut so icon glyphs are one cell wide and the terminal grid stays
square; `out/renderer` emits them, and the relative `url()` survives the `file://`
build, covered by `font-src 'self'` in the CSP). It is there because
box-drawing/block/braille and the private-use-area glyphs a TUI labels itself with —
Nerd Font icons, Powerline separators — are in no stock mono face, so without it
every one fell to a per-glyph fallback or tofu. Only Regular and Bold ship; italic
is synthesised. Because the font is now a web font, the first `fit()` measures a
fallback, so `TerminalPane` re-fits on `document.fonts.ready` — otherwise the
cols/rows reported to the pty would keep the fallback's cell size.

### The terminal's cell is the font's own line box

Which is what keeps a TUI's frames joined. xterm 6 uses the *DOM* renderer by
default, which draws every character — box-drawing included — with the font; its
`customGlyphs` option, the one that would have xterm draw those glyphs itself, is
documented as not working with that renderer and does nothing here. So continuity is
a question of cell height against glyph ink: JetBrains Mono's `│` spans ~1.52em
(bounds -400..1120 on a 1000 upem), while `lineHeight: 1.25` made a 20px cell for
the 12px font and left ~3px of it empty below the ink — every row a short dash, a
frame of "pipes" that never join, next to an emulator whose cell is the font's
natural height. `lineHeight: 1.0` gives the same 16px cell GNOME Terminal uses (the
font's `hhea` line box: 1020 + 300 on 1000 upem, ~1.32em = 15.84px, rounded to 16),
and there the ink overflows the cell and consecutive rows meet. The bundled font's
glyph coverage is what makes this work at all: a font without a range would fall back
per glyph and break the grid.

Measuring it is a one-liner over CDP, and it is worth doing before reaching for
`customGlyphs`: `document.querySelector('.xterm-rows').firstElementChild` and
`getComputedStyle(...).height` gives the real cell height, and forcing
`document.head` `<style>.xterm-rows > div { height: 16px !important }</style>` shows
the joined frame without a rebuild.

### The terminal is a surface of its own, not the app's chrome

Its xterm `background` and `cursorAccent` are the `--terminal-*` tokens (the dark
palette's `--color-surface-2`, #2d2d30, and the light palette's white page), and
the `section` around it carries the same ground (so the host's padding does not
frame it in another colour). A TUI is entitled to lay its layout out against the
host terminal's *default* background — `SGR 49`, which is what herdr leaves its
sidebar and panes at while it paints only its chrome — and that only reads as
panels if the background differs from the chrome drawn on top. Sharing the app's
near-black `--color-bg` (#1e1e1e) put the two within a few units of each other
(herdr's base is #1e1e2e) and flattened the whole UI, while a standard terminal
background (GNOME's #2e3436) showed it correctly. It is not a colour-depth or
capability problem: herdr emits only truecolour (`38;2` / `48;2`) and its colours
arrive intact; the background was the only delta. The sixteen ANSI slots are
**xterm's defaults** (`#cd0000`, `#00cd00`, `#0000ee`, `#5c5cff`, …) in the dark
palette and **VS Code's light terminal set** in the light one, not one set for
both: ANSI standardises the slot names and not their RGB values, so any palette is
opinionated, and `TERM=xterm-256color` makes xterm's the reference a CLI tool's
colour choices are written against in the dark palette, while on a white page the
light set is the one that carries. The theme is handed to xterm again
(`term.options.theme`) when the palette changes, rather than the shell being
reloaded to be recoloured.

## Keyboard and focus

### Intercepted keys must `stopPropagation`, not just `preventDefault`

xterm handles keys from a capture listener on its own textarea and does *not*
consult `defaultPrevented`, so a merely-prevented navigation key is still forwarded
to the shell — Up recalls history and Home moves the line cursor, silently
corrupting a half-typed command. `consume()` in `App.vue` does both, and that
listener is registered in setup so it runs ahead of xterm's.

### Incremental search holds DOM focus in its input

so `handlePaneKey` in `App.vue` intentionally lets editing keys through (printable
characters, Backspace/Delete) and intercepts only navigation keys. Anything added to
that switch also changes search-mode behaviour — decide deliberately whether the
search box or the pane should consume it.

### Focus model

The command line holds focus whenever the terminal does not, so `focusPanes()`
*focuses the command line* rather than blurring. The search box and the terminal are
the other two focus targets. Navigation keys are intercepted in the window capture
handler; editing keys are left to whichever input owns them.

### `Ctrl+C` copies the name and `Ctrl+Shift+C` the path

The pair is the file manager's own — `Ctrl+C` the cursor entry's name,
`Ctrl+Shift+C` its path, on Explorer's "Copy as path" key — and it is claimed in
`handlePaneKey`, where a gesture for a pane's own listing lives. That placement is
the whole story of who *keeps* it: an expanded, focused terminal never reaches the
function, the viewer, a dialog and the pane menu own the keyboard above it, and a
search box (a text field with a selection of its own) is excluded by name. The
collapsed strip being a real command line — where a `Ctrl+C` nobody consumes is
readline's interrupt — is deliberately not a reason to withhold the key: a
`Ctrl+C` with the panes in front is always the copy, whatever the shell is doing,
and interrupting is what the *terminal* is for, reached with `Ctrl+O` (whose
expanded, focused self keeps readline's key outright). On the `..` row, or below
the last one, `copyEntryChoice` finds nothing and does nothing, and the key is
still consumed so it reaches no shell. The write is `navigator.clipboard`, the
renderer's own to reach, and a refusal is said in the pane's notice rather than
swallowed. Inside an archive the path copy uses `archiveDisplay`'s readable form,
since the NUL-joined location is internal and an entry is not a real path.

### The function key bar is the keyboard's, not a second table of gestures

The command row under the panes — every orthodox file manager has one, as the *key
bar* in mc and the *function key bar* in the Total Commander family — is drawn from
`shared/keyBar.ts` as a key and a word per slot, and a press on a slot *dispatches
that key*: `lib/keyBar.ts` builds the `keydown` (with `code` as well as `key`,
because the chords the key model spells with one read it) and the window's own
capture handler answers it. So the row cannot promise a gesture the app would not do
where the pane is now — a dialog in front swallows the press exactly as it swallows
the key, an expanded terminal keeps it, an archive answers with its own refusal —
and there is no second list of operations to keep in step. The slots stop at `F8`
because `F9` is the family's menu bar (there is none here) and `F10` its quit (the
window has its own close button); the app's own chords are not slots, and F1's help
annotates them instead.

The row is *pointer chrome* over a keyboard the panes own: a press takes no focus
(`mousedown.prevent`), so clicking Copy leaves the caret exactly where it was on the
command line, as a pane's title bar does.

The chevron is pinned to the row's right end and is deliberately *not* inside the
part that collapses: the row's height animates to nothing (`overflow: hidden`)
around it, so the door back never leaves the screen and never moves. It stays a
small bordered chip over the command line's right end, where there is no text of
consequence — the prompt is at the left — and opens the row again where it was.
Whether the row is shown is one remembered state for the window
(`userData/key-bar.json`, as the hide mode is), not a tab's and not a pane's, since
the row describes whichever pane is active.

The row is drawn only while the terminal is collapsed: expanded, the terminal owns
the keys and the panes are not on screen to have gestures for. It carries no
z-rank of its own — the pane row's `z-10` has to keep covering it, or a full-screen
display would leave the row showing under the picture — while the collapsed
chevron hangs over the command line. The terminal is therefore `isolate`: its own
ranks (the archive scrim's `z-10`) are the terminal's business, and must not paint
over the chevron that sits above its right end. The file picker, whose window has
one pane and no function-key row, has no row at all.

## Styling

### Tailwind v4 is configured CSS-first

`@theme` in `src/renderer/src/styles/main.css`. There is no `tailwind.config.js`.
Theme tokens are the design system — prefer `bg-surface`, `text-fg-dim`,
`border-border` over raw hex values. The terminal resolves its font from the
`--font-mono` token at runtime, so the mono font is defined in one place.

### The palette is a choice, and the help is where its switch lives

The app has two palettes, not a dark one and an inverted one. `@theme` carries the
dark tokens (what the window was) and `html[data-theme='light']` carries the light
palette's counterparts: `bg` a shade under the panels, `surface` the panels, the
hairline visible without being a line drawing, and the colours that *mean*
something — a folder, a program, an archive, a mark — deepened until they carry on
a pale ground. `color-scheme` follows the palette too, because the platform draws
the parts the app does not: a `<select>`'s open list, a caret, a checkbox.

**The selection band is a token of its own.** `--color-cursor-band` is the surface
under the row the keyboard is on, and in the light palette it is a pale blue that
the rows' own colours sit on and that black text can be read against. The accent
stays the blue of a button's fill and a focus ring, where `text-white` is still
correct — so a cursor row could not go on borrowing it.

A palette is not only CSS: the pieces the app hands to something else are given
the palette in force and again when it changes. The **terminal** is a program's
surface, so its ground and ink are its own tokens (`--terminal-*`), its sixteen
ANSI slots are the light set VS Code's light terminal uses, and a live shell takes
the theme again through xterm's options rather than a reload. The **viewer** loads
both of Shiki's VS Code themes up front — a switch is a re-registration of the
same grammars from the other colour map, which is what makes Monaco re-tokenize
the open models — and the document viewer typesets again, because a mermaid
drawing's colours and a fence's inline colours are baked in when they are drawn.
The same principle is why a theme change is a *repaint* rather than a reload: a
display that is playing, a document's scroll position and a shell's scrollback are
all still where they were.

**`System` is not a third palette.** It says the window follows the desktop's own
preference, read through `matchMedia` and watched — and naming a palette stops the
following. It is resolved in the main process too, for the window's backing colour:
that shade shows in the moment before the page paints and in the gap a resize
opens, and a light window backed with the dark shade would flash it. The renderer
reads the remembered state *before it mounts*, which is the other half of the same
promise: the first frame is already the palette it was left in.

The switch itself is on the F1 help screen — the one surface the app already treats
as "everything about what you are looking at" — as a panel in the window's corner
that the callout cards are placed around, and the title bar's gear drops the same
panel from the title bar as a popover of its own, without the callouts: the gear
is where a pointer looks for a setting, and it answers with settings rather than
with help. Each surface holds Tab inside the panel rather than let the focus reach
a control the window behind is covering.

**Animations are a switch, and it is one rule.** The app's motion is written all
over its styles — a row's flash, a title slot growing, a card floating in, a bar
creeping — so `html[data-animations='off']` zeroes every duration at once and lands
each animation on its end state: the wall is simply there, the card is simply
placed. The motion the app builds in JavaScript asks the same state before it
starts: a mode morph runs its change without a flight, a hide-mode change is the
new listing, the card shuffle is the swap, and the fill that creeps between
progress reports steps when there is news instead. `lib/motion.ts` runs a Web
Animations call for no time rather than not running it, because those flights have
promises hanging off them — a gesture that never starts is a gesture that never
settles.

### The renderer CSP

It lives in `src/renderer/index.html`. Dev-only allowances (`ws://localhost:*`,
`'unsafe-inline'` styles) are required for Vite HMR, and `img-src data: mc-media:` /
`media-src mc-media:` let a footer show a preview and a display stream an image,
clip or audio file the renderer has no URL of its own for. `blob:` in `connect-src`
and `img-src` is for `GLTFLoader`’s embedded GLB textures.

### A hover text is the app's own chip, and a `title` is how one is written

Every hover text the app has was a `title` attribute, and a native one is a
platform drawing: a pale rectangle in the system's font, roughly a second after
the pointer stops, in colours the theme has no say in. So `lib/tooltip.ts`
adopts them. On a hover the attribute is lifted off the element — which is what
stops the platform's tip — its text is drawn in one chip (`styles/tooltip.css`)
and the attribute goes back when the pointer leaves, so the element keeps the
description a screen reader reads. **A hover text is therefore still written as
`title`**: one spelling, in the component that owns it, and the chip is drawn
the same wherever it comes from. A control that resolves its text at render time
— a document's link, whose target is not known until the file is read — hands it
over as `data-tip`, or `data-tip-mono` for a path: the door for a text that is not
known until the control is drawn, drawn like any other.

The chip is a `surface` card with the panes' hairline and a lift deep enough to
clear a busy listing without a backdrop, so it reads as part of the app rather
than as something the window manager put there. Its text is the one place a
hover text is *typeset*: a chip of more than one line is led by its first line
as a label over a hairline (`This pane: …`, a transfer's own phrase) — unless
that line is a list item, which a line opening with a `•` always is: an item is
never the label, and its mark hangs outside the text so a long one wraps in a
column under its first word. A blank
line is a second block with its own spacing, the keys a text names — `(Ctrl+S)`,
`Alt+Z`, `(Esc)` — become the same small caps the F1 help draws them in, and a
text that is one path or one timestamp (`symlinkTarget`, `formatExactDate`) is
drawn in the mono face, where a place cannot be mistaken for prose.

Where it sits is one rule: just above the pointer, caret turned down at it, when
the window has room there — below it otherwise, held inside the window's margin,
with the caret dropped when the chip had to be held away from the pointer. It is
not tied to the anchor's box: an anchor is not always as small as the thing it
describes — a column header is a whole column wide — so a chip over the element's
centre would stand half a listing away from the pointer it answers. It is a
reward for
*stopping*, never for passing: every anchor waits the same three quarters of a
second from the moment the pointer arrives on it, and moving to another anchor
starts the wait over — so crossing a listing, or a toolbar on the way to one
button, shows nothing. It is fixed to the window (no scroll box can clip it), takes
no pointer (it can never swallow the click it describes), and goes away on a press,
a wheel, a scroll, a resize, a blur, a key, or the anchor leaving the document. An
open `<select>`'s list is a surface of its own, not the control: its rows are not
anchors, so a pointer on one starts no chip. A chip for the control would be drawn
behind the list — the `::picker(select)` is in the top layer, above every
`z-index` — and would show as a box's edges round the menu. The control's `title`
is lifted all the same: left in place, the platform's own tip would come up over
the menu, which is worse than the chip it replaces.

## Archives

### A place inside an archive is one path string, joined by NUL

A pane's whole identity is one absolute path, and it feeds the listing, the watcher,
git, the size walk, the marks, the cursor anchor, the transfers, the viewer and the
shell sync. Entering an archive therefore cannot be a second kind of value threaded
through all of them without a refactor that would touch everything to say nothing.
Instead a location is still one string, `<archive>\0<inner>`: NUL cannot occur in a
POSIX path *or* in an archive entry name (names are NUL-terminated), so the
separator is unambiguous, and `<inner>` empty is the archive's root. Every
path-keyed thing keeps working by string equality — marks, the cursor's
`resolveAnchor`, the size-walk map, the watcher's `event.path === state.path` — and
the branching is confined to main's `fs:*` handlers plus a handful of renderer
spots. The NUL form is internal: nothing is ever handed to a syscall or shown;
`archiveDisplay` is what the title draws. (`src/shared/archive.ts` holds the model
and the enterable-extension list; `src/main/archive.ts` is the pure reader.)

The alternative — a slash syntax like `foo.zip/inner` — was turned down because a
real folder can contain a file literally named `foo.zip`, so the string would be
genuinely ambiguous. Nesting falls out of the NUL model for free (`a.zip\0b.zip\0x`),
though v1 stops at one level.

### 7z is asked, not reimplemented — and the tar inside a `.tar.gz` is followed

Reading archives shells out to `7z` (`src/main/archive.ts`), probed once and
remembered exactly as git and ffmpeg are (`MC_7Z` names a binary off the `PATH`),
and answered with nothing drawn when it is absent: `fs:can-archive` is false and
Enter on a `.zip` opens it with the system, as it did before. A library was not used
because the reach is the point — one dependency opens zip, 7z, tar, the tar
compressions, rar, cab, iso, deb, rpm and more — and a bundled JS library covers a
handful of those at best.

A `.tar.gz` lists as a *single* member (`t.tar`), so listing one is a second 7z on
the tar inside it, chained through a pipe (`run7zPipe`, `x -so` into `l -slt -si
-ttar`) so neither the tar nor the wrapper is ever written to disk; the wrapper is
recognized by 7z's own `Type` (gzip/bzip2/xz/zstd/…) plus a single `.tar` member, so
a zip that merely *holds* a `.tar` is not mistaken for one. Reading an entry out of
such an archive is the same chain ending in `x -so -si -ttar`. A name is handed to
7z in both spellings (`name` and `./name`) because a tar rooted at `.` stores
`./name` while a zip stores `name`, and 7z treats a name it cannot find as a warning
rather than a failure — the normalized form alone would silently read nothing from a
`./`-rooted tar.

Directories are *synthesized* from the entry paths as well as read from explicit
records, because zip often stores no record for an intermediate directory; the
parsed listing is cached by the archive's mtime, so moving between folders of one
archive does not re-run 7z.

### An archive is a directory you walk into, and the title says which it was

`Enter` on an enterable archive descends into it (`joinArchivePath(entry.path, '')`),
and `..` at its root leaves to the folder that holds it, cursor on the archive. A
*directory* merely named `foo.zip` is never an archive: `activate` only descends for
an entry whose `kind` is `file`, and the listing already draws a folder-icon for a
directory and the gold archive-icon for a file.

The title is where the two could be confused, so the archive's own name is drawn
**in the archive hue** — the same gold `lib/fileIcon.ts` draws an archive's icon in
— with the full path in its tooltip, and the segments are joined with `/` and no
space between them, so the title stays one path:
`/home/laci/Downloads/3DPrinter/3DP_Material_profile_igus-filament.zip/docs/readme.txt`,
the archive file's name in gold. A folder named `foo.zip` keeps the plain title
colour. `archiveDisplay` is the one place that split is read.

### What an archive cannot yet do is said, not attempted

Writes *into* an archive — save (F4), delete, rename, mkdir, copy in — are refused in
main (`ENOTSUP`) and guarded in the pane, because every update 7z offers is a whole-
archive rewrite: it writes `<archive>.tmp` and renames it over the original, so
renaming one entry in a 4 GB archive costs a 4 GB copy and 4 GB of free space (the
same is true of Info-ZIP `zip`, measured). Extraction and compression are therefore
the two archive writes we do offer, and neither edits an archive that exists. A video inside an archive is not previewable
(the ranged `mc-media` stream serves a real file, not an entry) — `previewKindFor`
gives up the video answer while an image still previews. Git is not asked (nothing
inside an archive is in a work tree), no watcher is opened (there is no inotify for
it), the panel↔shell `cd` sync and the Alt+A/Alt+Enter path pastes are handled
specially, and a file inside an archive is not run or opened — reading it is a read
of its bytes, but starting or opening it needs it extracted first.

The terminal is the one thing made *visibly* unavailable rather than merely left
alone. A shell cannot be *inside* an archive, and a shell that silently sits in the
archive's parent while the pane shows the archive's contents reads as out of sync —
so while the active pane is inside an archive the terminal is **disabled**: the strip
keeps the shell's own prompt — its cwd path — under a light scrim, dimmed enough to
read as not in use but not so much that the path is lost, with the note saying so
centred over it as before, while input is refused at the source (`disableStdin` on the
xterm, so a keystroke produces nothing rather than being swallowed somewhere visible),
focus is handed to the panes, and the path pastes are skipped. `archiveMode` in `App.vue` is the
one signal; `TerminalPane`'s `disabled` prop acts on it. The shell itself is left
running — it is the workspace's, and killing it for a navigation would lose the
session — and is still anchored to the directory holding the archive
(`useWorkspace.shellTargetFor`) so it re-syncs to something real when the pane
leaves, which is what the pane's path changing re-runs.

### Extraction is the archive's one write, and it is settled before 7z runs

The entries can leave. `F5` inside an archive — the key that elsewhere copies to the
other pane — extracts what its marks (or the cursor) name, and an archive file's own
row offers `Extract all…` from the menu, so a container can be emptied without being
walked into. Neither is offered on a non-local pane: the relay has no 7z, so an
archive is a local machine's thing to read.

The destination is the **folder** the entries land in — never a new name, the way a
copy's last component can be. The two doors differ in what they offer first, because
they are two different gestures. `F5` inside an archive is a *selection taken out*,
so it starts where every other `F5` puts things: the other pane's directory — the
folder the user was already working in. Only when that pane cannot receive it (a
path on another host, or a pane inside another archive) does it fall back to the
archive's own name, less its extension, beside it. `Extract all…` on the archive file
itself is the whole archive, so its folder is that archive-name folder — `pkg.zip`
extracts to `pkg/`, which is the name the contents had before they were packed, and
what every archive tool offers first. A compound name loses the compound, not just
the tail (`pkg.tar.gz` → `pkg`), since a `pkg.tar` folder is the wrapper's spelling,
not the archive's (`defaultExtractDir` in `shared/archive.ts`). Paths are kept
**relative to the folder the gesture was made in**, which is what makes extracting a
selection mean "these files, here": picking `a.md` inside `docs` lands it at
`<dest>/a.md`, not at `<dest>/docs/a.md`, while picking the folder `docs` itself at
the archive root lands it as `<dest>/docs/…`. 7z writes the paths an archive stores
and has no way to drop a prefix, so an extraction that has one to drop is written
into a staging folder inside the destination and each top-level entry is renamed
into place afterwards — a rename, not a second copy, and the collisions were already
answered against the final paths.

A relative destination is read from the archive's own place, because that is the
place the pane is: its `..` row at the archive's root leaves to the folder holding
the archive, so `..` typed in the dialog means that folder too, and `../x` a sibling
of the archive. A leading `~` is expanded against the local home first, so `~/out`
is an absolute folder there before that rule applies. A name that would land *on*
the archive file — `.`, or `sub`, which would be inside it — is not a folder anyone
can write, so it means a folder beside the archive instead
(`resolveExtractDestination`). The rule is one function rather than a special case
in the dialog, so the field can be typed into the way the panes are navigated.

### Compressing is a new archive, not an edit

The other archive write is the one that costs nothing to get right: a *new* archive
from a selection. The row menu's `Compress…` (`C`) takes the marks, or the cursor's
row, and always writes beside them — it is a "make this here" row operation, not a
transfer between panes, so there is no other-pane destination to ask about. The
dialog asks two things, because those are the two the user knows: a name and a
format. The name proposed is the single entry's own, or the folder's for a set;
choosing another format swaps the extension rather than stacking a second one
(`withArchiveExtension`), and the resolved path is shown under the field so the
place is never in doubt.

The formats are the ones 7z can *create*: Zip (the default — every machine opens
it), 7z, Tar.gz, Tar.bz2, Tar.xz, and Tar. Nothing else in the enterable list can be
written at all (`7z a -t<fmt>` gives `E_NOTIMPL` for rar, iso, cab, chm, rpm, ar and
cpio), so there is no menu pretending otherwise; every format that *can* be written
is offered as a chip, all visible at once, because a dropdown showing one of them
made the rest look like a secret. The name and the choice follow each other both
ways: a chip swaps the extension for the format's
(`withArchiveExtension`), and an extension typed into the name moves the choice
(`formatForName`, short spellings like `.tgz` included) — the name is never
rewritten under the caret, only the choice moves. `zip`, `7z` and `tar` are one
`7z a` pass. A compressed tar is two — the tar in a staging folder, then the
compression of it. The wrapper's single member has to be named `<base>.tar`, and
none of these compressors carries a useful name of its own (the listing synthesizes
it from the wrapper's file name), so the tar is written under its final base name
and compressed into the output rather than from a scratch name. `tar.gz` is gzipped
by Node, whose byte count is the bar; `tar.bz2` and `tar.xz` go through 7z's own
bzip2/xz handlers, reporting their percent. A two-pass job's weight starts at an
estimate of the tar (`inputBytes + files × 1536 + 20480`) and becomes the real size
once the tar exists, so the fill has a denominator from the first byte and never
starts over; the handler's last report lands it on 100%.

The output is written under `.mc-compress-<id>.<ext>` in the destination and renamed
into place only once it is whole, so a stop or a failure leaves any archive that was
already there untouched — and the temp is the only thing to take back. A taken name
is the same collision question a copy's is (`ConflictDialog`, with the shared
`TransferControl`), asked before the first byte; "skip" and "cancel" both mean the
job does not happen, since there is one output and nothing to skip *within* it. A
rename replaces a file atomically where the platform allows it; one that refuses
gets the target cleared first, the answer to its collision already given.

Progress is 7z's own percent, which it rewrites into its stdout line with backspaces
rather than restarting a line per report — so `compressArchive` walks the stream a
character at a time, the backspaces erasing what they pass, and reads the
percentages from the part of the line before the entry `+ name` it is naming (a file
can hold a `%`). It also counts the `+ entry` lines, which is the "N of M files"
readout; a tar's directory records are skipped so the count stays the files the
weight promised. The mode is `compress` in the transfer store, so it is a transfer
like any other: the same bars, a background pill, `Esc`. It is local only, like
everything that asks this machine's 7z.

The collisions are the reason extraction is shaped differently from a copy. A copy
holds itself open at a taken name and asks; 7z cannot — it has no per-name answer, and
a run that had to stop for a dialog would have to be restarted, re-reading the archive
from the beginning. So `fs:extract` reads the plan first (`planExtraction`: each
top-level entry it will write, with its bytes and file count) and puts every name that
already exists to the same `ConflictDialog` a copy uses, with `Overwrite all` / `Skip
all` remembered in the shared `TransferControl`. Only then does 7z start: the names
the user left are simply not passed to it, and the rest run under `-aoa`, because
there is nothing left to prompt. A folder onto a folder is the one merge; a file onto
a file is replaced; a target of the wrong kind is removed first, since 7z cannot turn
a file into a folder. The plan is also what makes the bar determinate from the first
byte, and what lets a selection the listing no longer holds be reported as failed
`ENOENT` instead of being handed to 7z — which answers "No files to process" with a
success code and would read as if it had extracted something.

Progress comes from two places, because neither alone is enough. 7z's `-bsp1 -bb1`
stdout names the entry it is writing, and its field is a percentage on a solid block
but a *size* (`0M`) once a tar is piped, so the line is read for its entry and not
for its number; how far through that entry it is comes from a 120ms `stat` of the
destination file, which is what keeps one huge entry from sitting at zero until it
lands. The dialog's `File` and `Total` bars are the copy's own, under the copy's own
transfer id and events — an extraction *is* a transfer, so it can be backgrounded as
a pill and stopped with `Esc`.

There is no wall-clock timeout: a large archive legitimately takes minutes, and the
stop is the honest escape. A stop kills the 7z child (both stages, for a wrapper) and
`fs:extract` takes back the top-level entries that were not there before, plus the
folder it made — the copy's rule, that a stopped write leaves no half-written result
of its own. A merge is not ours to unmake. A failure exit (7z's 2 and up) is reported
with 7z's own words and leaves what it wrote, as a delete does. A `tar.gz`-style
wrapper is extracted through the same pipe the reader uses — `x -so` of the wrapper
into `x -si -ttar -o<dest>` — so the tar is never written to disk on its own, exactly
as listing and reading never write it.

## Targets: local, root and remote

Everything above this point describes code that exists. The target model below is
implemented — the relay in `relay/`, the registry in `src/main/relay/`, the target
API in `src/renderer/src/lib/targetApi.ts` — with the few divergences from the
first draft noted as they come up.

### A workspace is a connection

A workspace is one tab and one `user@host`: its two panes and its shell all belong
to the same connection, so there is only one filesystem in play. That is what lets
the panel ↔ shell `cd` sync keep its simple rule — the shell's cwd is the pane's
cwd because they are the same machine — and it is why the terminal opens on the
workspace's host rather than being told a host per pane. A pane *may* be pointed
elsewhere after the tab is open, and the shell never moves with it (see "The
foreign pane, when the panes diverge"). The tab carries the
`user@host`, so the panes need not: a pane's title stays a plain host path
(`/home/laci/x`), the way a real ssh session tells you where you are from the
prompt and the window, not from prefixing every path — with the pane's own host
chip beside it, which is dimmed while that host is the tab's. A host is chosen
when a workspace is opened; a terminal is not a way to change hosts, because a
workspace's shell is inherently on its workspace's host.

### One protocol, three transports

The transport is the only thing that differs between a local, a root-local and a
remote target. Everything above it — the panes, the shell, the protocol — is one
codebase, so "manage files as root" and "manage files on another machine" are the
same feature reached three ways. `me@localhost` runs in main, as it does today.
`root@localhost` runs the relay as root, launched once through `pkexec` (polkit)
and speaking the protocol over the pipe: it is session-scoped, started on first
root use, dies with the app, and a restart is a fresh session that authenticates
again. The app itself never runs as root. `user@host` runs the same relay over an
ssh exec channel (`ssh -T host …`) as the ssh user. The protocol rides inside ssh
rather than beside it, so auth, host verification, encryption, jump hosts and the
user's own `~/.ssh/config` are the transport's business and not ours. (The first
draft put the local case on a unix socket; a `pkexec`-launched process on the
app's own pipes is the same boundary with less machinery, and it reuses the ssh
path's framing unchanged.)

Root-local is therefore the rehearsal for remote: the same framing, multiplexing,
pty streams and watch events, exercised over a local pipe with no network and no
deployment, before ssh enters the picture. A protocol that is wrong is found
there, cheaply. The relay is also installed on a remote automatically: on first
connect the app reads the remote `$HOME`, checks the relay's `--version`, and
uploads the built binary to `$XDG_DATA_HOME/monda/monda-relay` (usually
`~/.local/share/monda/monda-relay`) if it is missing or stale — so a version bump
carries the relay to every host.

### Connecting costs one handshake, and a listing one round trip

A terminal pays one ssh handshake and then runs everything on the host. The app
used to pay three — `$HOME`, `--version`, then the channel — each with its own TCP
connect, key exchange and authentication, and then one round trip for every
question it asked. Measured from this machine to a host 44 ms away, one ssh was
0.72 s and each request 44 ms, so a first listing took about 2.3 s against a
terminal's 0.72 s. Three things were wrong, and each is now the other way round.

**One authenticated connection.** Every ssh the app runs shares OpenSSH's
multiplexing (`ControlMaster=auto`, `ControlPath=…/%C`, `ControlPersist`), with the
control sockets in a private `0700` directory under the temporary directory rather
than in the user's `~/.ssh` — the app must never adopt, or disturb, a connection
the user's own shells are using. `%C` is OpenSSH's hash of exactly the fields that
decide sharing (remote host, port, user, local host), so the path cannot disagree
with ssh's own decision. An invocation on a live master costs one round trip
instead of a handshake: 0.09 s instead of 0.72 s here. The master outlives the
client that started it — verified by killing the client and checking `-O check` —
which is what makes a reconnect cheap, and `closeSharedConnection` ends it when a
target is removed.

**The daemon answers for itself.** The bootstrap ssh exists to answer one
question, "is the relay on this host current?", and the daemon can answer it in
`hello`, which carries `version`. So the connection is opened first and asked, and
only a daemon that is missing, dead or of another version takes the bootstrap path
(`ensureRemoteRelay`), which diagnoses the host, installs the relay and dials once
more. `--connect` is a plain proxy to the daemon rather than a speaker of the
protocol, so running a stale one is harmless: the daemon answers, and its answer
says what to do. A refused key or an unresolvable host is recognised in ssh's own
stderr and reported rather than retried, so a typo does not cost two
`ConnectTimeout`s.

**The bootstrap is one ssh, not two.** It prints `$HOME` behind a marker (a login
shell's stdout is the shell's) and then execs the relay's `--version` on the same
channel: one round trip for both answers. The upload that follows, when the relay
is missing or stale, is the one time a second invocation is genuinely needed, and
it joins the same connection too.

**The binary is checked before it is uploaded.** `RELAY_VERSION` is compiled into
main; the binary is a file that a version bump has to rebuild and a package has to
carry, and the two can disagree. A host's answer can never be better than the
binary it is given, so the app asks its own binary what it speaks
(`bundledRelayVersion`) before spending an ssh and 4 MB: a disagreement is refused
on the spot, naming the rebuild. That failure is *permanent* — the connection does
not re-dial a mistake it made itself, or it would re-upload the same wrong binary
every ten seconds — while every network failure keeps its backoff. A later
gesture still retries, so a fixed build comes up without a restart.

On the same link that is 0.81 s to a listing instead of ~2.3 s, and ~0.15 s to a
second workspace on a host already connected.

### A listing carries the marks and the meter

A pane asks three things when it lands somewhere: what is here (`fs:list`), what
git says about it (`git:status`), and how full the disk is (`fs:disk-usage`). All
three used to be requests, so a remote pane spent three round trips on one screen,
and its git dots and disk meter arrived a round trip behind its rows. They are now
one answer: `DirListing` carries `git` and `disk`, filled by main from the same
functions its IPC handlers use and by the relay from the same Go ones, read
concurrently with the directory rather than after it. The pane applies them on
navigation and on refresh; `git:status` remains for the `git:changed` path, where
there is no listing to carry it. Both are side information: a work tree git cannot
read, or a filesystem that will not answer, costs the pane the marks and the meter
and never its listing.

The status has a budget (400 ms), because rows waiting on a pathological work
tree's status read would be a worse trade than marks arriving a moment later:
`gitPending` says the read was still going when the listing had to be answered,
and the pane then asks `git:status` on its own — the old path — which in main
joins the read already in flight rather than starting another.

### The shell announces its state; the panel does not poll for it

The panel follows the shell through `pty:state` — the cwd, and whether the shell
owns the terminal's foreground process group — and that used to be a request every
300 ms for every shell. Across ssh that is a round trip per tick, and its answer
is already stale when it lands, so a `cd` typed at the prompt moved the pane some
350 ms later. Main and the relay now push it: the state is read after each chunk
of output and sent only when it changed, and once on attach, because a client that
has just joined has heard nothing. `useShell` applies a push and a poll through the
same door, and the poll stays as the safety net — 300 ms locally, where a read is a
pipe write, and 1 s across ssh.

The read is the pty *child's* `/proc`, which is the shell's own directory only
while the shell is what holds the terminal. A shell that runs a multiplexer — `tmux
attach` from a login file, as a host's shell often does — hands the pty to the
multiplexer's client, and that client's directory is the one tmux was started in
and never moves, however much the shell in its pane `cd`s. So the state a pane
follows would be frozen where the client started, which reads as "the panel never
follows the shell". The client is detected (`tmux` in the process title, or a
`tmux` child of the shell) and the pane's directory is asked of the multiplexer:
its clients are listed through every socket in the user's tmux socket directory,
the one whose `client_tty` is our pty is ours, and its `pane_current_path` is the
answer. The same answer carries the pane's shell (`pane_pid`), and the prompt
question is asked of *that* — the client's own process group is bash's, so it
would report "at a prompt" for ever. A process is not free, so the question is
asked once the output settles (120 ms), not per chunk, and the detection is cached
for 250 ms because a shell may start or leave a multiplexer at any prompt — a
poll asks at once, since it is the safety net for a push that was missed.
`src/main/multiplexer.ts` is the local half and `relay/pty.go`'s `paneOf` the
remote one; both fall back to the child's `/proc` directory when no client
answers.

That detection is part of the state too: `PtyStateSnapshot.mux` says the child is
a multiplexer's client, and both readers of the state need it. The panel's `cwd`
is the pane's (as above), `idle` is the pane's shell's foreground group, and the
strip's busy rule needs `mux` to drop the client's own alternate screen. See "The
strip shows one thing".

### The connect is a labelled, determinate wait, step by step

A remote target's relay is installed on first connect (see "One protocol, three
transports"), and that is several real operations — open the ssh channel, ask the
host's relay what it speaks, read its home directory, upload the binary when it
is stale, start it, check the version it answers — so the workspace does not
leave the user looking at a blank list. Main reports each operation over
`onProgress` as a `RelayProgress`: a phase naming what is being done, and where
that step sits in the connect, 0..1. Each report is a *step*, sent when it
starts, so the pane can keep them as a log rather than replacing one label with
the next.

The pane row draws that log in the space the listing will take: one line per
operation, the finished ones checked and dim, the one under way marked in the
accent and bright, with the current phase and the fill on the bar above it. The
bar says how far along the connect is; the log says what is actually being done,
which is what tells a slow upload (with its size, `Uploading the relay (4.2 MB)…`)
apart from a slow handshake. The log's last line is the home directory being read,
so the step that was under way when the relay came up does not sit there looking
unfinished, and the whole overlay leaves the moment both panes have their listing.

A tab opened on a host is one connection, so its two panes come up together and
each would report the same connect. `useWorkspace` keeps a log **per pane**
(`connectLog(side)`), each pane reporting its own steps into it, a step repeated in
a row being the same line; while both panes are connecting on the one target,
`App.vue` draws one of those logs across the whole pane row, because two identical
lists side by side would say nothing a single one does not.

A pane re-pointed on its own — Alt+H, or the host chip — is not that case: it is
the one pane's wait, so its bar and log are drawn *in that pane* (`FilePanel`),
over the title and the empty body, where the gesture was made; the row-wide
overlay is only for a tab opening (`connectShared`). That is also the pane's own
first connect, so `setPaneTarget` turns that pane's step tracking on for the
length of its `init`, while the tab's log stays out of it.

The same log is drawn in the host list, because a host being *added* is connected
there before its workspace exists — the picker is where that wait happens, and
the workspace then opens already connected. That list is a select rather than a
dialog: it drops from the widget the gesture came from (a pane's host chip, or
the tab strip's `+`) with a pointer aimed at its centre, its search field holds
the keyboard, and a click anywhere else puts it away. (An already-connected host
shows only `Connecting…` and the home read, which is all the work there is.)

The bar is the same `styles/connect.css` treatment as before — a hard-edged fill
across the element's own background — so the wait is stated by the chrome the
user is already looking at rather than a thin strip beside it. There is no
spinner: a spinner says only that *something* is happening, while a moving fill
says how much.

This is an ssh wait only. `root@localhost` launches its relay locally and is up at
once, so a log that crept there would be describing a wait that is not happening;
the panes show an ordinary busy listing instead. The steps are real and one can
still take seconds, so the fill does not only move when one arrives:
`useConnectFill` eases toward the step the relay last reported but adds a floor
to every step, so the fill is always creeping and progress is visible *between*
steps rather than jumping and sitting still.

### The connection is long-lived; the protocol is its guest

The ssh master is kept up rather than redialled, and a second terminal costs a
channel, not a login. Listings and file operations are request/response on it, and
watches are server-push (`fs:changed`) like the local watcher, so a pane refreshes
on an event and never polls a WAN link.

But a remote relay is not *itself* that channel's guest. The relay runs as a
**daemon** on the host and the channel only dials it: `monda-relay --server`
listens on a unix socket in the user's XDG state directory
(`$XDG_STATE_HOME/monda/relay.sock`, usually `~/.local/state/monda/relay.sock`,
0600 — state rather than `$XDG_RUNTIME_DIR` because a later ssh login may have a
different runtime directory and reattaching must not depend on that), holds every
session, and is started by the first `--connect` that finds it missing. It is started
detached (`setsid`, stdio to `/dev/null`), so a hangup on the ssh channel cannot
reach it. What ssh launches is `monda-relay --connect`: a thin proxy that reaches
the daemon and shovels bytes to and from it. A dropped ssh therefore kills the
proxy and nothing else — the shells keep running and their output keeps filling a
bounded ring — which is what makes both halves below possible. Root is
deliberately left out: `root@localhost` keeps its in-process relay, session-scoped,
so there is no always-on privileged daemon.

The daemon is versioned by a sidecar file beside its socket, and `--connect`
stops a daemon whose version is stale before starting the current one: a
long-lived server must not survive an app upgrade and answer a new protocol with
old rules.

### A drop is a reconnect, not an error

`TargetConnection` (`src/main/relay/connection.ts`) owns the relay behind a
target. When its ssh child exits it does not fail the session; it re-dials with a
backoff (500ms, 1s, 2s, 5s, then 10s), and everything that arrives while the link
is down waits for the retry rather than starting one of its own — a burst of
keystrokes into a dropped terminal is not a burst of ssh attempts.

On the way back it re-attaches every shell it knew about. Each pty event carries
an **absolute output offset** — a count of bytes ever written, not an index into
the ring — so the app remembers the last offset it applied and asks to resume
there; the daemon answers `pty:attach` with the bytes after it as one
response-and-blob pair, sent while holding the session's own lock so no live chunk
can jump ahead of the replay. The terminal is thereby whole across the gap: no
byte lost, none doubled. A session that ended while the app was away is still
reported — the daemon keeps an exited session for a while, so the reattach
replays its final output and then says how it ended — and if the gap outran the
ring, the app says the output was lost rather than pretending the screen is whole.

Above the bridge the seam is small. The workspace paints the same title bar a
first connect uses (`Reconnecting…`), and when the link is back it re-lists each
pane and re-establishes its watches: a relay watch belongs to the *connection*,
so it died with the channel, and the pane clears its own bookkeeping to make the
re-list re-register both the directory watch and the work-tree watch. The shell
needs nothing: main replays its output into the same `pty:data` stream the
renderer already subscribes to.

The one thing byte replay cannot make perfect is a resize across a gap. A pty is
resized with `TIOCSWINSZ` and the program repaints itself; while the channel is
down the pty keeps its old size and the replayed bytes were drawn for it. A
line-oriented shell only reflows, which is invisible; a full-screen TUI whose
replay holds absolute cursor moves can be briefly scrambled until its program
repaints at the size the terminal now has — one frame, self-correcting. Making
that always clean, and letting a *fresh* terminal attach to a screen it never saw
(an app restart), is what a server-side grid model would buy; the `pty:attach`
handshake is shaped so a screen model can be added behind it without changing the
transport.

### Root asks once, and only when asked

The privileged relay is the one launch that waits on a person. `pkexec` asks
polkit for the authorisation, polkit puts a password dialog up in the session, and
nothing happens until it is answered. A dialog the user dismissed ends `pkexec`
with status 126; an authorisation it could not obtain — a password given up on,
or none it could ask for — ends it with 127, which is also what a program it could
not run reports.

Neither is a fault to reconnect through. A launch is what raises the dialog, so
the ordinary retry would not re-try an operation, it would *put the password
dialog back on screen* — and the asks would not be the user's: a shell's
one-second `pty:state` poll, or closing the tab (which kills its shell) is a
request too. Somebody who does not know the root password would be asked once a
second for ever, with no gesture that ends it.

So a root launch is an ordinary failure until the moment it is answered — and the
answer is not the app's to give:

- **The launch verifies itself.** The root connection asks `hello` before the
  client is handed out, exactly as the ssh one does. Without that the client is
  adopted and announced as `connected` while `pkexec` is still waiting, and the
  dialog's refusal arrives later as a dropped connection — a *drop*, which is
  reconnected by design.
- **The reason is `pkexec`'s own.** A launch that did not come up is a
  `UserDecisionError`, which is a `PermanentRelayError` with the one difference
  that matters: `TargetConnection` remembers it (`awaitingUser`) and refuses every
  request with its message instead of dialling. `pkexec`'s two auth statuses are
  why — 126 is a dialog dismissed, 127 an authorisation it could not obtain, a
  password given up on or none it could ask for — and a relay the app shipped
  itself failing to run ends 127 too, which no retry fixes either.
- **A gesture is the only thing that asks again.** `remote:retry` (through
  `TargetApi.retry`) clears `awaitingUser` and the next request is a launch.
  `Ctrl+R` — the panes' own Reread, `useDirectory.refresh` — is that gesture, and
  it is where the user is already looking: the pane's notice carries the reason,
  and the reason is what names the key. A reread of a pane that has a listing
  relaunches and re-lists; one that never landed runs `init` again, home read and
  all. The notice also carries a **`Try again`** button, for the pane's
  `connectError`: the notice is where the reason is, so it is where the answer to
  it belongs, and a pointer should not have to be told a key. `connectError` is
  kept apart from `error` — a connection's failure is not the pane's mistake and
  must not be replaced by the next one — and the button is that same reread (no
  second path to keep in step); a press on it is kept out of the pane's click run,
  because it is not a press on a row.
- **The wait says it stopped.** The connection reports the failure as a
  `target:status` of `failed` with the reason, so the workspace takes down the
  `Reconnecting…` bar it may have put up (a root relay that died and whose
  relaunch was then refused) and puts the reason in the panes' notices instead.
  A bar that went on creeping would be a promise that something was still being
  tried.

The dialog is the system's, not the app's, so there is nothing to draw while it
waits and nothing to take away if it is dismissed. What the app owes the user is
that it is asked *once*, that a refusal is final until they say otherwise, and
that the pane says what happened rather than looking like a slow connect.

### One shell per ssh host

A remote shell belongs to its **host**, not to the tab that opened it — as a tmux
session outlives the terminal that attached to it. The session's name is
`session:<target>`, fixed, so closing a tab only *detaches* it, quitting the app
only drops the channel, and any later workspace on that host — a new tab, or the
app opened again — attaches back to the shell that was already running, wherever
it was and whatever it had printed. Nothing reaps a live session on a timer: a
shell lives until the shell itself exits (or the host reboots), exactly as under
tmux. `pty:create` is therefore attach-or-create, the way `tmux new -A` is — a
live session with that name is attached and replayed; only an absent or exited one
is spawned. (A freshly spawned shell is attached only after it is created, so its
prompt, which may already be in the ring, is replayed to the client once and does
not race a live event.)

Reattaching a *fresh* terminal is a replay of the session's output ring, so a new
tab reconstructs the screen from the byte stream. That is exact while the ring
still holds the session from its start; once a long session has outgrown it, the
replayed stream begins mid-way and the screen can come back rough — the same
byte-replay limit the resize case runs into, and the same thing a grid model would
fix.

A host has one shell but may have more than one tab, so a replay is addressed to
the view that asked for it (`PtySpawnOptions.view`, a token each shell generates):
the catch-up on attach goes to that view alone, so a tab already open on the host
does not render the session's history a second time, while live output — which
carries no view — is taken by every tab. Two tabs on one host are consequently two
clients of one shell, as two terminals on a tmux session are: they share its
screen, its cwd and its size, and typing in either reaches the same prompt. (The
panel ↔ shell cwd sync is per workspace, so two tabs on a host will pull each other
to the same directory; the common case is one tab per host.)

Only an ssh target is shared this way. `root@localhost` speaks the same protocol —
same replay, same attach-or-create — but its session is the workspace's own and its
shell ends with its tab: its relay is the app's own child rather than a host daemon,
and a privileged shell is the last thing to leave running with no tab to show it. A
local shell has no daemon to live in and no replay buffer in main, so it too stays
the workspace's own.

`pty:state` cannot answer remotely from the app's side, because `/proc/<pid>`
belongs to the local ssh process and not the remote shell: the remote side has to
answer it, and the relay reads its own `/proc` for it. That read is the *child's*
directory, though, so a shell that hands the pty to a multiplexer — `tmux attach`
from a `.bashrc` — leaves the client's `/proc` pointing at the directory tmux was
started in, wherever the shell in its pane has moved since; the relay asks tmux for
its client's active pane instead (see "The shell announces its state"). Without an
answer the panel ↔ shell sync stays off for a remote target rather than syncing to
the wrong directory.

### Quick cd and the hide mode follow the connection

The quick cd bookmarks already follow the target: keyed by `Target.id` in
`composables/useQuickCd`, stored on the host for a relay target and in
`userData/quick-cd.json` for local. The hide mode is still one module-level
toggle for the whole app (`composables/useHideMode`), persisted to
`userData/hide-mode.json`, and becomes **per connection** too: a bookmark is a
folder on a host, and `/home/laci/x` on the laptop and on the server are the same
string but not the same folder, so the remembered mode is keyed by target
(host and user, plus port or socket when that differs). The same goes for the
watchers main refcounts by directory: a directory watched on one host is not the
directory of the same name on another.

A target does not ride inside the location string. Archives already qualify a
place as `<archive>\0<inner>` and the app compares locations as strings, but a
target encoded the same way would make `isArchivePath` ambiguous, since a
target-qualified local path contains a NUL too. The target is therefore carried
beside the location, as its own field. The pane's own path-keyed maps stay safe
because a workspace has one target; only the stores that outlive a workspace —
the quick cd list, the remembered hide mode, main's watcher refcounts — are keyed
by the target as well as the path. The title still draws the readable path, as
`archiveDisplay` is the one place the archive split is read.

### The foreign pane, when the panes diverge

A pane can be pointed at another target — `Alt+H`, or the host chip in its title
bar — so a local folder and a host's sit side by side in one tab. The tab stays
one connection: its shell lives on the tab's host, and the pane that shares that
host is the one the panel ↔ shell sync speaks for. What keeps the two honest:

- **The pane is rebuilt, not re-bound.** A pane's watchers, size walks, find run
  and git subscription belong to the connection that answered them, so a
  re-point retires the pane's whole effect scope — `useDirectory`'s
  `onScopeDispose` already unwatches, cancels and stops everything — and builds a
  new one on the new target's API (`Workspace.setPaneTarget`). The listing starts
  at the new host's home; marks, the filter and the cursor were the old pane's
  and go with it. `FilePanel` is keyed by the pane's target id as well as its
  side, so its view state — the scroll, the wall's cells — is not carried onto a
  listing it never showed.
- **The foreign pane runs no commands.** `runInShell` is per side: a runnable file
  on a pane that is not on the tab's host is refused in the pane's notice rather
  than typed into a shell where the path means something else, or nothing.
- **The panel → shell sync pushes only from the pane that shares the shell**, and
  the shell's `cd` moves that pane — the active one when it is on the host,
  otherwise the other. `Alt+O` is refused across hosts for the same reason: a path
  is only a place on the host it belongs to.
- **Everything the view asks for itself follows the pane, not the tab.** The
  `TargetApi` a `FilePanel` provides to its subtree is the pane's, so its wall,
  its models and its previews are answered by that pane's host; the app-wide
  provider — the viewer, the find dialog, the status bar — is the *active pane's*,
  since that is where the keyboard is.
- **The display carries the asking pane's API.** A display is drawn by the *other*
  pane, whose host may differ, so `StageRequest.api` is the asking pane's and every
  read the display makes — an image, a document's relative pictures, a PDF's
  pages, a model's bytes, a clip's stream — goes through it. The showing pane's own
  footer and wall go on using its own, because they are about its own rows.
- **The two panes' connection states are separate.** Each pane subscribes to its
  own target's `onStatus`, so a drop on one host paints that pane's bar and
  re-lists that pane, nowhere else.
- **A transfer between the two targets proxies its bytes through the app**
  (below).

The host chip is drawn on every pane — it is the way to change the host — dimmed
while the pane is on the tab's host and bright when it is not, since then the
title's path alone no longer says which machine it belongs to. On an *inactive*
title that dimming is the chip's contents, not its frame: the title is already
`text-fg-dim`, and the chip's own opacity on top of that left nothing of its
outline, so there the frame is mixed from `fg-dim` at low alpha. The active
title has the accent behind it, where the dark hairline reads, and keeps it.

### A copy between two hosts proxies its bytes

Neither end sees the other's filesystem, so there is nothing to hand a path to.
`runCrossTransfer` (`main/ipc/fs.ts`) reads the source through its own target and
writes the destination through the other's, one 8 MiB chunk at a time — the
relay's own `maxChunkBytes`, so each request is as large as the protocol allows
(`main/crossTransfer.ts`). The same `fs:transfer-progress`,
`fs:transfer-conflict` and `fs:transfer-cancel` carry it, so its dialog, its
collision question and its stop are the ones a same-host transfer already uses —
and a cross transfer is always cancellable, since the app is walking it rather
than a relay answering in one piece.

**Weighing is the source's own job, and one request.** `fs:measure` walks the
tree on the host that holds it and answers its bytes and file count. Measuring
across the link — a directory read per round trip — is the "Measuring…" that
never ends: a `.vscode-server` is tens of thousands of directories. A local
source measures itself with the same count the copy writes.

**Several entries are in flight at once.** Every file is a round trip on the
source's side, so a tree of small files costs the link's latency times the file
count; `CROSS_CONCURRENCY` (8) divides that. A folder's own work — its
collision, its make, its two directory reads — takes a slot and gives it back
before its children run, so a deep tree never holds the pool while waiting for
itself; and a folder waits for every child before it reports, so a failure is
never announced against a tree that is still being written. Each file in flight is
a row of its own in the dialog's log, drawing its own bytes; the Total bar counts
every byte.

**A relayed source and a local destination is one stream instead.** `fs:pack`
has the source's host write the tree as a gzipped tar and answer with a *stream*
— many BLOB frames, then the response that closes them — and main consumes it
(`src/main/tar.ts`, `extractTarStream`) straight into the destination, asking the
same per-name question and counting the same progress. One round trip per file
becomes `compressed bytes / 1 MiB`, which is the case the walk cannot win. It is
not used when the destination is remote: the writes are what that copy pays for
either way, and the walked copy overlaps eight of them. The archive is ours on
both ends, so it is fixed rather than negotiated — GNU tar inside gzip — and a
folder whose merge is declined takes its whole subtree with it. A stopped
transfer sends `fs:packCancel`, so the host does not keep reading a stream nobody
wants.

The relay gained exactly what such a walk needs (`relay/transfer.go`,
`relay/pack.go`, `relay/unpack.go`): `fs:stat`, `fs:readdir` (a folder's children
with their metadata in one answer, so a walk is one round trip per folder rather
than one per entry), `fs:measure`, `fs:manifest`, `fs:mkdirPath`, `fs:readChunk`,
`fs:writeChunk`, `fs:chmod`, `fs:symlink`, `fs:readlink`, `fs:removePath`,
`fs:pack`, `fs:packCancel`, `fs:unpackBegin`, `fs:unpackChunk`, `fs:unpackEnd`
and `fs:unpackCancel`. `RELAY_VERSION` moved
with them, so a stale daemon is replaced before it is asked. The walk mirrors
`copyTree`: a link is recreated as a link, a file is streamed and counted, a
folder is made, filled and only then given its mode, a taken name is a question,
and a stopped copy takes back the entry it was half through.

**The other direction is the mirror.** A local tree going to a host is made into
a gzipped tar *as it is sent* (`streamLocalTree`: a tar writer of our own,
`createGzip`, and a sink that awaits each chunk) and the host extracts the chunks
as they land (`fs:unpackBegin` / `fs:unpackChunk` / `fs:unpackEnd`). Neither side
writes an archive: the extractor pulls a chunk, the sink sends it, and only then
does the packer read the next file, so a slow destination paces a fast source and
the walk's progress is the transfer's. A stream cannot stop to ask about a name
it has already passed, so every collision is settled first: `fs:manifest` says
what is at the destination root in one request and `planLocalCopy` asks about each
name that will land on one, dropping the declined entries (and a declined
folder's subtree) from the archive. The `…All` answers are the same
`TransferControl.decisions`, so a merge is one question. The extractor replaces
and merges — the decision was already made — and refuses absolute names and `..`.
A single entry copied to a new name keeps the walked copy, because the archive is
rooted at the source's own basename.

A move across two hosts is a copy that then removes what it copied: no filesystem
has a rename to the other machine. An entry that was skipped at a collision is
not removed — a merge that left a child alone did not put the whole folder on the
other side — so nothing is lost to a question answered "skip".

The destination belongs to the destination pane: a relative name typed into the
dialog resolves there, not on the source's machine. The door is
`window.mc.fs.crossCopy`/`crossMove` rather than either pane's API, because a
target-scoped API can only speak for its own host; main reaches both through the
target registry.


## The file picker

**The portal is the only place a file dialog can be replaced, and the dialog is
drawn by whoever owns the interface.** On X11/Cinnamon there is no system-wide
file-dialog setting: a GTK app draws `GtkFileChooserDialog` in its own process and
a Qt app draws `QFileDialog`. What can be swapped is `xdg-desktop-portal`'s
`FileChooser` backend — the process that draws the dialog when an application
asks the portal for one. Cinnamon's own backend (`xapp`) does not implement it, so
today the GTK one does, and the dialog is the GTK dialog in another process.

**A backend is a D-Bus service that holds a method call open.** The portal's
frontend returns a request handle to the application at once, then calls the
backend's `OpenFile(handle, app_id, parent_window, title, options)` and waits;
that reply *is* the answer. The backend exports a `Request` object at the handle
path so the portal can cancel — the application's Close, or the application going
away, arrives there — and answers `(1, {})` when it does. So `backend.ts` exports
the Request before it opens anything (a fast Close must not land on a missing
object) and maps the Close onto the window's own dismissal. `app_id` arrived in
portal 1.20; older frontends send four arguments, so the call is split by length.

**The backend lives in the Electron main process.** The dialog is one of the app's
windows, so the alternative is a helper process and a socket protocol between
them — a second IPC surface, a version constant, and the helper needing to know
where the app's binary is (an AppImage's path is not stable). `dbus-next` is pure
JavaScript and its method handlers may return a promise, which is exactly the
held-open call; the dependency stays external in the build and one module deep, so
moving it later is a rewrite of `backend.ts` alone, not of the app.

**One window per request, and never the workspace window put into a mode.** A
picker belongs to the application that asked, has to sit over that application's
window, and must not disturb what the user was browsing in Commander. A queue
would leave the second asking app's dialog missing while it waits, so two apps
asking at once are two dialogs. The window is frameless and taskbar-less, centred
on the parent's box (asked of `xwininfo` from the `x11:<XID>` the portal passes;
a parent it cannot name centres it on the pointer's display). An axis where the
dialog cannot be centred over the asking window — a dialog is wider than a chat
window docked at the screen's edge — is centred on the work area instead: clamping
the centred position into the work area pinned every Telegram dialog flush against
the right edge, where it read as belonging to nothing. The asking window still
picks the display, so the fallback never jumps to another monitor. It is a second
renderer entry (`picker.html`) rather than `App.vue` with a flag: it has no
workspace, no tabs and no second pane, and the keyboard model it needs is the
pane's own keys plus the command line's.

**The pane is always the local machine's.** The asking application can only open a
local file, so a path on a host would be meaningless to it — the picker builds its
pane on `createTargetApi`'s local branch and offers no host switch. Everything else
is the app's own listing: marks, sorting, the thumbnail wall, type-ahead search,
quick cd, the mounts menu, the footer preview. That reuse is why the dialog is
worth replacing at all. What the keys mean is the one difference: `Enter` answers
on a file rather than previewing it, and `Escape` cancels. `Backspace` is not a
way up — Commander has no such gesture, and the key belongs to whatever text field
has focus — so the `..` row stays the way out of a folder, exactly as in a pane.

**The accept button has a chord of its own in every mode.** A save answers with
`Ctrl+S` from anywhere in the dialog, because `Enter` from the listing names the
row. An open or choose-folder dialog answers with `Alt+O`, the Open button's
mnemonic, for the same reason — `Enter` descends a folder, and a directory
request, a marked set or a `save-files` request needs the button's own answer
wherever the keyboard is. `Alt+O` is free here because the picker has no second
pane for the workspace's PanelOtherCd to move; the button's hover text names the
chord, as the save button's does (`shared/portal.ts`).

**The dialog has the app's command line under its pane, and the hide mode's own
gesture.** The dialog is a pane, so it gets the pane's command line: `Picker.vue`
creates a local shell (`createShell`, with a per-window id since two dialogs can
be open at once) and hosts the same `TerminalPane` the workspace collapses to one
row, directly above the footer. It carries the workspace's cwd sync both ways —
the pane's folder is typed into the prompt, a `cd` at the command line moves the
pane — and a running command takes the pane area and re-lists it when it ends,
with a failed `cd` reported in the pane's notice. `Ctrl+O` expands the terminal,
and `Alt+.` toggles the app-wide hide mode from the dialog as it does from a
workspace, claimed with the other pane chords before the shell while the command
line is collapsed. The command line is the dialog's default focus target (a save's
name field still owns it at open), so typing goes to the shell; the dialog's keys
are consumed before xterm sees them while the line is empty, and a typed line or
an expanded terminal keeps its own keys.

**The dialog opens on the app's remembered state, asked for through the same
door.** The hide mode and the quick cd bookmarks are one answer for the whole app,
so `loadPaneState` (`lib/paneState.ts`) is what both renderer entries call before
a pane walks its first directory: `App.vue` for its workspaces, `Picker.vue` for
its one pane. A dialog is not a second, stateless listing — skipping that load
left its quick cd mode (`Alt+C`) empty while the app's had folders, and its hide
mode at the default rather than the one the user left — so a new app-wide piece of
state belongs in that one loader, not in `App.vue`'s mount alone.

**A dialog's pane is a pane, so it asks for what a pane asks for and hosts what a
pane hosts.** `loadPreviewSupport` (`lib/preview.ts`) is the same door for the
machine's preview capabilities — ffmpeg, poppler, FreeCAD — because a footer that
never asked can show no page of a PDF, no STEP model and no clip Chromium cannot
decode; the dialog opens it exactly as the workspace does. The occupancy chip's
filesystems menu is the app's own component (`MountMenu.vue`), and `Picker.vue`
hosts it with the workspace's engagement rules — a click engages it, a second
click dismisses it, a hover peeks, `Alt+M` is the keyboard's click, Escape and
`Alt+M` again put an engaged menu away — because the chip is drawn there, and a
button that opened nothing was a worse answer than no chip at all.

**The dialog has the pane's file operations, adapted to its one pane.**
`Picker.vue` hosts the same `ConfirmMkdir`, `ConfirmDelete`, `ConfirmTransfer`,
`SelectGroup`, `TransferDialog` and `ConflictDialog` components the workspace
does, with its own `useTransfers` store: a transfer belongs to its window, so the
picker subscribes to the same progress, measuring and conflict events and shows a
backgrounded job as a `TransferPill` in its own header. `F8` delete, `Shift+F6`
rename, `Shift+F4` relink and `F7` mkdir are the workspace's dialogs and pane
methods unchanged — a folder made from a save dialog's name field appears in the
listing just as it does from a pane. `F5` copy and `F6` move have no second pane
to put things in, so their destination field starts at the dialog's own folder,
editable like any transfer dialog's (a leading `~` expands to the local home);
`F5` inside an archive extracts to the
archive's default folder, since there is no other pane to receive it either. The
marks those gestures act on are the pane's own marks: `Insert`, `*` and `+`/`-`
(the group mask dialog) work in the dialog too, so a marked set can be created and
spent there. A save's name field leaves the function keys to these gestures; the
quick cd list, being bookmarks rather than files, has no file operations.

**A save asks for a name, because the answer is a path that need not exist.**
`OpenFile` answers a file that is already there; `SaveFile` answers where a file is
to be written, so the pane alone cannot make the answer — it can only say the
folder. The dialog's footer grows the field the portal's `current_name` seeds, put
in front of the pane's keys the way a save dialog's name entry is: typing is the
field's, `Enter` answers with what it says, and `Down` leaves it for the listing —
`Alt+N` is the way back, selecting the filename part so typing replaces the stem
and keeps the extension. The keys are not
drawn on the dialog as chips; the field and the accept button each name their own
chord in a hover text (`shared/portal.ts`), so the footer reads as one gesture
rather than as a row of key-caps.
`Enter` on a file row fills the same field with that row's name rather than
answering, so overwriting a file is named and seen first. `Ctrl+S` is the answer
from wherever the keyboard is — the field, the listing, a focused button — and the
accept button's hover text names it (`shared/portal.ts`), because `Enter` from the
listing has the row's meaning and must keep it. A save's filename follows the
chosen file-type filter: the extension its simple glob spells (`*.step` ->
`.step`) replaces the name's trailing extension, or is appended when the name has
none; a MIME-only filter, "All files" or a wildcard without a fixed suffix leaves
the name as typed, and the initial filter's extension is applied to the
`current_name` the application proposed as well. The name is otherwise written
exactly as typed. A file the name already lands on is a question the dialog asks itself
(`Replace`), because the portal hands the path over and writes nothing: the app
that asked would otherwise replace it silently. `SaveFiles` is the other shape —
the names are the application's and only the folder is chosen — so it gets no field
and answers the folder joined with each of its names. Where the pane is inside an
archive there is no path to answer at all, so both saves stand down, as `OpenFile`
already does.

**A request can start the app, and it must not start a file manager.** D-Bus
activation launches the `.service` file's `Exec` when the name has no owner, so
that Exec is the app with `--portal`: serve the dialog, open no workspace window,
and quit when the dialog is done. A launch that was activated but whose request
was cancelled must not linger — a portal-only launch with no window quits after
thirty seconds. The single-instance lock means a second launch of the *app* is
the ordinary "raise the window" case, and a running app that finds the name
unowned (a stale activation) takes it rather than letting the activation fail.

**Enabling it is three files, and which of them may need root is the portal's
version.** D-Bus reads services from `$XDG_DATA_HOME/dbus-1/services` and
`$XDG_CONFIG_HOME/xdg-desktop-portal/portals.conf` names the one interface the
backend owns, both per-user. The `.portal` file is different: 1.20.1 added
`$XDG_DATA_HOME` and `$XDG_DATA_DIRS` to the search for backends, and 1.20.0 —
which Linux Mint 22.3 ships — reads only the compiled-in datadir, so on it that
one file has to be copied into `/usr/share/xdg-desktop-portal/portals` as root
(the installer prints the command rather than asking for a password itself).
The `portals.conf` line — `org.freedesktop.impl.portal.FileChooser=monda` —
leaves every other portal where the desktop put it. The `.portal` file's basename is the name
`portals.conf` matches, and its `Interfaces=` is what makes the backend eligible.
`--install-portal` writes them from the running app, so the `Exec` path is the
app's own (the AppImage's, when there is one); `--uninstall-portal` takes them
back out, including its line from `portals.conf`, leaving the rest of that file
untouched.

**The portal's filters are the listing's own globs, and a filter may hide
nothing.** A filter is a list of glob/MIME entries; the globs are compiled with
the same `compileMask` a mark dialog uses (`*.tar.gz` is a dot, not a regex
"any"). MIME entries are not mapped to names — that is a database's job and the
spec lets the user pick a file no filter matches — so a filter made only of MIME
types hides nothing. The picker offers every filter the asking application sent
in a `File type` field above the footer, with "All files" always offered at its
end — the same rule from the other side. `Alt+F` opens the field from anywhere in
the dialog, and a click or a printable key on the focused field opens it too (the
key starts the incremental search). The field opens a popover laid out in
columns (three on the usual dialog width, two on a narrow one) with a search
field at its top; typing narrows the options incrementally through
`filterMatchesQuery` (whitespace-separated terms, case-insensitive), arrows move
through the grid, `Tab` steps one option, `Home`/`End` go to the ends, `Enter`
takes the active one and `Escape` closes the panel rather than the dialog. A
press outside the panel puts it away and lands where it was aimed. Choosing one
narrows the pane's listing to the names its globs accept through `setRowFilter`,
leaving folders and `..` walkable so a type filter never locks the user out of
the tree; changing the type drops marks, since a mark hidden by the new type must
not ride into the answer. The choice starts on the portal's `current_filter`, or
the first filter when it names none, and it rides back on the answer as the
portal's `current_filter` — which is how an application such as FreeCAD knows
which format an export was asked to write (its default 3MF filter must not be
the only one a user can pick). "All files" answers with no filter at all.
