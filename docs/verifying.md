# Verifying changes in dev

**Do not visually or interactively test changes unless explicitly asked.** This
manual is here for when the user asks for it; by default they do the visual and
interaction testing themselves, and driving the app (xdotool, screenshots, CDP)
is slow and disruptive. So treat the steps below as on-request only — do not
launch, restart, or drive the dev app to check your own work unless told to.

Nothing here is exotic, but each item below produced a confidently wrong
conclusion at least once, so treat them as required steps.

- **Restarting `npm run dev` leaves instances behind.** Stopping the npm/npx
  wrapper can leave `electron-vite` and Electron running, which keeps port 5173
  held; the next start then silently falls back to **5174** and you now have two
  windows titled `Monda Commander`. Window tools address them by title, so
  `xdotool` and `import` can type into one window and screenshot another. Check
  by **port**, not process count — a single `npx electron-vite` chain already
  matches ~4 processes:
  ```bash
  ss -ltn | grep -E '5173|5174'      # expect exactly one listener
  ```
  Clean up scoped by project path, and use a bracketed pattern so `pkill`
  does not match its own command line (it will otherwise kill your shell):
  ```bash
  for pid in $(pgrep -f "electron-[v]ite dev"; pgrep -f "monda-commander/node_modules/[e]lectron"); do
    case "$(readlink /proc/$pid/cwd 2>/dev/null)" in *monda-commander*) kill "$pid";; esac
  done
  ```
- **The display is 2x scaled.** `xdotool getwindowgeometry` and `import` report
  *physical* pixels — a 1280x820 window measures 2624x1724. Divide by 2 for CSS
  pixels, and never judge a layout from a scaled-down preview: crop the real
  screenshot and compare pixel positions.
- **Drive the UI over CDP**, not by guessing coordinates: start dev with
  `--remoteDebuggingPort 9222` and use `Runtime.evaluate` against the page
  target. Two traps:
  - `Input.insertText` does nothing for xterm — it only drives real inputs. Type
    into the terminal with `Input.dispatchKeyEvent` per character, setting
    `text`.
  - `xdotool` clicks land on whatever window is stacked under the pointer, so
    raise and activate first. `Input.dispatchMouseEvent` respects hit-testing
    (drag regions included) and is the reliable option.
- **`window.mc.pty.state('ws-1')` is the fastest health check.** A live
  shell reports a `cwd`; `cwd: null` means the session has exited, so any typing
  afterwards proves nothing. Workspace sessions are `ws-1`, `ws-2`, ... in
  creation order.
- **A dev-mode HMR update of `App.vue` or `TerminalPane.vue`, and switching
  workspaces, remount the terminal view.** That is harmless (the shell survives
  and the buffer replays), but it does mean a running shell can look "reset"
  mid-test.

## The fixture tree

`npm run testdir` generates `./test-tree` (gitignored) from
`scripts/make-test-dir.mjs`: one file or folder per thing the app can draw or
do — every preview kind and codec branch, every archive format the reader and
the writer take, awkward names and entries, three git states, a transfer set, a
hide-mode folder. It is a *generated* tree, not a committed one, so it is always
the current feature set; the script's section table is the checklist, and the
tree's own `README.md` is the index.

Everything is synthesizable on this box (ffmpeg for the codec matrix, 7z and tar
for archives, FreeCAD for CAD documents, ImageMagick for stills — the PDFs are
written by hand), and a section is skipped with a note when its tool is missing.
`--big` adds the size-boundary fixtures (>64 MiB image, 512 MiB copy target, a
90-second clip, a document past the reader's limit); `--only <id>` regenerates
one section in place; `--list` prints the sections and what each covers.

Two things read the tree, and they answer different questions.

**`npm run testdir -- --check`** — is the input what it claims? About a hundred
assertions over the generated files, observed by tools that are *not* the app:
`ffprobe` for the codec tags, `pdfinfo`/`pdftotext` for the page counts and the
text layer, `7z` and `tar` for the archive and 3MF listings, `git` for the three
repositories, and the bytes themselves for image headers, STL counts and GLB
lengths. It must stay outside the app's code on purpose: an assertion that
imported `DECODABLE_VIDEO_CODECS` would follow the app instead of pinning the
file, and a fixture that stops exercising its branch would pass.

**`npm test`** — does the app read it the way it should? `node:test` over the
electron-free main-process modules (`gitStatus`, `imageSize`, `videoCodec`,
`tar`, `archive`, the shared `selectMask`/`archive`/`doc`/`destination`), with
the tree's own files as input. No build step: `test/tools/register.mjs` answers
the `@shared/*` alias and extensionless imports, and Node 22 strips the types by
itself. A test whose fixture is missing skips, so a checkout without a tree
still runs the pure half — which is how it passes on a machine with no ffmpeg,
7z or FreeCAD.

A run is byte-identical in content — no randomness, mtimes derived from each
path, encoders in bitexact mode, each archive and CAD document's clock frozen,
and the files an archive packs chmodded to one mode — so two generations differ
only in `.git/index` and the fixtures that are unreadable on purpose. Those two
mean removing the tree by hand needs `chmod -R u+rwx`; the generator's own wipe
repairs the modes first.

Both layers run in CI, in `.github/workflows/test.yml`: `unit` typechecks and
tests on Linux, Windows and macOS on every push to `main` and every pull request
(no tree, so 24 test cases run and 33 skip), and a `fixtures` job on ubuntu-22.04
installs ffmpeg, poppler, 7z and ImageMagick, regenerates the tree and runs both
layers against it. A commit that only touches `.md` files or `docs/` runs
neither — it cannot move the app or its fixtures — while a commit that mixes
prose with code still does. That job also runs on a Monday cron, because a
runner image can change what its tools write without anyone committing — which
is the drift these checks exist to catch, and the reason the first two runs found
bugs in the generator rather than in the app.

